import { createHash } from "node:crypto"
import { decodeBoundCursor, encodeBoundCursor } from "@we-the-rebel-alliance/plugin-contract/cursor"
import {
  EVENT_LIMITS,
  type EventsGap,
  type EventsListRequest,
  type EventsListResult,
  type EventsRemoval,
  type FailedEvent,
  type RefusedEvent,
  type SourceEvent,
  eventsListResult,
  fitPage,
  makeEvent,
  oldestFirst,
  screenEvents,
  startTime,
} from "@we-the-rebel-alliance/plugin-contract/events"
import { GwsError, throwIfCancelled } from "../domain/errors.js"
import { type GmailMessage, MESSAGE_FIELDS, type MessageFacts, NOISE_QUERY, isNoise, messageFacts } from "../domain/gmail.js"
import type { CallContext } from "../accounts.js"
import type { Runtime } from "../index.js"
import { each } from "./each.js"
import { CURSOR_PLUGIN, PAGE_MAX_BYTES, PLUGIN_PACKAGE } from "./page.js"

/**
 * events_list for Gmail, the source `gws.gmail`: the messages that arrived
 * since a cursor, as the source contract's events, for a collector
 * and any other consumer. Every call is
 * plain reads through the runtime, so each one passes the plugin's policy
 * and audit like a read; the tool asserts gws.events_list, then
 * gws.read on each operation, before any of them runs.
 *
 * - The first listing (no cursor) searches messages.list for everything
 *   after `since`, oldest first, after noting the mailbox's history id.
 *   Then it follows history.list from that id, so a message that arrives
 *   meanwhile is listed too (at worst twice; the consumer drops the repeat).
 * - `scope.query` narrows the listing to one Gmail search, such as
 *   `in:inbox` or `label:work`. When `scope.query` targets only the inbox
 *   (`in:inbox` or `label:inbox`), the listing follows `history.list` with
 *   `labelId: "INBOX"`. Other searches cannot run in history, so they keep
 *   reading the search after `since`; a new match arrives on the next call.
 * - `scope.order` is `oldest` (the feed, the default) or `newest`. A newest
 *   read lists the newest matches of the window, oldest first as a page
 *   always is, and then follows what arrives. Without `since` its window has
 *   no lower bound, so "the newest 20 in my inbox" needs no guessed time
 *   window. A window read only in part says so with
 *   `gap: { reason: "window-truncated", since }`.
 * - A history id Gmail no longer keeps (it answers 404) falls back to the
 *   search, from the last event listed, and the page says so with
 *   `gap: { reason: "expired", since }`.
 * - A message whose `from` address matches the signed-in mailbox owner marks
 *   that `from` actor with `self: true`.
 * - While following history, permanently deleted non-noise messages
 *   (`messagesDeleted`) emit `removals[]` with `reason: "deleted"`, and
 *   non-noise messages moved to trash or spam (`labelsAdded` with `TRASH` or
 *   `SPAM`) emit `removals[]` with `reason: "withheld"`. Removing `TRASH` or
 *   `SPAM` (`labelsRemoved`) re-lists a restored non-noise message (on an
 *   inbox-narrowed feed, when `INBOX` is present).
 * - On an inbox-narrowed feed (`in:inbox` or `label:inbox`), non-noise
 *   messages leaving `INBOX` (`labelsRemoved` with `INBOX`) emit `removals[]`
 *   with `reason: "withheld"`, and messages entering `INBOX` (`labelsAdded`
 *   with `INBOX`) are listed as events. On the whole-mailbox feed (no
 *   `scope.query`), archiving (`labelsRemoved` with `INBOX`) or returning a
 *   message to the inbox (`labelsAdded` with `INBOX`) re-lists the non-noise
 *   message with its updated `labels` and `hash`, without emitting a removal.
 * - Spam, trash, drafts, Promotions and Social are left out
 *   (`NOISE_LABELS`); noise messages emit no removals, and a message deleted
 *   after it was listed is skipped on fetch.
 * - A message holding a secret is refused for good (`refused[]`, reason
 *   `secret`, by the contract's screening); a message Google failed to
 *   answer this time (a 5xx or a rate limit) is `failed[]`, and the page
 *   answers the cursor it was called with, so the next call reads it again.
 *   While `failed[]` holds the cursor back, the page still delivers its other
 *   `removals[]` (excluding any id in `failed[]`), and the next read delivers
 *   them again.
 * - The cursor is the contract's version 2, bound to (gws, gmail, account,
 *   scope), and names a digest of the mailbox's address, so a cursor from
 *   another account, another scope or a changed sign-in is refused; any
 *   other cursor is `CURSOR_INVALID`.
 */

