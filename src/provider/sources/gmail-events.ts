import { createHash } from "node:crypto"
import { decodeBoundCursor, encodeBoundCursor } from "@we-the-rebel-alliance/plugin-contract/cursor"
import {
  EVENT_LIMITS,
  type EventsListRequest,
  type EventsListResult,
  type FailedEvent,
  type RefusedEvent,
  type SourceEvent,
  eventsListResult,
  makeEvent,
  oldestFirst,
  startTime,
} from "@we-the-rebel-alliance/plugin-contract/events"
import type { CallContext } from "../accounts.js"
import { EVENT_SOURCE_READ_SCOPES } from "../domain/scopes.js"
import { GwsError } from "../errors.js"
import { threadFacts, type ThreadFacts } from "../domain/gmail.js"
import { threadUrl } from "../domain/mail.js"
import { sharedEmail, clip, recordOf, recordsOf } from "../domain/text.js"
import { each } from "./each.js"
import { type EventItem, refusedFor, sortedItems } from "./event-item.js"
import { CURSOR_BUDGET, CURSOR_PLUGIN, GMAIL_SCOPE_KEYS, GMAIL_SOURCE, PAGE_MAX_BYTES, PLUGIN_PACKAGE, pageStep } from "./page.js"
import { type SourceRuntime, assertCursorOwner, isOwnerHash, ownerHash, readData, resolveOwner } from "./read.js"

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
 *   search, the current window's opening time (`a`), when a multi-page walk started (`w`), the provider page it read,
 *   how far into that page it answered, and whether the walk has drained (`d`). Every `gmail.search_threads` call sends
 *   a server-side `after:` lower bound so older mailbox pages are never scanned, a page trimmed by `limit` continues
 *   where it stopped, a resumed walk keeps the original window, and once a walk drains the next call polls from
 *   `Math.max(since, w - 60_000)` instead of restarting from the initial window.
 * - A thread holding a secret is refused for good (`refused[]`, reason `secret`, by the contract's screening). A thread
 *   Gmail failed to answer this time (a rate limit, an outage or an unreadable hydrated answer) is recorded in the
 *   bounded cursor retry queue (`r`, up to 10 entries) and reported with `kept: true` in `failed[]`, allowing the walk
 *   and drained cursor to advance. Attempts 1 to 5 retry on each subsequent poll; further retries run once per day until
 *   7 days after the first failure, after which the thread is removed from `r` and refused permanently with reason
 *   `unreadable`. A direct retry returning `NOT_FOUND` (including `classifyFailure`'s `GWS_VALIDATION_ERROR` "not found"
 *   mapping) drops the deleted thread from `r`. When a resumed trimmed page (`o > 0`) encounters a search-page failure,
 *   or when `r` exceeds 10 entries, contains an invalid id, or the encoded cursor exceeds 1,024 characters, `kept` is
 *   stripped, the cursor is held back with `more: false` when failures are present, or `GWS_UNAVAILABLE` is thrown when
 *   no failures are present.
 */

/** The search a read without `scope.query` lists: mail excluding spam, trash, drafts, Promotions and Social. */
export const GMAIL_DEFAULT_QUERY = "-in:spam -in:trash -in:drafts -category:promotions -category:social"

/** Maximum epoch millisecond supported by JavaScript Date. */
const MAX_DATE_MS = 8_640_000_000_000_000
/** Overlap subtracted from the walk start time on drain to absorb clock skew and indexing lag. */
const DRAIN_OVERLAP_MS = 60_000

/** True when `value` is a safe integer epoch millisecond representable by `Date`. */
function isTimestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= MAX_DATE_MS
}

