import { createHash } from "node:crypto"
import { decodeBoundCursor, encodeBoundCursor } from "@we-the-rebel-alliance/plugin-contract/cursor"
import {
  EVENT_LIMITS,
  type EventsListRequest,
  type EventsListResult,
  type SourceEvent,
  eventsListResult,
  makeEvent,
  oldestFirst,
  startTime,
} from "@we-the-rebel-alliance/plugin-contract/events"
import type { CallContext } from "../accounts.js"
import { EVENT_SOURCE_READ_SCOPES } from "../domain/scopes.js"
import { GwsError } from "../errors.js"
import { clip, recordOf, recordsOf, sharedEmail } from "../domain/text.js"
import { type EventItem, secretRefusal, sortedItems } from "./event-item.js"
import { CHAT_SCOPE_KEYS, CHAT_SOURCE, CURSOR_BUDGET, CURSOR_PLUGIN, PAGE_MAX_BYTES, PLUGIN_PACKAGE, pageStep } from "./page.js"
import { type SourceRuntime, assertCursorOwner, isOwnerHash, ownerHash, readData, resolveOwner } from "./read.js"

/**
 * events_list for Chat, the source `gws.chat`: the messages of the account's Google Chat conversations, as the
 * contract's events. Every read goes through `runtime.read`, so each one passes the plugin's policy and audit like any
 * other read.
 *
 * - A listing reads the account's conversations, then the newest messages of each, one page at a time. A message is
 *   `kind: "message"`, its external id the Chat message id, and its thread the conversation it belongs to, so a
 *   consumer follows one conversation without the message ids it has not read.
 * - `since` bounds the listing on the messages' own send time; a message older than it is left out here, because Chat
 *   answers a window rather than a search.
 * - The cursor is the contract's version 2, bound to (gws, chat, account). It names the membership digest of every
 *   covered conversation page from page one through the current page, the verified conversation inside the current
 *   page, that conversation's own message page token and the offset answered inside it, so a trimmed page continues
 *   where it stopped, a conversation's token is never replayed against another, and a reordered list on the same page
 *   still resumes the right conversation by its id digest. Every covered page is re-verified on resume; a changed page,
 *   a repeated or cycling page token, a no-progress page or a covered prefix too large to bound refuses explicitly
 *   rather than skipping a conversation. A cursor from another account is refused with CURSOR_INVALID.
 * - A message holding a secret is refused for good (`refused[]`, reason `secret`). A conversation the account cannot
 *   read fails the whole call: Chat answers one conversation per read, and a partial feed would hide a real gap.
 */

/** The source's declared scope keys: Chat reads the whole account. */
export const CHAT_SCOPE_KEY_LIST: readonly string[] = CHAT_SCOPE_KEYS

/** Conversations asked of one gwscli `chat.search_conversations` call. */
const CONVERSATION_PAGE = 50
/** Messages asked of one gwscli `chat.list_messages` call. */
const MESSAGE_PAGE = 50
/** The most bytes of one message's text an event carries. */
const TEXT_MAX = 2_000
/** Length of one frontier digest in the cursor, so a full page's frontier stays inside the cursor's byte budget. */
const FRONTIER_DIGEST_CHARS = 8
/** The most conversations one bounded cursor may hold on one page. */
const MAX_PAGE_CONVERSATIONS = CONVERSATION_PAGE
/** The longest frontier a bounded cursor may carry after the current conversation. */
const MAX_FRONTIER_CHARS = (MAX_PAGE_CONVERSATIONS - 1) * FRONTIER_DIGEST_CHARS
/** Length of one covered-page digest in the cursor. */
const PAGE_DIGEST_CHARS = 16
/** The most conversation pages whose covered prefix one bounded cursor may verify. */
const MAX_COVERED_PAGES = 16
/** The longest covered-page prefix a bounded cursor may carry. */
const MAX_PREFIX_CHARS = MAX_COVERED_PAGES * PAGE_DIGEST_CHARS
/** Maximum epoch millisecond supported by JavaScript Date. */
const MAX_DATE_MS = 8_640_000_000_000_000
/** Overlap subtracted from the walk start time on drain to absorb clock skew and indexing lag. */
const DRAIN_OVERLAP_MS = 60_000