/** The `source` of Gmail events. */
export const GMAIL_SOURCE = "gmail"

/** The scope keys this source declares: the Gmail search a read narrows to, and the order it reads in. */
export const GMAIL_SCOPE_KEYS: readonly string[] = ["query", "order"]

/** Every read events_list makes for Gmail. The tool asserts gws.read on `<account>:<operation>` for each before it runs any. */
export const GMAIL_READS = ["gmail.users.getProfile", "gmail.users.history.list", "gmail.users.messages.list", "gmail.users.messages.get"] as const

/** The operation `gws.events_list` is asserted on: the history the listing follows. */
export const GMAIL_FOLLOW = "gmail.users.history.list"

/** Ids per messages.list or history.list page. */
const PAGE_SIZE = 500
/** The most messages.list pages the first listing reads: after that, `since` is too early. */
const SEARCH_PAGES = 20
/** The most history.list pages one call reads; the cursor carries on from there. */
const HISTORY_PAGES = 5
/** messages.get calls at once. */
const FETCHES = 4
/** The most removals one page may carry, matching the contract's `removalProblems` cap. */
const MAX_REMOVALS = 500

/** The headers and snippet only, for a message whose full body is over gws's output cap. */
const METADATA_FIELDS = "id,threadId,labelIds,snippet,internalDate,payload(headers(name,value))"

/** The history types `events_list` follows: arrivals, deletions, and label changes for inbox, trash and spam. */
const HISTORY_TYPES = ["messageAdded", "messageDeleted", "labelAdded", "labelRemoved"] as const

/** The history fields `events_list` reads: ids, non-noise arrivals, deletions with labels, and label changes. */
const HISTORY_FIELDS =
  "history(id,messagesAdded(message(id,labelIds)),messagesDeleted(message(id,labelIds)),labelsAdded(labelIds,message(id,labelIds)),labelsRemoved(labelIds,message(id,labelIds))),historyId,nextPageToken"

/** Labels whose addition moves a message out of the feed without deleting Gmail's copy (`withheld`). */
const WITHHELD_LABELS: ReadonlySet<string> = new Set(["TRASH", "SPAM"])

/**
 * Noise labels a listed message never carries: drafts, Promotions and Social. When an inbox message is trashed or
 * marked spam, Gmail reports `TRASH` or `SPAM` on the post-change `labelsRemoved` record, so inbox-removal checks
 * filter out these permanently excluded labels rather than `TRASH` and `SPAM`.
 */
const NEVER_LISTED_LABELS: ReadonlySet<string> = new Set(["DRAFT", "CATEGORY_PROMOTIONS", "CATEGORY_SOCIAL"])

const isNeverListed = (labelIds: readonly string[]): boolean => labelIds.some((label) => NEVER_LISTED_LABELS.has(label))

/** Whether `scope.query` targets only the inbox (`in:inbox` or `label:inbox`), which `history.list` follows via `labelId: "INBOX"`. */
function isInboxOnlyQuery(query: string | undefined): boolean {
  if (query === undefined) return false
  const normalised = query.trim().toLowerCase()
  return normalised === "in:inbox" || normalised === "label:inbox"
}

/** The orders a read names: the feed's own oldest first, or a window's newest matches. */
const ORDERS = ["oldest", "newest"] as const
type Order = (typeof ORDERS)[number]

/** What a call narrows the source to: a Gmail search, and the order. */
interface ReadScope {
  readonly query?: string
  readonly order: Order
}

/** Searching messages after `t` (epoch ms), the mailbox's history at `h0` when the search began; `l` is the last message listed. */
interface Search {
  readonly p: "s"
  readonly h0: string
  readonly t: number
  readonly l?: string
}