/** Strip negated `-(...)` and `-{...}` groups with balanced delimiter tracking so nested negations do not trigger `includeTrash`. */
function stripNegatedGroups(query: string): string {
  let out = ""
  let index = 0
  while (index < query.length) {
    const ch = query[index]
    const next = query[index + 1]
    if (ch === "-" && (next === "(" || next === "{") && (index === 0 || /[\s({|]/u.test(query[index - 1] ?? ""))) {
      const open = next
      const close = open === "(" ? ")" : "}"
      let depth = 0
      let cursor = index + 1
      while (cursor < query.length) {
        if (query[cursor] === open) depth += 1
        else if (query[cursor] === close) {
          depth -= 1
          if (depth === 0) {
            cursor += 1
            break
          }
        }
        cursor += 1
      }
      out += " "
      index = cursor
      continue
    }
    out += ch
    index += 1
  }
  return out
}

/** True when an explicit Gmail search asks positively for Trash or all folders (`in:trash` or `in:anywhere`). */
function queryNeedsTrash(query: string): boolean {
  const unquoted = query.replace(/"(?:\\.|[^"\\])*"/gu, " ")
  const cleaned = stripNegatedGroups(unquoted)
  return /(?:^|[\s({|])in:(?:trash|anywhere)(?=$|[\s)}|])/iu.test(cleaned)
}

/** Clamp an initial epoch-millisecond timestamp into the range valid for cursor encoding. */
function clampTimestamp(value: number): number {
  return Math.min(MAX_DATE_MS, Math.max(0, Math.floor(value)))
}

/** Compute the UTC epoch-second `after:` lower bound (minus 1 s for sub-second rounding). */
function afterBoundSeconds(sinceMs: number): number {
  return Math.max(0, Math.floor(sinceMs / 1000) - 1)
}

/** Append a server-side `after:` lower bound (minus 1 s for second rounding) without breaking `OR` or `|` precedence. */
function gmailQueryWithAfter(query: string, sinceMs: number): string {
  const afterSeconds = afterBoundSeconds(sinceMs)
  return /(?:\bOR\b|\|)/u.test(query) ? `(${query}) after:${afterSeconds}` : `${query} after:${afterSeconds}`
}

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

/** The search and the order a call names, checked. Without `scope.query`, spam, trash, drafts, Promotions and Social are excluded. */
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
  // `messageFacts` screened the raw subject, sender, recipient, cc and snippet before cutting any, so a message holding a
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

/** Maximum number of unreadable thread retry entries stored in a cursor. */
const MAX_RETRY_ENTRIES = 10
/** Number of immediate retries before switching to daily backoff. */
const MAX_FAST_ATTEMPTS = 5
/** Delay between retries once a thread reaches `MAX_FAST_ATTEMPTS`. */
const DAILY_BACKOFF_MS = 24 * 60 * 60 * 1000
/** Age after which a repeatedly unreadable thread is refused permanently. */
const GIVE_UP_AGE_MS = 7 * 24 * 60 * 60 * 1000
/** Permanent refusal detail emitted when a thread remains unreadable past the retry window. */
const UNREADABLE_DETAIL = "Gmail could not return this thread after repeated retries over 7 days."

/** Compact cursor entry: `[threadId, attempts, lastAttemptSec, firstAttemptSec]`. */
type RetryEntry = readonly [threadId: string, attempts: number, lastAttemptSec: number, firstAttemptSec: number]

/** The state a cursor holds: the search it belongs to, the page token it reached, its offset, and pending retries. */
interface GmailState extends Record<string, unknown> {
  /** The digest of the search the token belongs to. */
  readonly q: string
  /** gwscli's page token the cursor is walking, absent once the search is drained. */
  readonly t?: string
  /** How many events of that provider page the cursor answered. */
  readonly o?: number
  /** The window's opening time in epoch milliseconds, kept across retries and advanced once a walk drains. */
  readonly a: number
  /** When the current multi-page walk started in epoch milliseconds, so a drained walk never skips concurrent mail. */
  readonly w?: number
  /** True once the walk drained; the next call polls from `a` instead of resuming an old page. */
  readonly d?: boolean
  /** Digest of the account owner (`mailto:<email>`) that issued this cursor. */
  readonly h?: string
  /** Bounded retry queue of temporarily unreadable threads, kept across cursor advances and drains. */
  readonly r?: readonly RetryEntry[]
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

const GMAIL_STATE_KEYS = new Set(["q", "t", "o", "a", "w", "d", "h", "r"])

/** True when `value` contains an ASCII control character (0x00..0x1f or 0x7f). */
function hasAsciiControl(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

/** True when `value` is a non-empty, trimmed, control-free id that fits in the contract limit. */
function isValidRetryId(value: string): boolean {
  return value !== "" && value === value.trim() && !hasAsciiControl(value) && value.length <= EVENT_LIMITS.externalId
}

/** Validate the cursor retry queue strictly; any malformed, duplicate or oversized entry throws `CURSOR_INVALID`. */
function parseRetryQueue(raw: unknown, account: string): RetryEntry[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw) || raw.length > MAX_RETRY_ENTRIES) throw cursorRefusal(account)
  const seen = new Set<string>()
  const entries: RetryEntry[] = []
  for (const item of raw) {
    if (!Array.isArray(item) || item.length !== 4) throw cursorRefusal(account)
    const [threadId, attempts, lastAttemptSec, firstAttemptSec] = item as unknown[]
    if (typeof threadId !== "string" || !isValidRetryId(threadId)) {
      throw cursorRefusal(account)
    }
    if (seen.has(threadId)) throw cursorRefusal(account)
    if (typeof attempts !== "number" || !Number.isSafeInteger(attempts) || attempts < 1) throw cursorRefusal(account)
    if (typeof lastAttemptSec !== "number" || !Number.isSafeInteger(lastAttemptSec) || lastAttemptSec < 0) throw cursorRefusal(account)
    if (typeof firstAttemptSec !== "number" || !Number.isSafeInteger(firstAttemptSec) || firstAttemptSec < 0) throw cursorRefusal(account)
    if (firstAttemptSec > lastAttemptSec) throw cursorRefusal(account)
    seen.add(threadId)
    entries.push([threadId, attempts, lastAttemptSec, firstAttemptSec])
  }
  return entries.length === 0 ? undefined : entries
}

/** True when a retry entry should be attempted on this poll. */
function isRetryDue(entry: RetryEntry, nowMs: number): boolean {
  const [, attempts, lastAttemptSec] = entry
  return attempts < MAX_FAST_ATTEMPTS || nowMs - lastAttemptSec * 1000 >= DAILY_BACKOFF_MS
}

/** Record one retryable failure for a thread, returning either a permanent `unreadable` refusal or the updated queue entry. */
function recordRetryFailure(
  id: string,
  existing: RetryEntry | undefined,
  nowMs: number,
  nowSec: number,
): { readonly givenUp: true; readonly refused: RefusedEvent } | { readonly givenUp: false; readonly entry: RetryEntry } {
  const attempts = existing === undefined ? 1 : existing[1] + 1
  const firstAttemptSec = existing === undefined ? nowSec : existing[3]
  const lastAttemptSec = existing === undefined ? nowSec : Math.max(existing[2], nowSec)
  if (attempts >= MAX_FAST_ATTEMPTS && nowMs - firstAttemptSec * 1000 >= GIVE_UP_AGE_MS) {
    return {
      givenUp: true,
      refused: { external_id: id, reason: "unreadable", detail: UNREADABLE_DETAIL },
    }
  }
  return { givenUp: false, entry: [id, attempts, lastAttemptSec, firstAttemptSec] }
}

/** The state a cursor holds, when this account's search issued it. */
function gmailStateOf(cursor: string, account: string, scope: EventsListRequest["scope"], query: string): GmailState {
  const decoded = decodeBoundCursor(binding(account, scope), cursor)
  if (!decoded.ok) throw cursorRefusal(account)
  const state = decoded.state
  for (const key of Object.keys(state)) {
    if (!GMAIL_STATE_KEYS.has(key)) throw cursorRefusal(account)
  }
  const q = state["q"]
  const t = state["t"]
  const o = state["o"]
  const a = state["a"]
  const w = state["w"]
  const d = state["d"]
  const h = state["h"]
  const r = parseRetryQueue(state["r"], account)
  if (typeof q !== "string" || q !== searchDigest(query)) throw cursorRefusal(account)
  if (t !== undefined && (typeof t !== "string" || t === "")) throw cursorRefusal(account)
  if (o !== undefined && (typeof o !== "number" || !Number.isSafeInteger(o) || o < 0)) throw cursorRefusal(account)
  if (!isTimestamp(a)) throw cursorRefusal(account)
  if (w !== undefined && !isTimestamp(w)) throw cursorRefusal(account)
  if (d !== undefined && d !== true) throw cursorRefusal(account)
  if (d === true && (t !== undefined || o !== undefined || w !== undefined)) throw cursorRefusal(account)
  if (h !== undefined && !isOwnerHash(h)) throw cursorRefusal(account)
  return {
    q,
    ...(typeof t === "string" ? { t } : {}),
    ...(typeof o === "number" ? { o } : {}),
    a,
    ...(typeof w === "number" ? { w } : {}),
    ...(d === true ? { d: true } : {}),
    ...(typeof h === "string" ? { h } : {}),
    ...(r === undefined ? {} : { r }),
  }
}

/** True when Gmail reported that the requested thread no longer exists (including `classifyFailure`'s 404 mapping). */
function isNotFound(error: unknown): boolean {
  const failure = GwsError.from(error)
  if (failure === undefined) return false
  if (failure.code === "NOT_FOUND") return true
  return failure.code === "GWS_VALIDATION_ERROR" && /not found/i.test(failure.message)
}

/** A thread read Google failed this time, as the contract's retryable code; undefined for a failure that is not retryable. */
function retryable(error: unknown): FailedEvent["code"] | undefined {
  const code = GwsError.from(error)?.code
  if (code === "RATE_LIMITED") return "RATE_LIMITED"
  if (code === "GWS_UNAVAILABLE" || code === "TIMEOUT") return "UNAVAILABLE"
  return undefined
}

/** Extract the thread identifier from a search entry. */
function entryThreadId(entry: Record<string, unknown>): string {
  const rawId = typeof entry["id"] === "string" ? entry["id"].trim() : ""
  const rawThreadId = typeof entry["threadId"] === "string" ? entry["threadId"].trim() : ""
  return rawId !== "" ? rawId : rawThreadId
}

/** Hydrate one thread id directly from Gmail and convert it to an event or secret refusal. */
async function hydrateThreadById(
  read: (operation: string, input: Record<string, unknown>) => Promise<Record<string, unknown>>,
  id: string,
  account: string,
): Promise<EventItem> {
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
  if (isNoise(hydrated.newest.labels)) return undefined
  return gmailEvent(hydrated, account)
}

/** Deduplicate events by `external_id`, excluding refused ids. */
function uniqueEvents(events: readonly SourceEvent[], refusedIds: ReadonlySet<string>): SourceEvent[] {
  const out: SourceEvent[] = []
  const seen = new Set<string>()
  for (const event of events) {
    if (refusedIds.has(event.external_id) || seen.has(event.external_id)) continue
    seen.add(event.external_id)
    out.push(event)
  }
  return out
}

/** Deduplicate refusals by `external_id`. */
function uniqueRefusals(refusals: readonly RefusedEvent[]): RefusedEvent[] {
  const out: RefusedEvent[] = []
  const seen = new Set<string>()
  for (const entry of refusals) {
    if (seen.has(entry.external_id)) continue
    seen.add(entry.external_id)
    out.push(entry)
  }
  return out
}

/** Deduplicate failed entries by `external_id`, excluding delivered and refused ids. */
function uniqueFailed(failed: readonly FailedEvent[], excludedIds: ReadonlySet<string>): FailedEvent[] {
  const out: FailedEvent[] = []
  const seen = new Set<string>()
  for (const entry of failed) {
    if (excludedIds.has(entry.external_id) || seen.has(entry.external_id)) continue
    seen.add(entry.external_id)
    out.push(entry)
  }
  return out
}

/**
 * Lists the Gmail threads of `account` after the request's cursor, or since its `since`. `runtime.read` runs each read
 * under the plugin's read policy; `ctx` cancels them.
 */
export async function gmailEvents(
  runtime: SourceRuntime,
  account: string,
  request: EventsListRequest,
  ctx: CallContext,
  now = Date.now(),
): Promise<EventsListResult> {
  const scope = gmailScope(request)
  const sourceCtx: CallContext = { ...ctx, brokerScopes: EVENT_SOURCE_READ_SCOPES.gmail }
  const read = (operation: string, input: Record<string, unknown>): Promise<Record<string, unknown>> =>
    readData({ runtime, account, operation, input, ctx: sourceCtx })
  const owner = await resolveOwner(runtime, account, sourceCtx)
  const decoded = request.cursor === undefined ? undefined : gmailStateOf(request.cursor, account, request.scope, scope.query)
  if (decoded !== undefined) assertCursorOwner(decoded.h, owner, account)
  const h = ownerHash(owner.id)
  // A drained cursor opens a fresh poll starting from its advanced `a`; a mid-walk cursor keeps its window.
  // Pending retries in `r` are carried across drained cursors alike.
  const started = decoded?.d === true ? undefined : decoded
  const since = decoded?.d === true ? decoded.a : (started?.a ?? clampTimestamp(startTime(request, now)))
  const walkStartedAt = started?.w ?? clampTimestamp(now)
  const nowSec = Math.max(0, Math.floor(now / 1000))
  const asOf = new Date(now).toISOString()

  const incomingRetries = new Map<string, RetryEntry>()
  for (const entry of decoded?.r ?? []) {
    incomingRetries.set(entry[0], entry)
  }

  const listed = await read("gmail.search_threads", {
    query: gmailQueryWithAfter(scope.query, since),
    pageSize: PAGE_SIZE,
    ...(queryNeedsTrash(scope.query) ? { includeTrash: true } : {}),
    ...(started?.t === undefined ? {} : { pageToken: started.t }),
  })
  const rawEntries = recordsOf(listed["threads"] ?? listed["items"] ?? listed["messages"])
  const morePage = typeof listed["nextPageToken"] === "string" && listed["nextPageToken"] !== "" ? listed["nextPageToken"] : undefined

  // Deduplicate search entries by thread id so one poll never hydrates or increments retry count twice.
  const entries: Record<string, unknown>[] = []
  const seenSearchIds = new Set<string>()
  for (const entry of rawEntries) {
    const id = entryThreadId(entry)
    if (id !== "") {
      if (seenSearchIds.has(id)) continue
      seenSearchIds.add(id)
    }
    entries.push(entry)
  }

  const nextRetries = new Map<string, RetryEntry>()
  const givenUpRefusals: RefusedEvent[] = []
  const failed: FailedEvent[] = []
  const searchFailedIds = new Set<string>()
  let normalSearchFailed = false
  let invalidRetryId = false

  const fetched = await each(entries, FETCHES, async (entry): Promise<EventItem> => {
    const id = entryThreadId(entry)
    if (id !== "") {
      const priorRetry = incomingRetries.get(id)
      if (priorRetry !== undefined && !isRetryDue(priorRetry, now)) {
        nextRetries.set(id, priorRetry)
        return undefined
      }
    }
    try {
      const thread = threadFacts(entry)
      if (thread === undefined && id !== "") {
        return await hydrateThreadById(read, id, account)
      }
      if (thread === undefined || isNoise(thread.newest.labels)) return undefined
      return gmailEvent(thread, account)
    } catch (error) {
      const code = retryable(error)
      if (code === undefined || id === "") throw error
      searchFailedIds.add(id)
      if (!incomingRetries.has(id)) normalSearchFailed = true
      if (!isValidRetryId(id)) {
        invalidRetryId = true
        failed.push({ external_id: id, code })
        return undefined
      }
      const outcome = recordRetryFailure(id, incomingRetries.get(id), now, nowSec)
      if (outcome.givenUp) {
        givenUpRefusals.push(outcome.refused)
      } else {
        nextRetries.set(id, outcome.entry)
        failed.push({ external_id: id, code, kept: true })
      }
      return undefined
    }
  })
  const { events: fromProvider, refused: searchRefused } = sortedItems(fetched)

  // Retry due entries from the incoming queue directly when the current search page did not already include them.
  const dueRetries: RetryEntry[] = []
  for (const [id, entry] of incomingRetries) {
    if (seenSearchIds.has(id)) continue
    if (!isRetryDue(entry, now)) {
      nextRetries.set(id, entry)
      continue
    }
    dueRetries.push(entry)
  }
  const retriedItems = await each(dueRetries, FETCHES, async (entry): Promise<EventItem> => {
    const id = entry[0]
    try {
      return await hydrateThreadById(read, id, account)
    } catch (error) {
      if (isNotFound(error)) return undefined
      const code = retryable(error)
      if (code === undefined) throw error
      const outcome = recordRetryFailure(id, entry, now, nowSec)
      if (outcome.givenUp) {
        givenUpRefusals.push(outcome.refused)
      } else {
        nextRetries.set(id, outcome.entry)
        failed.push({ external_id: id, code, kept: true })
      }
      return undefined
    }
  })
  const { events: retriedEvents, refused: retriedRefused } = sortedItems(retriedItems)

  // Split events already tracked in `r` out of the normal search slice so a retried thread recovering mid-page
  // cannot shift `startOffset` past itself and get skipped on a trimmed page.
  const orderedSearch = oldestFirst(scope.order === "newest" ? fromProvider : [...fromProvider].reverse())
  const searchMatchesWindow = orderedSearch.filter((event) => Date.parse(event.occurred_at) >= since)
  const searchRetriedEvents = orderedSearch.filter((event) => incomingRetries.has(event.external_id))
  const searchNormalBounded = orderedSearch.filter((event) => !incomingRetries.has(event.external_id) && Date.parse(event.occurred_at) >= since)

  // Every raw field a provider item cut was screened before the cut, so the events need no second screen.
  const refused = uniqueRefusals([...searchRefused, ...retriedRefused, ...givenUpRefusals])
  const refusedIds = new Set(refused.map((entry) => entry.external_id))
  const uniqueSearchBounded = uniqueEvents(searchNormalBounded, refusedIds)
  const uniqueRetriedEvents = uniqueEvents([...searchRetriedEvents, ...retriedEvents], refusedIds)
  const allEventIds = new Set([...uniqueSearchBounded, ...uniqueRetriedEvents].map((event) => event.external_id))
  const excludedFromFailed = new Set([...allEventIds, ...refusedIds])
  const pageFailed = uniqueFailed(failed, excludedFromFailed)

  // Drop delivered or permanently refused threads from the retry queue; any retried event trimmed by limit/budget is restored below.
  for (const id of excludedFromFailed) nextRetries.delete(id)

  // Stop walking `nextPageToken` on a newest-first page only when every listed entry hydrated cleanly with no noise,
  // no secret refusal and no retryable failure, and every thread predates the `after:` rounding buffer.
  const lowerBoundMs = afterBoundSeconds(since) * 1000
  const pastWindow =
    scope.order === "newest" &&
    entries.length > 0 &&
    fromProvider.length === entries.length &&
    searchMatchesWindow.length === 0 &&
    searchFailedIds.size === 0 &&
    searchRefused.length === 0 &&
    fromProvider.every((event) => Date.parse(event.occurred_at) < lowerBoundMs)
  const nextPage = pastWindow ? undefined : morePage

  const build = (page: SourceEvent[]) =>
    eventsListResult({ source: GMAIL_SOURCE, account, owner }, page, CURSOR_BUDGET, false, {
      plugin: PLUGIN_PACKAGE,
      asOf,
      ...(request.scope === undefined ? {} : { scope: request.scope }),
      ...(refused.length === 0 ? {} : { refused }),
      ...(pageFailed.length === 0 ? {} : { failed: pageFailed }),
    })
  const startOffset = started?.o ?? 0
  const searchSlice = uniqueSearchBounded.slice(startOffset)
  const candidates = uniqueEvents(oldestFirst([...uniqueRetriedEvents, ...searchSlice]), refusedIds)
  const rawStep = pageStep({
    events: candidates,
    offset: 0,
    limit: request.limit,
    ...(started?.t === undefined ? {} : { token: started?.t }),
    ...(nextPage === undefined ? {} : { next: nextPage }),
    build,
    maxBytes: PAGE_MAX_BYTES,
  })
  // Never silently drop events when the page envelope cannot fit the next item, and never drain unread mail on limit: 0.
  const stalled = rawStep.page.length === 0 && !rawStep.more && candidates.length > 0
  if (stalled && request.limit > 0) {
    throw new GwsError("TOO_LARGE", `the page envelope cannot fit the next Gmail event within its ${PAGE_MAX_BYTES}-byte limit`, {
      next: "Narrow the Gmail query or retry with fewer refusals or failures on the page.",
    })
  }
  const deliveredIds = new Set(rawStep.page.map((event) => event.external_id))
  for (const event of uniqueRetriedEvents) {
    if (!deliveredIds.has(event.external_id)) {
      const prior = incomingRetries.get(event.external_id)
      if (prior !== undefined) nextRetries.set(event.external_id, prior)
    }
  }
  const nextRetryList = [...nextRetries.values()]
  const searchDeliveredCount = searchSlice.filter((event) => deliveredIds.has(event.external_id)).length
  const trimmed = searchDeliveredCount < searchSlice.length || uniqueRetriedEvents.some((event) => !deliveredIds.has(event.external_id))
  const token = started?.t
  const step = stalled
    ? { page: [] as SourceEvent[], offset: startOffset, more: true, ...(token === undefined ? {} : { token }) }
    : trimmed
      ? { page: rawStep.page, offset: startOffset + searchDeliveredCount, more: true, ...(token === undefined ? {} : { token }) }
      : rawStep

  const allKept = pageFailed.every((entry) => entry.kept === true)
  const drained = !step.more && allKept
  const state: GmailState = drained
    ? {
        q: searchDigest(scope.query),
        a: Math.max(since, walkStartedAt - DRAIN_OVERLAP_MS),
        d: true,
        h,
        ...(nextRetryList.length === 0 ? {} : { r: nextRetryList }),
      }
    : {
        q: searchDigest(scope.query),
        ...(step.token === undefined ? {} : { t: step.token }),
        ...(step.offset === 0 ? {} : { o: step.offset }),
        a: since,
        w: walkStartedAt,
        h,
        ...(nextRetryList.length === 0 ? {} : { r: nextRetryList }),
      }

  // Keep `r` bounded to MAX_RETRY_ENTRIES and within EVENT_LIMITS.cursor. On overflow, fall back to outage semantics:
  // strip `kept` from `failed[]` and hold the cursor back so the consumer retries this page on the next call.
  let encodedCursor: string | undefined
  if (nextRetryList.length <= MAX_RETRY_ENTRIES) {
    try {
      const candidate = encodeBoundCursor(binding(account, request.scope), state)
      if (candidate.length <= EVENT_LIMITS.cursor) encodedCursor = candidate
    } catch {
      encodedCursor = undefined
    }
  }
  const overflowed = encodedCursor === undefined
  const resumedSearchFailure = startOffset > 0 && normalSearchFailed
  const holdBack = overflowed || invalidRetryId || resumedSearchFailure
  const finalFailed: FailedEvent[] = holdBack ? pageFailed.map(({ kept: _kept, ...rest }) => rest) : pageFailed
  if (holdBack && finalFailed.length === 0) {
    const detail = overflowed
      ? "Gmail retry state could not fit in the cursor limit"
      : invalidRetryId
        ? "Gmail returned an invalid thread id on a failed read"
        : "Gmail failed a resumed page without a retryable failure entry"
    throw new GwsError("GWS_UNAVAILABLE", detail, {
      next: "Retry the poll later.",
    })
  }
  let fallbackCursor: string | undefined
  if (holdBack && request.cursor === undefined) {
    try {
      fallbackCursor = encodeBoundCursor(binding(account, request.scope), { q: searchDigest(scope.query), a: since, w: walkStartedAt, h })
    } catch {
      throw new GwsError("GWS_UNAVAILABLE", "Gmail cursor could not fit in the cursor limit", {
        next: "Retry the poll later.",
      })
    }
  }
  const cursor = !holdBack
    ? encodedCursor!
    : request.cursor !== undefined
      ? request.cursor
      : fallbackCursor!
  const more = holdBack ? false : step.more
  const page = resumedSearchFailure ? ([] as SourceEvent[]) : step.page
  return eventsListResult({ source: GMAIL_SOURCE, account, owner }, page, cursor, more, {
    plugin: PLUGIN_PACKAGE,
    asOf,
    ...(request.scope === undefined ? {} : { scope: request.scope }),
    ...(refused.length === 0 ? {} : { refused }),
    ...(finalFailed.length === 0 ? {} : { failed: finalFailed }),
  })
}
