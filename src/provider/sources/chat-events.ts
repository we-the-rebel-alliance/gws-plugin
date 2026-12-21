import { createHash } from "node:crypto"
import { decodeBoundCursor, encodeBoundCursor } from "@we-the-rebel-alliance/plugin-contract/cursor"
import {
  EVENT_LIMITS,
  type EventsListRequest,
  type EventsListResult,
  type SourceEvent,
  eventsListResult,
  fitPage,
  makeEvent,
  oldestFirst,
  screenEvents,
  startTime,
} from "@we-the-rebel-alliance/plugin-contract/events"
import type { CallContext } from "../accounts.js"
import type { Runtime } from "../index.js"
import { GwsError } from "../errors.js"
import { clip, recordOf, recordsOf } from "../domain/text.js"
import { CHAT_SCOPE_KEYS, CHAT_SOURCE, CURSOR_PLUGIN, PAGE_MAX_BYTES, PLUGIN_PACKAGE } from "./page.js"
import { readData, sourceOwner } from "./read.js"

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
 * - The cursor is the contract's version 2, bound to (gws, chat, account), and names the conversation page it reached
 *   and the time of the last message it delivered; a cursor from another account is refused with CURSOR_INVALID.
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

/** A Chat message id, as a conversation's messages answer it. */
function messageTime(message: Record<string, unknown>): number | undefined {
  for (const key of ["createTime", "sendTime", "time"]) {
    const value = message[key]
    if (typeof value !== "string" || value === "") continue
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

/** One Chat message as the contract's event. */
export function chatEvent(message: Record<string, unknown>, conversation: string, account: string): SourceEvent | undefined {
  const id = typeof message["id"] === "string" && message["id"] !== "" ? message["id"] : typeof message["name"] === "string" ? message["name"] : ""
  const at = messageTime(message)
  if (id === "" || at === undefined) return undefined
  const sender = recordOf(message["sender"])
  const email = typeof sender["email"] === "string" ? sender["email"] : typeof message["senderEmail"] === "string" ? (message["senderEmail"] as string) : undefined
  const name = typeof sender["displayName"] === "string" ? sender["displayName"] : undefined
  const actors =
    email === undefined || !email.includes("@")
      ? []
      : [{ role: "from", id: `mailto:${email.toLowerCase()}`, ...(name === undefined ? {} : { name }) }]
  const text = typeof message["text"] === "string" ? message["text"] : typeof message["formattedText"] === "string" ? (message["formattedText"] as string) : ""
  return makeEvent({
    source: CHAT_SOURCE,
    account,
    external_id: id,
    kind: "message",
    occurred_at: at,
    thread: `chat-space:${conversation.length > EVENT_LIMITS.thread ? conversation.slice(0, EVENT_LIMITS.thread) : conversation}`,
    actors,
    title: typeof message["title"] === "string" ? message["title"] : "",
    text: clip(text, TEXT_MAX) ?? "",
    url: null,
    labels: typeof message["thread"] === "object" && message["thread"] !== null && (message["thread"] as Record<string, unknown>)["name"] !== undefined ? ["thread"] : [],
  })
}

/** The state a cursor holds: when it last read, and the conversation page it reached. */
interface ChatState extends Record<string, unknown> {
  /** When the last listing ran, in epoch milliseconds. */
  readonly a: number
  /** gwscli's next conversation page token, absent once every conversation is read. */
  readonly t?: string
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
export function chatStateOf(cursor: string, account: string): ChatState {
  const decoded = decodeBoundCursor(binding(account), cursor)
  if (!decoded.ok) throw cursorRefusal(account)
  const state = decoded.state
  const a = state["a"]
  const t = state["t"]
  if (typeof a !== "number" || !Number.isSafeInteger(a) || a < 0) throw cursorRefusal(account)
  if (t !== undefined && typeof t !== "string") throw cursorRefusal(account)
  return { a, ...(typeof t === "string" ? { t } : {}) }
}

/** The digest of a conversation id, so a page token never carries a provider id on its own. */
export function conversationDigest(conversation: string): string {
  return createHash("sha256").update(conversation).digest("hex").slice(0, 16)
}

/**
 * Lists the Chat messages of `account` after the request's cursor, or since its `since`. `runtime.read` runs each read
 * under the plugin's read policy; `ctx` cancels them.
 */
export async function chatEvents(
  runtime: Pick<Runtime, "read">,
  account: string,
  request: EventsListRequest,
  ctx: CallContext,
  now = Date.now(),
): Promise<EventsListResult> {
  const read = (operation: string, input: Record<string, unknown>): Promise<Record<string, unknown>> =>
    readData({ runtime, account, operation, input, ctx })
  const owner = sourceOwner(account)
  const started = request.cursor === undefined ? undefined : chatStateOf(request.cursor, account)
  const asOf = new Date(now).toISOString()
  const since = startTime(request, now)

  const conversations = await read("chat.search_conversations", {
    pageSize: CONVERSATION_PAGE,
    ...(started?.t === undefined ? {} : { pageToken: started.t }),
  })
  const spaces = recordsOf(conversations["spaces"] ?? conversations["conversations"])
  const nextConversations = typeof conversations["nextPageToken"] === "string" && conversations["nextPageToken"] !== "" ? conversations["nextPageToken"] : undefined

  const collected: SourceEvent[] = []
  for (const space of spaces) {
    const id = typeof space["name"] === "string" && space["name"] !== "" ? space["name"] : typeof space["id"] === "string" ? space["id"] : ""
    if (id === "") continue
    const answer = await read("chat.list_messages", {
      conversationId: id,
      pageSize: MESSAGE_PAGE,
      startTime: iso(since),
    })
    for (const message of recordsOf(answer["messages"])) {
      const event = chatEvent(message, id, account)
      if (event !== undefined) collected.push(event)
    }
  }

  const screened = screenEvents(oldestFirst(collected))
  const fit = fitPage(screened.events, request.limit, PAGE_MAX_BYTES)
  const page = screened.events.slice(0, fit)
  const trimmed = page.length < screened.events.length
  const more = trimmed || nextConversations !== undefined
  const last = page.at(-1)
  const state: ChatState = {
    a: last === undefined ? since : Date.parse(last.occurred_at),
    ...(nextConversations === undefined ? {} : { t: nextConversations }),
  }
  return eventsListResult({ source: CHAT_SOURCE, account, owner }, page, encodeBoundCursor(binding(account), state), more, {
    plugin: PLUGIN_PACKAGE,
    asOf,
    ...(screened.refused.length === 0 ? {} : { refused: screened.refused }),
  })
}

function iso(instant: number): string {
  return new Date(instant).toISOString()
}