/** True when `value` is a safe integer epoch millisecond representable by `Date`. */
function isTimestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= MAX_DATE_MS
}

/** Clamp an initial epoch-millisecond timestamp into the range valid for cursor encoding. */
function clampTimestamp(value: number): number {
  return Math.min(MAX_DATE_MS, Math.max(0, Math.floor(value)))
}

/** A Chat message's send time in epoch milliseconds. */
function messageTime(message: Record<string, unknown>): number | undefined {
  for (const key of ["createTime", "sendTime", "time"]) {
    const value = message[key]
    if (typeof value !== "string" || value === "") continue
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

/** One Chat message as the contract's event, or the refusal its raw text earns. */
export function chatEvent(message: Record<string, unknown>, conversation: string, account: string): EventItem {
  const id = typeof message["id"] === "string" && message["id"] !== "" ? message["id"] : typeof message["name"] === "string" ? message["name"] : ""
  const at = messageTime(message)
  if (id === "" || at === undefined) return undefined
  const sender = recordOf(message["sender"])
  const email = sharedEmail(sender["email"]) ?? sharedEmail(message["senderEmail"])
  const name = typeof sender["displayName"] === "string" ? sender["displayName"] : undefined
  const actors =
    email === undefined ? [] : [{ role: "from", id: `mailto:${email}`, ...(name === undefined ? {} : { name }) }]
  const text = typeof message["text"] === "string" ? message["text"] : typeof message["formattedText"] === "string" ? (message["formattedText"] as string) : ""
  const title = typeof message["title"] === "string" ? message["title"] : ""
  // The message's text and sender fields are screened before any is cut, so no truncated secret reaches an event.
  const refused = secretRefusal(id, title, text, sender["displayName"], sender["email"], message["senderEmail"])
  if (refused !== undefined) return refused
  const messageThread = recordOf(message["thread"])
  const threadName = typeof messageThread["name"] === "string" && messageThread["name"] !== "" ? messageThread["name"] : typeof message["threadId"] === "string" && message["threadId"] !== "" ? message["threadId"] : conversation
  return {
    event: makeEvent({
      source: CHAT_SOURCE,
      account,
      external_id: id,
      kind: "message",
      occurred_at: at,
      thread: `chat-space:${conversation.length > EVENT_LIMITS.thread ? conversation.slice(0, EVENT_LIMITS.thread) : conversation}`,
      actors,
      title,
      text: clip(text, TEXT_MAX) ?? "",
      url: null,
      labels: typeof message["thread"] === "object" && message["thread"] !== null && (message["thread"] as Record<string, unknown>)["name"] !== undefined ? ["thread"] : [],
      ids: { space: conversation, thread: threadName },
    }),
  }
}

/** The state a cursor holds: when it last read, and where its conversation walk stopped. */
interface ChatState extends Record<string, unknown> {
  /** The lower bound this walk or the next poll queries from, in epoch milliseconds. */
  readonly a: number
  /** When the active walk began, in epoch milliseconds; absent when drained. */
  readonly w?: number
  /** True once the current walk has drained and `a` has advanced past the initial window. */
  readonly e?: true
  /** The membership digests of every covered conversation page through the current page; absent for a fresh cycle. */
  readonly p?: string
  /** The digest of the conversation this cursor resumes or continues at, verified against the fetched page. */
  readonly d?: string
  /** Every conversation after `d` on the current conversation page, as concatenated frontier digests. */
  readonly f?: string
  /** That conversation's own message page token, absent once its walk is drained. */
  readonly m?: string
  /** How many events of that message page the cursor answered. */
  readonly o?: number
  /** Digest of the account owner (`mailto:<email>`) that issued this cursor. */
  readonly h?: string
}

function binding(account: string): { plugin: string; source: string; account: string } {
  return { plugin: CURSOR_PLUGIN, source: CHAT_SOURCE, account }
}

function cursorRefusal(account: string): GwsError {
  return new GwsError("CURSOR_INVALID", `the cursor was not issued by events_list for account '${account}' and this source`, {
    next: "Call events_list without a cursor to read the conversations again, or pass the cursor this account last answered.",
  })
}

/** The state a cursor holds, when this account's Chat read issued it. */
function chatStateOf(cursor: string, account: string): ChatState {
  const decoded = decodeBoundCursor(binding(account), cursor)
  if (!decoded.ok) throw cursorRefusal(account)
  const state = decoded.state
  const allowedKeys = new Set(["a", "w", "e", "p", "d", "f", "m", "o", "h"])
  if (Object.keys(state).some((key) => !allowedKeys.has(key))) throw cursorRefusal(account)
  const a = state["a"]
  const w = state["w"]
  const e = state["e"]
  const p = state["p"]
  const d = state["d"]
  const f = state["f"]
  const m = state["m"]
  const o = state["o"]
  const h = state["h"]
  if (!isTimestamp(a)) throw cursorRefusal(account)
  if (w !== undefined && !isTimestamp(w)) throw cursorRefusal(account)
  if (e !== undefined && e !== true) throw cursorRefusal(account)
  if (p !== undefined && (typeof p !== "string" || p.length < PAGE_DIGEST_CHARS || p.length > MAX_PREFIX_CHARS || p.length % PAGE_DIGEST_CHARS !== 0 || !/^[0-9a-f]+$/u.test(p))) {
    throw cursorRefusal(account)
  }
  if (d !== undefined && (typeof d !== "string" || !/^[0-9a-f]{16}$/u.test(d))) throw cursorRefusal(account)
  if (f !== undefined && (typeof f !== "string" || f.length > MAX_FRONTIER_CHARS || !/^[0-9a-f]*$/u.test(f) || f.length % FRONTIER_DIGEST_CHARS !== 0)) throw cursorRefusal(account)
  if (m !== undefined && (typeof m !== "string" || m.length === 0)) throw cursorRefusal(account)
  if (o !== undefined && (typeof o !== "number" || !Number.isSafeInteger(o) || o < 0)) throw cursorRefusal(account)
  if (h !== undefined && !isOwnerHash(h)) throw cursorRefusal(account)
  if (e === true && (p !== undefined || d !== undefined || f !== undefined || m !== undefined || o !== undefined || w !== undefined)) throw cursorRefusal(account)
  // A positional cursor without the covered-page prefix cannot prove which conversation a message token belongs to or
  // that the seen pages are unchanged: fail closed instead of skipping or replaying a conversation.
  if (p === undefined) {
    if (d !== undefined || f !== undefined || m !== undefined || o !== undefined) throw cursorRefusal(account)
    return {
      a,
      ...(typeof w === "number" ? { w } : {}),
      ...(e === true ? { e: true } : {}),
      ...(typeof h === "string" ? { h } : {}),
    }
  }
  const hashes = decodePrefix(p)
  if (new Set(hashes).size !== hashes.length) throw cursorRefusal(account)
  if (d === undefined && (f !== undefined || m !== undefined || o !== undefined)) throw cursorRefusal(account)
  return {
    a,
    ...(typeof w === "number" ? { w } : {}),
    p,
    ...(typeof d === "string" ? { d } : {}),
    ...(typeof f === "string" ? { f } : {}),
    ...(typeof m === "string" ? { m } : {}),
    ...(typeof o === "number" ? { o } : {}),
    ...(typeof h === "string" ? { h } : {}),
  }
}

/** A conversation's stable id from a Chat space record. */
function conversationIdOf(space: Record<string, unknown>): string {
  const name = space["name"]
  if (typeof name === "string" && name !== "") return name
  const id = space["id"]
  return typeof id === "string" ? id : ""
}

/** The digest of a conversation id, so a page token never carries a provider id on its own. */
export function conversationDigest(conversation: string): string {
  return createHash("sha256").update(conversation).digest("hex").slice(0, 16)
}

/** A shorter digest for the frontier list, so a full page of remaining conversations fits in one cursor. */
function frontierDigest(conversation: string): string {
  return createHash("sha256").update(conversation).digest("hex").slice(0, FRONTIER_DIGEST_CHARS)
}

function encodeFrontier(conversations: readonly string[]): string {
  return conversations.map(frontierDigest).join("")
}

function decodeFrontier(encoded: string): string[] {
  const digests: string[] = []
  for (let index = 0; index < encoded.length; index += FRONTIER_DIGEST_CHARS) digests.push(encoded.slice(index, index + FRONTIER_DIGEST_CHARS))
  return digests
}

function frontierRefusal(account: string): GwsError {
  return new GwsError("CURSOR_INVALID", `the cursor's Chat conversation frontier no longer matches the page read for account '${account}'`, {
    next: "Call events_list without a cursor to read the conversations again, or pass a cursor from this account that has not lost a conversation.",
  })
}

function pageChangedRefusal(account: string): GwsError {
  return new GwsError("CURSOR_INVALID", `the Chat conversation page changed for account '${account}', so completeness cannot be proved`, {
    next: "Call events_list without a cursor to read the conversations again; do not reuse this cursor.",
  })
}

function pageBoundRefusal(account: string): GwsError {
  return new GwsError("UNAVAILABLE", `the Chat conversation page for account '${account}' cannot be bounded in one cursor without skipping a conversation`, {
    next: "Retry once; if it keeps failing, call events_list without a cursor to read the conversations again.",
  })
}

function pageTokenRefusal(account: string): GwsError {
  return new GwsError("CURSOR_INVALID", `the Chat conversation page token repeated or made no progress for account '${account}'`, {
    next: "Call events_list without a cursor to read the conversations again; do not reuse this cursor.",
  })
}

/** A stable membership digest of one conversation page, independent of the provider's order inside that page. */
function chatPageDigest(ids: readonly string[]): string {
  return createHash("sha256").update([...new Set(ids)].sort().join("\0")).digest("hex").slice(0, PAGE_DIGEST_CHARS)
}

function encodePrefix(hashes: readonly string[]): string {
  return hashes.join("")
}

function decodePrefix(encoded: string): string[] {
  const hashes: string[] = []
  for (let index = 0; index < encoded.length; index += PAGE_DIGEST_CHARS) hashes.push(encoded.slice(index, index + PAGE_DIGEST_CHARS))
  return hashes
}

function encodeChatCursor(account: string, state: ChatState): string {
  try {
    return encodeBoundCursor(binding(account), state)
  } catch {
    throw pageBoundRefusal(account)
  }
}

interface ConversationPage {
  readonly ids: readonly string[]
  readonly next?: string
}

async function conversationPage(
  read: (operation: string, input: Record<string, unknown>) => Promise<Record<string, unknown>>,
  token: string | undefined,
  account: string,
): Promise<ConversationPage> {
  const answer = await read("chat.search_conversations", {
    pageSize: CONVERSATION_PAGE,
    ...(token === undefined ? {} : { pageToken: token }),
  })
  const spaces = recordsOf(answer["spaces"] ?? answer["conversations"])
  const ids = [...new Set(spaces.map(conversationIdOf).filter((id) => id !== ""))]
  if (ids.length > MAX_PAGE_CONVERSATIONS) throw pageBoundRefusal(account)
  const next = typeof answer["nextPageToken"] === "string" && answer["nextPageToken"] !== "" ? answer["nextPageToken"] : undefined
  return { ids, ...(next === undefined ? {} : { next }) }
}

function iso(instant: number): string {
  return new Date(instant).toISOString()
}

/**
 * Lists the Chat messages of `account` after the request's cursor, or since its `since`. `runtime.read` runs each read
 * under the plugin's read policy; `ctx` cancels them.
 */
export async function chatEvents(
  runtime: SourceRuntime,
  account: string,
  request: EventsListRequest,
  ctx: CallContext,
  now = Date.now(),
): Promise<EventsListResult> {
  const sourceCtx: CallContext = { ...ctx, brokerScopes: EVENT_SOURCE_READ_SCOPES.chat }
  const read = (operation: string, input: Record<string, unknown>): Promise<Record<string, unknown>> =>
    readData({ runtime, account, operation, input, ctx: sourceCtx })
  const owner = await resolveOwner(runtime, account, sourceCtx)
  const decoded = request.cursor === undefined ? undefined : chatStateOf(request.cursor, account)
  if (decoded !== undefined) assertCursorOwner(decoded.h, owner, account)
  const h = ownerHash(owner.id)
  // A drained cursor opens a fresh poll starting from its advanced `a`; a mid-walk cursor keeps its pinned window.
  const started = decoded?.e === true ? undefined : decoded
  const asOf = new Date(now).toISOString()
  const since = decoded?.e === true ? decoded.a : (started?.a ?? clampTimestamp(startTime(request, now)))
  const walkStartedAt = started?.w ?? clampTimestamp(now)

  const loadPage = (token: string | undefined): Promise<ConversationPage> => conversationPage(read, token, account)
  const startedPrefix = started?.p === undefined ? undefined : decodePrefix(started.p)
  let covered: string[] = []
  const visitedTokens = new Set<string>()
  let currentPageRef: string | undefined
  let page: ConversationPage
  let pageHash: string
  let current: string | undefined
  let frontier: string[] = []
  let resume: string | undefined
  let resumeOffset = 0

  if (started !== undefined && startedPrefix !== undefined) {
    // Re-read every covered page from page one through the current page. A change to any covered page, including a
    // swap across page boundaries, refuses before an unread conversation can be skipped. Same-page order may change.
    let observed = await loadPage(undefined)
    if (chatPageDigest(observed.ids) !== startedPrefix[0]) throw pageChangedRefusal(account)
    currentPageRef = undefined
    for (let index = 0; index < startedPrefix.length - 1; index += 1) {
      const nextToken = observed.next
      if (nextToken === undefined || visitedTokens.has(nextToken) || nextToken === currentPageRef) throw pageTokenRefusal(account)
      visitedTokens.add(nextToken)
      currentPageRef = nextToken
      observed = await loadPage(nextToken)
      if (chatPageDigest(observed.ids) !== startedPrefix[index + 1]) throw pageChangedRefusal(account)
    }
    covered = [...startedPrefix]
    if (started.d !== undefined) {
      page = observed
      pageHash = covered[covered.length - 1]!
      const matches = observed.ids.filter((id) => conversationDigest(id) === started.d)
      if (matches.length !== 1) throw frontierRefusal(account)
      current = matches[0]!
      for (const digest of decodeFrontier(started.f ?? "")) {
        const candidates = observed.ids.filter((id) => frontierDigest(id) === digest)
        if (candidates.length !== 1) throw frontierRefusal(account)
        const next = candidates[0]!
        if (next === current || frontier.includes(next)) throw frontierRefusal(account)
        frontier.push(next)
      }
      resume = started.m
      resumeOffset = started.o ?? 0
    } else {
      const nextToken = observed.next
      if (nextToken === undefined || visitedTokens.has(nextToken) || nextToken === currentPageRef) throw pageTokenRefusal(account)
      if (covered.length >= MAX_COVERED_PAGES) throw pageBoundRefusal(account)
      visitedTokens.add(nextToken)
      currentPageRef = nextToken
      page = await loadPage(nextToken)
      pageHash = chatPageDigest(page.ids)
      if (covered.includes(pageHash)) throw pageTokenRefusal(account)
      covered = [...covered, pageHash]
    }
  } else {
    currentPageRef = undefined
    page = await loadPage(undefined)
    pageHash = chatPageDigest(page.ids)
    covered = [pageHash]
  }
  if (page.next !== undefined && (page.next === currentPageRef || visitedTokens.has(page.next))) throw pageTokenRefusal(account)
  if (current === undefined) {
    current = page.ids[0] ?? ""
    frontier = page.ids.slice(1)
    resume = undefined
    resumeOffset = 0
  }
  const conversation = current

  const collected: EventItem[] = []
  let messageToken: string | undefined
  if (conversation !== "") {
    const answer = await read("chat.list_messages", {
      conversationId: conversation,
      pageSize: MESSAGE_PAGE,
      startTime: iso(since),
      ...(resume === undefined ? {} : { pageToken: resume }),
    })
    for (const message of recordsOf(answer["messages"])) {
      const event = chatEvent(message, conversation, account)
      if (event !== undefined) collected.push(event)
    }
    const token = answer["nextPageToken"]
    messageToken = typeof token === "string" && token !== "" ? token : undefined
  }

  // Apply the exact lower bound client-side as well, while always forwarding secret refusals.
  const bounded = collected.filter((item) => item !== undefined && (item.refused !== undefined || (item.event !== undefined && Date.parse(item.event.occurred_at) >= since)))
  // The raw text of every message was screened before it was cut, so the events need no second screen.
  const { events, refused } = sortedItems(bounded)
  const build = (page: SourceEvent[]) =>
    eventsListResult({ source: CHAT_SOURCE, account, owner }, page, CURSOR_BUDGET, false, {
      plugin: PLUGIN_PACKAGE,
      asOf,
      ...(refused.length === 0 ? {} : { refused }),
    })
  const step = pageStep({ events: oldestFirst(events), offset: resumeOffset, limit: request.limit, ...(resume === undefined ? {} : { token: resume }), ...(messageToken === undefined ? {} : { next: messageToken }), build, maxBytes: PAGE_MAX_BYTES })

  // A trimmed or still-paged conversation keeps its id, token, offset and remaining frontier; a drained page moves
  // to the first preserved frontier conversation, which need not sit at the same index after a provider reorder.
  const drained = step.offset === 0 && step.token === undefined
  const currentDigest = conversation === "" ? undefined : conversationDigest(conversation)
  const shared = {
    a: since,
    w: walkStartedAt,
    p: encodePrefix(covered),
    h,
  }
  let state: ChatState
  let more: boolean
  if (!drained) {
    state = {
      ...shared,
      ...(currentDigest === undefined ? {} : { d: currentDigest }),
      ...(frontier.length === 0 ? {} : { f: encodeFrontier(frontier) }),
      ...(step.token === undefined ? {} : { m: step.token }),
      ...(step.offset === 0 ? {} : { o: step.offset }),
    }
    more = step.more
  } else if (frontier.length > 0) {
    const [next, ...rest] = frontier
    state = {
      ...shared,
      d: conversationDigest(next!),
      ...(rest.length === 0 ? {} : { f: encodeFrontier(rest) }),
    }
    more = true
  } else if (page.next !== undefined) {
    // Keep this page's snapshot so the next call verifies its membership before trusting the next page token.
    state = shared
    more = true
  } else {
    state = { a: Math.max(since, clampTimestamp(walkStartedAt - DRAIN_OVERLAP_MS)), e: true, h }
    more = false
  }
  return eventsListResult({ source: CHAT_SOURCE, account, owner }, step.page, encodeChatCursor(account, state), more, {
    plugin: PLUGIN_PACKAGE,
    asOf,
    ...(refused.length === 0 ? {} : { refused }),
  })
}