/** Following history from record `h`, of whose actionable items the first `n` are listed; `t` is the last event's time, for a fallback. */
interface Follow {
  readonly p: "h"
  readonly h: string
  readonly n: number
  readonly t: number
}

/** The newest page of a window, read again until it lists without a failed message; `h` is the mailbox's history id when it began. */
interface Newest {
  readonly p: "n"
  readonly h: string
  readonly t: number
}

type State = Search | Follow | Newest

/** A message to fetch, where the listing stands once it is listed, and its order in the history walk (-1 outside history). */
interface Candidate {
  readonly id: string
  readonly after: State
  readonly seq: number
}

/** One actionable item in a Gmail history record: a non-noise arrival, or a deletion/inbox removal. */
type HistoryItem =
  | { readonly kind: "add"; readonly id: string }
  | { readonly kind: "remove"; readonly id: string; readonly reason: "deleted" | "withheld" }

/** A removal learned from history, with its cursor position and walk order. */
interface RemovalOp {
  readonly id: string
  readonly reason: "deleted" | "withheld"
  readonly after: Follow
  readonly seq: number
}

/** A fetched event paired with its cursor position and walk order. */
interface ListedEvent {
  readonly event: SourceEvent
  readonly after: State
  readonly seq: number
}

type Data = Record<string, unknown>

const record = (value: unknown): Data => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Data) : {})
const list = (value: unknown): Data[] => (Array.isArray(value) ? value.map(record) : [])
const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [])
const messageId = (value: unknown): string | undefined => {
  const id = record(value)["id"]
  return typeof id === "string" && id.length > 0 && id.length <= EVENT_LIMITS.externalId && ![...id].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)
    ? id
    : undefined
}
/** A Gmail history id: a decimal string. */
const historyId = (value: unknown): string | undefined =>
  typeof value === "string" && /^\d{1,20}$/.test(value) ? BigInt(value).toString() : typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? String(value) : undefined
const step = (id: string, by: bigint) => {
  const value = BigInt(id) + by
  return (value < 0n ? 0n : value).toString()
}
const before = (a: string, b: string) => BigInt(a) < BigInt(b)

/** The cursor's binding: the plugin, the source, the account and the scope the call named. */
const binding = (account: string, scope: EventsListRequest["scope"]) => ({ plugin: CURSOR_PLUGIN, source: GMAIL_SOURCE, account, scope: scope ?? {} })

/** The state a cursor holds, when this account's mailbox issued it. */
function stateOf(cursor: string, account: string, mailbox: string, scope: EventsListRequest["scope"]): State {
  const decoded = decodeBoundCursor(binding(account, scope), cursor)
  const state = decoded.ok ? decoded.state : undefined
  const refuse = () => new GwsError("CURSOR_INVALID", `the cursor was not issued by events_list for account '${account}', this scope and its mailbox`)
  if (!state || state["a"] !== account || state["o"] !== mailbox) throw refuse()
  const { p, t } = state
  if (typeof t !== "number" || !Number.isSafeInteger(t) || t < 0) throw refuse()
  if (p === "s") {
    const h0 = historyId(state["h0"])
    const l = state["l"]
    if (!h0 || (l !== undefined && typeof l !== "string")) throw refuse()
    return { p, h0, t, ...(typeof l === "string" ? { l } : {}) }
  }
  if (p === "n") {
    const h = historyId(state["h"])
    if (!h) throw refuse()
    return { p, h, t }
  }
  const h = historyId(state["h"])
  const n = state["n"]
  if (p !== "h" || !h || typeof n !== "number" || !Number.isSafeInteger(n) || n < 0) throw refuse()
  return { p, h, n, t }
}

/** The search and the order a call names, checked; a call without them reads every message, oldest first. */
function readScope(request: EventsListRequest): ReadScope {
  const named = request.scope ?? {}
  const query = named["query"]
  if (query !== undefined && (typeof query !== "string" || query.trim() === "")) {
    throw new GwsError("INPUT_INVALID", 'scope.query must be one Gmail search, such as "in:inbox"', {
      next: 'Pass one string under scope.query, such as "in:inbox", or leave it out.',
    })
  }
  const order = named["order"]
  if (order !== undefined && (typeof order !== "string" || !ORDERS.includes(order as Order))) {
    throw new GwsError("INPUT_INVALID", 'scope.order must be "oldest" or "newest"', {
      next: 'Pass "oldest" for the feed, "newest" for a window\'s newest matches, or leave it out.',
    })
  }
  return { ...(typeof query === "string" ? { query } : {}), order: (order as Order | undefined) ?? "oldest" }
}

