import { createHash } from "node:crypto"
import { decodeBoundCursor, encodeBoundCursor } from "@we-the-rebel-alliance/plugin-contract/cursor"
import {
  EVENT_LIMITS,
  type EventsListRequest,
  type EventsListResult,
  type FailedEvent,
  type SourceEvent,
  eventsListResult,
  makeEvent,
  oldestFirst,
  startTime,
} from "@we-the-rebel-alliance/plugin-contract/events"
import type { CallContext } from "../accounts.js"
import type { Runtime } from "../index.js"
import { GwsError } from "../errors.js"
import { threadFacts, type ThreadFacts } from "../domain/gmail.js"
import { threadUrl } from "../domain/mail.js"
import { sharedEmail, clip, recordOf, recordsOf } from "../domain/text.js"
import { each } from "./each.js"
import { type EventItem, refusedFor, sortedItems } from "./event-item.js"
import { CURSOR_BUDGET, CURSOR_PLUGIN, GMAIL_SCOPE_KEYS, GMAIL_SOURCE, PAGE_MAX_BYTES, PLUGIN_PACKAGE, pageStep } from "./page.js"
import { readData, sourceOwner } from "./read.js"

/**
 * events_list for Gmail, the source `gws.gmail`: the threads one Gmail search matches, as the contract's events, for an
 * attention feed and any other consumer. Every read goes through `runtime.read`, so each one passes the plugin's
 * policy and audit like any other read, and the plugin never calls Google itself.
 *
 * - A thread is listed once, from its newest message: the subject, the people on it, its Gmail permalink, its labels
 *   and a bounded snippet. Its external id is the Gmail thread id, so a consumer opens the whole conversation.
 * - `scope.query` narrows the listing to one Gmail search, such as `in:inbox` or `label:work`. `scope.order` is `newest`
 *   (the default: a feed is read from what arrived) or `oldest`. A page is always oldest first, so a newest read is
 *   reversed into that order before it is answered.
 * - The cursor is the contract's version 2, bound to (gws, gmail, account, scope), and names a digest of the Gmail
 *   search, the first call's `since` window, the provider page it read and how far into that page it answered, so a
 *   cursor from another account, another scope or another search is refused with CURSOR_INVALID rather than silently
 *   continued, a page trimmed by `limit` continues where it stopped instead of answering its first threads again, and
 *   a resumed walk keeps the original window.
 * - A thread holding a secret is refused for good (`refused[]`, reason `secret`, by the contract's screening); a thread
 *   Gmail failed to answer this time (a rate limit, an outage or an unreadable hydrated answer) is `failed[]`, and the
 *   page holds the cursor back on a resumed page, a first page and a trimmed page alike, so the next call reads it
 *   again.
 */

/** The search a read without `scope.query` lists: the whole mailbox, without drafts, Promotions or Social. */
export const GMAIL_DEFAULT_QUERY = "in:anywhere -in:drafts -category:promotions -category:social"

/** Threads asked of one gwscli `gmail.search_threads` call. */
const PAGE_SIZE = 50
/** One thread's messages read at once when a search entry carries none. */
const FETCHES = 4
/** The most bytes of one thread's snippet an event carries. */
const SNIPPET_MAX = 600

/** The orders a read names. */
const ORDERS = ["newest", "oldest"] as const
type Order = (typeof ORDERS)[number]

/** What a call narrows the source to: a Gmail search and the order. */
interface GmailScope {
  readonly query: string
  readonly order: Order
}

/** The source's declared scope keys, so the events_list input check knows what it accepts. */
export const GMAIL_SCOPE_KEY_LIST: readonly string[] = GMAIL_SCOPE_KEYS

/** The search and the order a call names, checked. A call without them lists the whole mailbox, newest first. */
export function gmailScope(request: EventsListRequest): GmailScope {
  const named = recordOf(request.scope)
  const query = named["query"]
  if (query !== undefined && (typeof query !== "string" || query.trim() === "")) {
    throw new GwsError("INPUT_INVALID", 'scope.query must be one Gmail search, such as "in:inbox"', {
      next: 'Pass one string under scope.query, such as "in:inbox", or leave it out.',
    })
  }
  const order = named["order"]
  if (order !== undefined && (typeof order !== "string" || !ORDERS.includes(order as Order))) {
    throw new GwsError("INPUT_INVALID", 'scope.order must be "newest" or "oldest"', {
      next: 'Pass "newest" to read what arrived, "oldest" to read the feed forwards, or leave it out.',
    })
  }
  return {
    query: typeof query === "string" ? query.trim() : GMAIL_DEFAULT_QUERY,
    order: (order as Order | undefined) ?? "newest",
  }
}

/** A thread that is noise: drafts, Promotions and Social never reach an event. */
function isNoise(labels: readonly string[]): boolean {
  return labels.some((label) => ["DRAFT", "CATEGORY_PROMOTIONS", "CATEGORY_SOCIAL"].includes(label.toUpperCase()))
}