function toEvent(facts: MessageFacts, account: string, ownerAddress: string): SourceEvent {
  const thread = facts.threadId ? encodeURIComponent(facts.threadId) : undefined
  return makeEvent({
    source: GMAIL_SOURCE,
    account,
    external_id: facts.id,
    kind: "message",
    occurred_at: facts.time,
    thread: thread ? `gmail-thread:${thread}` : null,
    actors: facts.people.map((person) => ({
      role: person.role,
      id: `mailto:${person.address}`,
      ...(person.name ? { name: person.name } : {}),
      ...(person.role === "from" && person.address.toLowerCase() === ownerAddress ? { self: true } : {}),
    })),
    title: facts.subject,
    text: facts.text,
    url: thread ? `https://mail.google.com/mail/u/0/#all/${thread}` : null,
    labels: facts.labels,
  })
}

/**
 * The ordered items of one Gmail history record: non-noise arrivals, restores and inbox-label updates first, then
 * removals coalesced per message id (`deleted` wins over `withheld`). Noise messages that the feed never listed
 * produce neither fetches nor removals.
 */
function historyItems(entry: Data, inboxOnly: boolean): HistoryItem[] {
  const addedIds = new Set<string>()
  const markAdded = (id: string | undefined): void => {
    if (id !== undefined) addedIds.add(id)
  }
  const removals = new Map<string, "deleted" | "withheld">()
  const markRemoved = (id: string | undefined, reason: "deleted" | "withheld"): void => {
    if (id === undefined) return
    if (removals.get(id) !== "deleted") removals.set(id, reason)
  }
  const unlabelledEntries = list(entry["labelsRemoved"])
  const removedInEntry = new Map<string, string[]>()
  for (const unlabelled of unlabelledEntries) {
    const id = messageId(unlabelled["message"])
    if (id === undefined) continue
    const removed = strings(unlabelled["labelIds"])
    const existing = removedInEntry.get(id)
    if (existing) existing.push(...removed)
    else removedInEntry.set(id, removed)
  }
  for (const added of list(entry["messagesAdded"])) {
    const message = record(added["message"])
    if (!isNoise(strings(message["labelIds"]))) markAdded(messageId(message))
  }
  for (const deleted of list(entry["messagesDeleted"])) {
    const message = record(deleted["message"])
    if (!isNoise(strings(message["labelIds"]))) markRemoved(messageId(message), "deleted")
  }
  for (const labelled of list(entry["labelsAdded"])) {
    const addedLabels = strings(labelled["labelIds"])
    const message = record(labelled["message"])
    const id = messageId(message)
    const currentLabels = strings(message["labelIds"])
    if (addedLabels.some((label) => WITHHELD_LABELS.has(label))) {
      const priorLabels = [...currentLabels.filter((label) => !addedLabels.includes(label)), ...(id === undefined ? [] : (removedInEntry.get(id) ?? []))]
      if (!isNoise(priorLabels)) markRemoved(id, "withheld")
    } else if (addedLabels.includes("INBOX") && !isNoise(currentLabels)) {
      markAdded(id)
    }
  }
  for (const unlabelled of unlabelledEntries) {
    const removedLabels = strings(unlabelled["labelIds"])
    const message = record(unlabelled["message"])
    const id = messageId(message)
    const currentLabels = strings(message["labelIds"])
    if (removedLabels.some((label) => WITHHELD_LABELS.has(label))) {
      if (!isNoise(currentLabels) && (!inboxOnly || currentLabels.includes("INBOX"))) markAdded(id)
    }
    if (removedLabels.includes("INBOX")) {
      if (inboxOnly) {
        if (!isNeverListed(currentLabels)) markRemoved(id, "withheld")
      } else if (!isNoise(currentLabels) && (id === undefined || !removals.has(id))) {
        markAdded(id)
      }
    }
  }
  const items: HistoryItem[] = []
  for (const id of addedIds) items.push({ kind: "add", id })
  for (const [id, reason] of removals) items.push({ kind: "remove", id, reason })
  return items
}

/**
 * Coalesces history removals to one contract entry per external_id; `deleted` overrides `withheld`, failed ids stay
 * out, and a `withheld` removal superseded by a later delivered restore of the same id on this page is omitted.
 */
function coalesceRemovals(
  ops: readonly RemovalOp[],
  at: string,
  exclude: ReadonlySet<string>,
  deliveredSeq: ReadonlyMap<string, number>,
): EventsRemoval[] {
  const byId = new Map<string, "deleted" | "withheld">()
  for (const op of ops) {
    if (exclude.has(op.id)) continue
    if (op.reason === "withheld") {
      const restoredAt = deliveredSeq.get(op.id)
      if (restoredAt !== undefined && restoredAt > op.seq) continue
    }
    if (byId.get(op.id) !== "deleted") byId.set(op.id, op.reason)
  }
  return [...byId.entries()].map(([external_id, reason]) => ({ external_id, at, reason }))
}

/** A message read Google failed this time, as the contract's retryable code; undefined for a failure that is not per message. */
function retryable(error: unknown): FailedEvent["code"] | undefined {
  const status = GwsError.from(error)?.status
  if (status === 429) return "RATE_LIMITED"
  if (status !== undefined && status >= 500) return "UNAVAILABLE"
  return undefined
}

/**
 * Lists the Gmail messages of `account` after the request's cursor, or
 * since its `since`. `runtime.read` runs each read under the plugin's read
 * policy; `ctx` cancels them.
 */