/** An event's labels: Gmail's system labels, lower case. */
function eventLabels(labels: readonly string[]): string[] {
  const named: Record<string, string> = {
    INBOX: "inbox",
    SENT: "sent",
    IMPORTANT: "important",
    STARRED: "starred",
    UNREAD: "unread",
    TRASH: "trash",
    SPAM: "spam",
    CATEGORY_PERSONAL: "personal",
    CATEGORY_UPDATES: "updates",
    CATEGORY_FORUMS: "forums",
  }
  const kept = labels.flatMap((label) => {
    const name = named[label.toUpperCase()]
    return name === undefined ? [] : [name]
  })
  return [...new Set(kept)].slice(0, EVENT_LIMITS.labels)
}

/** One thread as the contract's event, or the refusal its raw text earns; undefined for a thread with no event. */
export function gmailEvent(thread: ThreadFacts, account: string): EventItem {
  const newest = thread.newest
  const threadId = newest.threadId ?? thread.id
  const actors: { role: string; id: string }[] = []
  for (const [role, value] of [
    ["from", newest.from],
    ["to", newest.to],
  ] as const) {
    const address = sharedEmail(value)
    if (address === undefined) continue
    actors.push({ role, id: `mailto:${address}` })
  }
  // `messageFacts` screened the raw subject, sender, recipient and snippet before cutting any, so a message holding a
  // secret carries none of them; the thread is refused by kind instead of listed with a truncated secret.
  const refused = thread.secretKinds === undefined ? undefined : refusedFor(thread.id, thread.secretKinds)
  if (refused !== undefined) return refused
  return {
    event: makeEvent({
      source: GMAIL_SOURCE,
      account,
      external_id: thread.id,
      kind: "message",
      occurred_at: newest.time,
      thread: `gmail-thread:${encodeURIComponent(threadId)}`,
      actors,
      title: newest.subject ?? "",
      text: clip(newest.snippet, SNIPPET_MAX) ?? "",
      url: threadUrl(threadId),
      labels: eventLabels(newest.labels),
      ids: { threadId: thread.id, ...(newest.id === undefined ? {} : { messageId: newest.id }) },
    }),
  }
}

/** The state a cursor holds: the search it belongs to, the page token it reached and its offset inside that page. */
interface GmailState extends Record<string, unknown> {
  /** The digest of the search the token belongs to. */
  readonly q: string
  /** gwscli's page token the cursor is walking, absent once the search is drained. */
  readonly t?: string
  /** How many events of that provider page the cursor answered. */
  readonly o?: number
  /** The original window's opening time in epoch milliseconds, kept across the whole walk and its retries. */
  readonly a: number
}

/** The cursor's binding: the plugin, the source, the account and the scope the call named. */
function binding(account: string, scope: EventsListRequest["scope"]): { plugin: string; source: string; account: string; scope?: Record<string, string | readonly string[]> } {
  return { plugin: CURSOR_PLUGIN, source: GMAIL_SOURCE, account, ...(scope === undefined ? {} : { scope: scope as Record<string, string | readonly string[]> }) }
}

/** The digest of a search: the query, so a changed search never continues another search's cursor. */
function searchDigest(query: string): string {
  return createHash("sha256").update(query).digest("hex").slice(0, 16)
}

function cursorRefusal(account: string): GwsError {
  return new GwsError("CURSOR_INVALID", `the cursor was not issued by events_list for account '${account}', this scope and this Gmail search`, {
    next: "Call events_list without a cursor to start again, or pass the cursor this account and scope last answered.",
  })
}

/** The state a cursor holds, when this account's search issued it. */
function gmailStateOf(cursor: string, account: string, scope: EventsListRequest["scope"], query: string): GmailState {
  const decoded = decodeBoundCursor(binding(account, scope), cursor)
  if (!decoded.ok) throw cursorRefusal(account)
  const state = decoded.state
  const q = state["q"]
  const t = state["t"]
  const o = state["o"]
  const a = state["a"]
  if (typeof q !== "string" || q !== searchDigest(query)) throw cursorRefusal(account)
  if (t !== undefined && typeof t !== "string") throw cursorRefusal(account)
  if (o !== undefined && (typeof o !== "number" || !Number.isSafeInteger(o) || o < 0)) throw cursorRefusal(account)
  if (typeof a !== "number" || !Number.isSafeInteger(a) || a < 0) throw cursorRefusal(account)
  return { q, ...(typeof t === "string" ? { t } : {}), ...(typeof o === "number" ? { o } : {}), a }
}

/** A thread read Google failed this time, as the contract's retryable code; undefined for a failure that is not retryable. */
function retryable(error: unknown): FailedEvent["code"] | undefined {
  const code = GwsError.from(error)?.code
  if (code === "RATE_LIMITED") return "RATE_LIMITED"
  if (code === "GWS_UNAVAILABLE" || code === "TIMEOUT") return "UNAVAILABLE"
  return undefined
}

/**
 * Lists the Gmail threads of `account` after the request's cursor, or since its `since`. `runtime.read` runs each read
 * under the plugin's read policy; `ctx` cancels them.
 */
export async function gmailEvents(
  runtime: Pick<Runtime, "read">,
  account: string,
  request: EventsListRequest,
  ctx: CallContext,
  now = Date.now(),
): Promise<EventsListResult> {
  const scope = gmailScope(request)
  const read = (operation: string, input: Record<string, unknown>): Promise<Record<string, unknown>> =>
    readData({ runtime, account, operation, input, ctx })
  const owner = sourceOwner(account)
  const started = request.cursor === undefined ? undefined : gmailStateOf(request.cursor, account, request.scope, scope.query)
  const asOf = new Date(now).toISOString()

  const listed = await read("gmail.search_threads", {
    query: scope.query,
    pageSize: PAGE_SIZE,
    ...(started?.t === undefined ? {} : { pageToken: started.t }),
  })
  const entries = recordsOf(listed["threads"] ?? listed["items"] ?? listed["messages"])
  const morePage = typeof listed["nextPageToken"] === "string" && listed["nextPageToken"] !== "" ? listed["nextPageToken"] : undefined

  const failed: FailedEvent[] = []
  const fetched = await each(entries, FETCHES, async (entry): Promise<EventItem> => {
    const id = typeof entry["id"] === "string" ? entry["id"] : typeof entry["threadId"] === "string" ? entry["threadId"] : ""
    try {
      let thread = threadFacts(entry)
      if (thread === undefined && id !== "") {
        const hydrated = threadFacts(await read("gmail.get_thread", { threadId: id, messageFormat: "metadata" }))
        if (hydrated === undefined) {
          throw new GwsError("GWS_UNAVAILABLE", `Gmail answered no readable thread when ${id} was requested`, {
            next: "Try the read again; if it keeps answering no readable thread, check the thread id with a Gmail search.",
          })
        }
        if (hydrated.id !== id) {
          throw new GwsError("GWS_UNAVAILABLE", `Gmail answered thread '${hydrated.id}' when ${id} was requested`, {
            next: "Try the read again; if it keeps naming another thread, check the thread id with a Gmail search.",
          })
        }
        thread = hydrated
      }
      if (thread === undefined || isNoise(thread.newest.labels)) return undefined
      return gmailEvent(thread, account)
    } catch (error) {
      const code = retryable(error)
      if (code === undefined || id === "") throw error
      failed.push({ external_id: id, code })
      return undefined
    }
  })
  const { events: fromProvider, refused: fromScreening } = sortedItems(fetched)

  // A page is always oldest first; a `newest` read reverses the provider's newest-first order into that.
  const ordered = oldestFirst(scope.order === "newest" ? fromProvider : [...fromProvider].reverse())
  // Gmail's search takes no lower bound here, so the first call's window (its `since`, or 24 hours before now) is
  // applied to the events' own time and kept in the cursor for every resume.
  const since = started?.a ?? startTime(request, now)
  const bounded = ordered.filter((event) => Date.parse(event.occurred_at) >= since)

  // Every raw field a provider item cut was screened before the cut, so the events need no second screen.
  const refused = fromScreening
  const refusedIds = new Set(refused.map((entry) => entry.external_id))
  const keptIds = new Set(bounded.map((event) => event.external_id))
  const pageFailed = failed.filter((entry) => !keptIds.has(entry.external_id) && !refusedIds.has(entry.external_id))

  const build = (page: SourceEvent[]) =>
    eventsListResult({ source: GMAIL_SOURCE, account, owner }, page, CURSOR_BUDGET, false, {
      plugin: PLUGIN_PACKAGE,
      asOf,
      ...(request.scope === undefined ? {} : { scope: request.scope }),
      ...(refused.length === 0 ? {} : { refused }),
      ...(pageFailed.length === 0 ? {} : { failed: pageFailed }),
    })
  const step = pageStep({ events: bounded, offset: started?.o ?? 0, limit: request.limit, ...(started?.t === undefined ? {} : { token: started?.t }), ...(morePage === undefined ? {} : { next: morePage }), build, maxBytes: PAGE_MAX_BYTES })

  const state: GmailState = {
    q: searchDigest(scope.query),
    ...(step.token === undefined ? {} : { t: step.token }),
    ...(step.offset === 0 ? {} : { o: step.offset }),
    a: since,
  }
  // Any retryable failure holds the cursor back: an incoming cursor is returned unchanged, and a first call answers
  // a cursor for the start of its window so the next call reads the same provider page again.
  const cursor =
    pageFailed.length === 0
      ? encodeBoundCursor(binding(account, request.scope), state)
      : request.cursor !== undefined
        ? request.cursor
        : encodeBoundCursor(binding(account, request.scope), { q: searchDigest(scope.query), a: since })
  return eventsListResult({ source: GMAIL_SOURCE, account, owner }, step.page, cursor, step.more, {
    plugin: PLUGIN_PACKAGE,
    asOf,
    ...(request.scope === undefined ? {} : { scope: request.scope }),
    ...(refused.length === 0 ? {} : { refused }),
    ...(pageFailed.length === 0 ? {} : { failed: pageFailed }),
  })
}