export async function gmailEvents(runtime: Pick<Runtime, "read">, account: string, request: EventsListRequest, ctx: CallContext, now = Date.now()): Promise<EventsListResult> {
  const read = async (operation: string, params: Data, fields: string): Promise<Data> =>
    record((await runtime.read({ account, operation, params: { userId: "me", ...params }, fields }, ctx)).data)
  /** The status of a Google API error, such as 404 for a history id Gmail no longer keeps or a message deleted since. */
  const status = (error: unknown) => GwsError.from(error)?.status
  const scope = readScope(request)
  const inboxOnly = isInboxOnlyQuery(scope.query)
  const canFollowHistory = scope.query === undefined || inboxOnly

  const profile = await read("gmail.users.getProfile", {}, "emailAddress,historyId")
  const address = typeof profile["emailAddress"] === "string" ? profile["emailAddress"].trim().toLowerCase() : ""
  const head = historyId(profile["historyId"])
  if (!address || !head) throw new GwsError("GWS_API_ERROR", "Gmail's profile answered without the account's address or history id")
  const owner = { id: `mailto:${address}`, label: address }
  const mailbox = createHash("sha256").update(address).digest("hex").slice(0, 16)

  /** Every message after `t` that `query` matches, oldest first; `want` stops at that many for the newest page. */
  const searched = new Map<number, { ids: string[]; complete: boolean }>()
  const search = async (t: number, want?: number): Promise<{ ids: string[]; complete: boolean }> => {
    const known = searched.get(t)
    if (known) return known
    const ids: string[] = []
    let pageToken: string | undefined
    let complete = false
    for (let page = 0; page < SEARCH_PAGES; page++) {
      // Gmail's after: takes whole seconds; events before `t` are dropped below.
      const after = t > 0 ? `after:${Math.max(0, Math.floor(t / 1000) - 1)} ` : ""
      const query = scope.query === undefined ? "" : `${scope.query} `
      const q = `${after}${query}${NOISE_QUERY}`
      const data = await read("gmail.users.messages.list", { q, maxResults: want === undefined ? PAGE_SIZE : Math.min(PAGE_SIZE, want), ...(pageToken ? { pageToken } : {}) }, "messages(id),nextPageToken")
      ids.push(...list(data["messages"]).flatMap((message) => (typeof message["id"] === "string" ? [message["id"]] : [])))
      pageToken = typeof data["nextPageToken"] === "string" ? data["nextPageToken"] : undefined
      if (!pageToken) {
        complete = true
        break
      }
      if (want !== undefined && ids.length >= want) break
    }
    if (!complete && want === undefined) {
      throw new GwsError("GWS_VALIDATION_ERROR", `more than ${SEARCH_PAGES * PAGE_SIZE} messages matched after since`, {
        next: "Call events_list again with a later since, or narrow scope.query.",
      })
    }
    // messages.list answers newest first; a page reads oldest first.
    const found = { ids: [...new Set(ids)].reverse(), complete }
    searched.set(t, found)
    return found
  }

  /** History records from `from`: non-noise added messages up to `room`, removals up to the page cap, and where that leaves the listing. */
  const follow = async (
    from: Follow,
    room: number,
    alreadyAdded: ReadonlySet<string>,
  ): Promise<{ added: Candidate[]; removals: RemovalOp[]; addSeqs: Map<string, number[]>; state: Follow; more: boolean } | "expired"> => {
    const added: Candidate[] = []
    const removals: RemovalOp[] = []
    const addSeqs = new Map<string, number[]>()
    const seenAdded = new Set(alreadyAdded)
    const seenRemoved = new Set<string>()
    let seq = 0
    let state = from
    let pageToken: string | undefined
    const recordAddSeq = (id: string, at: number): void => {
      const existing = addSeqs.get(id)
      if (existing) existing.push(at)
      else addSeqs.set(id, [at])
    }
    for (let page = 0; page < HISTORY_PAGES; page++) {
      let data: Data
      try {
        // startHistoryId one below `h`, so record `h` is read whether Gmail starts at the id or after it.
        const params = {
          startHistoryId: step(from.h, -1n),
          historyTypes: [...HISTORY_TYPES],
          ...(inboxOnly ? { labelId: "INBOX" } : {}),
          maxResults: PAGE_SIZE,
          ...(pageToken ? { pageToken } : {}),
        }
        data = await read("gmail.users.history.list", params, HISTORY_FIELDS)
      } catch (error) {
        if (page === 0 && status(error) === 404) return "expired"
        throw error
      }
      for (const entry of list(data["history"])) {
        const id = historyId(entry["id"])
        if (!id || before(id, state.h)) continue
        const items = historyItems(entry, inboxOnly)
        for (let index = id === state.h ? state.n : 0; index < items.length; index++) {
          const item = items[index]!
          if (item.kind === "add") {
            if (!seenAdded.has(item.id) && added.length >= room) return { added, removals, addSeqs, state, more: true }
            state = { p: "h", h: id, n: index + 1, t: state.t }
            const at = seq++
            recordAddSeq(item.id, at)
            if (!seenAdded.has(item.id)) {
              seenAdded.add(item.id)
              added.push({ id: item.id, after: state, seq: at })
            }
          } else {
            if (!seenRemoved.has(item.id) && seenRemoved.size >= MAX_REMOVALS) return { added, removals, addSeqs, state, more: true }
            state = { p: "h", h: id, n: index + 1, t: state.t }
            seenRemoved.add(item.id)
            removals.push({ id: item.id, reason: item.reason, after: state, seq: seq++ })
          }
        }
        state = { p: "h", h: step(id, 1n), n: 0, t: state.t }
      }
      pageToken = typeof data["nextPageToken"] === "string" ? data["nextPageToken"] : undefined
      if (!pageToken) {
        // Caught up: the next change is after the mailbox's current history id.
        const current = historyId(data["historyId"])
        if (current && before(state.h, step(current, 1n))) state = { p: "h", h: step(current, 1n), n: 0, t: state.t }
        return { added, removals, addSeqs, state, more: false }
      }
    }
    return { added, removals, addSeqs, state, more: true }
  }

  const started: State =
    request.cursor === undefined
      ? scope.order === "newest"
        ? { p: "n", h: head, t: request.since ?? 0 }
        : { p: "s", h0: head, t: startTime(request, now) }
      : stateOf(request.cursor, account, mailbox, request.scope)
  let state = started
  const newest: Newest | undefined = started.p === "n" ? started : undefined
  const candidates: Candidate[] = []
  const removalOps: RemovalOp[] = []
  let addSeqs = new Map<string, number[]>()
  let more = false
  let omitted = false
  let fellBack = false
  let gap: EventsGap | undefined
  while (candidates.length < request.limit) {
    throwIfCancelled(ctx.signal)
    if (state.p === "n") {
      // A newest read is one page: the newest matches of the window, older matches left behind.
      const found = await search(state.t, request.limit)
      const selected = found.ids.slice(-request.limit)
      omitted = !found.complete || found.ids.length > selected.length
      for (const id of selected) candidates.push({ id, after: state, seq: -1 })
      break
    }
    if (state.p === "s") {
      const { ids } = await search(state.t)
      // A last-listed message that is gone starts the search over; the consumer drops the repeats.
      const from = state.l === undefined ? 0 : ids.indexOf(state.l) + 1
      const take = ids.slice(from, from + request.limit - candidates.length)
      for (const id of take) {
        state = { ...state, l: id }
        candidates.push({ id, after: state, seq: -1 })
      }
      if (from + take.length < ids.length) {
        more = true
        break
      }
      // Arbitrary searches cannot run in history: keep reading the search on the next call.
      if (!canFollowHistory) break
      state = { p: "h", h: step(state.h0, 1n), n: 0, t: state.t }
      continue
    }
    const followed = await follow(state, request.limit - candidates.length, new Set(candidates.map((candidate) => candidate.id)))
    if (followed === "expired") {
      if (fellBack) throw new GwsError("GWS_API_ERROR", "Gmail refused a history id it had just given")
      fellBack = true
      // The search reads on from the last event listed; the page says the history behind the cursor is gone.
      gap = { reason: "expired", since: new Date(state.t).toISOString() }
      state = { p: "s", h0: head, t: state.t }
      continue
    }
    candidates.push(...followed.added)
    removalOps.push(...followed.removals)
    addSeqs = followed.addSeqs
    state = followed.state
    more = followed.more
    break
  }

  const failed: FailedEvent[] = []
  const fetched = await each(candidates, FETCHES, async (candidate): Promise<GmailMessage | undefined> => {
    const get = (fields: string, format: string) => read("gmail.users.messages.get", { id: candidate.id, format }, fields) as Promise<GmailMessage>
    try {
      return await get(MESSAGE_FIELDS, "full")
    } catch (error) {
      const known = GwsError.from(error)
      if (known?.status === 404) return undefined
      if (known?.code === "OUTPUT_LIMIT") return get(METADATA_FIELDS, "metadata")
      const code = retryable(error)
      if (code === undefined) throw error
      failed.push({ external_id: candidate.id, code })
      return undefined
    }
  })
  const listed: ListedEvent[] = []
  for (const [index, message] of fetched.entries()) {
    const candidate = candidates[index]!
    const facts = message && !isNoise(message.labelIds) ? messageFacts(message) : undefined
    // The search reaches back to the second before `since`; history has no lower bound.
    if (!facts || (candidate.after.p !== "h" && facts.time < candidate.after.t)) continue
    listed.push({ event: toEvent(facts, account, address), after: candidate.after, seq: candidate.seq })
  }
  // A message holding a secret is refused for good; the cursor moves past it.
  const screened = screenEvents(listed.map((item) => item.event))
  const refusedIds = new Set(screened.refused.map((entry) => entry.external_id))
  const delivered = listed.filter((item) => !refusedIds.has(item.event.external_id))
  const asOf = new Date(now).toISOString()
  const failedIds = new Set(failed.map((entry) => entry.external_id))
  const latestAddSeq = (id: string, initialSeq: number, maxSeq?: number): number => {
    let latest = initialSeq
    for (const at of addSeqs.get(id) ?? []) {
      if (maxSeq === undefined || at <= maxSeq) latest = Math.max(latest, at)
    }
    return latest
  }
  const buildResult = (
    carried: readonly ListedEvent[],
    pageState: State,
    pageMore: boolean,
    pageRefused: readonly RefusedEvent[],
    activeRemovals: readonly RemovalOp[],
    maxSeq?: number,
  ): EventsListResult => {
    const events = carried.map((item) => item.event)
    const nextState =
      pageState.p === "h" ? { ...pageState, t: Math.max(pageState.t, ...events.map((event) => Date.parse(event.occurred_at))) } : pageState
    const deliveredSeq = new Map(carried.map((item) => [item.event.external_id, latestAddSeq(item.event.external_id, item.seq, maxSeq)]))
    const removals = coalesceRemovals(activeRemovals, asOf, failedIds, deliveredSeq)
    // A failed message holds the cursor back: the page answers the cursor it was called with, or its own start.
    const cursor =
      failed.length > 0
        ? (request.cursor ?? encodeBoundCursor(binding(account, request.scope), { a: account, o: mailbox, ...started }))
        : encodeBoundCursor(binding(account, request.scope), { a: account, o: mailbox, ...nextState })
    return eventsListResult({ source: GMAIL_SOURCE, account, owner }, oldestFirst(events), cursor, pageMore, {
      plugin: PLUGIN_PACKAGE,
      asOf,
      ...(request.scope === undefined ? {} : { scope: request.scope }),
      refused: pageRefused,
      failed,
      removals,
      ...(gap === undefined ? {} : { gap }),
    })
  }
  if (newest !== undefined) {
    // A newest page keeps the newest events that fit.
    const kept = fitPage([...delivered].reverse().map((item) => item.event), request.limit, PAGE_MAX_BYTES)
    const carried = delivered.slice(delivered.length - kept)
    // A window this page did not carry whole is a window read only in part.
    if ((omitted || kept < delivered.length) && request.since !== undefined) gap = { reason: "window-truncated", since: new Date(newest.t).toISOString() }
    const selected = candidates.at(-1)?.id
    const last = carried.at(-1)
    // Unfiltered and inbox-only reads follow history; arbitrary searches read again after the newest match.
    const nextState: State = canFollowHistory
      ? { p: "h", h: step(newest.h, 1n), n: 0, t: newest.t }
      : {
          p: "s",
          h0: newest.h,
          t: last === undefined ? newest.t : Math.max(newest.t, Date.parse(last.event.occurred_at)),
          ...(selected === undefined ? {} : { l: selected }),
        }
    return buildResult(carried, nextState, more, screened.refused, [])
  }
  // Every other page keeps the oldest outcomes that fit, trimming events and removals against the same byte cap.
  let kept = fitPage(
    delivered.map((item) => item.event),
    request.limit,
    PAGE_MAX_BYTES,
  )
  let removalLimit = removalOps.length
  const listedIndex = new Map(listed.map((item, index) => [item.event.external_id, index]))
  const pageAt = (eventCount: number, removalCount: number): EventsListResult => {
    const eventCut = eventCount < delivered.length ? delivered[eventCount - 1]! : undefined
    const removalCut = removalCount < removalOps.length ? removalOps[removalCount - 1]! : undefined
    const cutoff =
      eventCut === undefined
        ? removalCut
        : removalCut === undefined
          ? eventCut
          : eventCut.seq < 0 || eventCut.seq <= removalCut.seq
            ? eventCut
            : removalCut
    if (cutoff === undefined) return buildResult(delivered, state, more, screened.refused, removalOps)
    if (cutoff.seq < 0) {
      // A refused message after the last one this page carries is not refused yet: the next page reaches it again.
      const lastKept = listed.indexOf(eventCut!)
      const refused = screened.refused.filter((entry) => (listedIndex.get(entry.external_id) ?? -1) <= lastKept)
      return buildResult(delivered.slice(0, eventCount), cutoff.after, true, refused, [])
    }
    const carried = delivered.filter((item) => item.seq <= cutoff.seq)
    const active = removalOps.filter((op) => op.seq <= cutoff.seq)
    const refused = screened.refused.filter((entry) => {
      const index = listedIndex.get(entry.external_id)
      return index !== undefined && listed[index]!.seq <= cutoff.seq
    })
    return buildResult(carried, cutoff.after, true, refused, active, cutoff.seq)
  }
  let result = pageAt(kept, removalLimit)
  while (kept > 1 && Buffer.byteLength(JSON.stringify(result)) > PAGE_MAX_BYTES) {
    kept -= 1
    result = pageAt(kept, removalLimit)
  }
  while (removalLimit > 1 && Buffer.byteLength(JSON.stringify(result)) > PAGE_MAX_BYTES) {
    removalLimit -= 1
    result = pageAt(kept, removalLimit)
  }
  return result
}
