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
import type { Runtime } from "../index.js"
import { GwsError } from "../errors.js"
import { clip, recordOf, recordsOf, sharedEmail } from "../domain/text.js"
import { type EventItem, secretRefusal, sortedItems } from "./event-item.js"
import { CHAT_SCOPE_KEYS, CHAT_SOURCE, CURSOR_BUDGET, CURSOR_PLUGIN, PAGE_MAX_BYTES, PLUGIN_PACKAGE, pageStep } from "./page.js"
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
 * - The cursor is the contract's version 2, bound to (gws, chat, account). It names the conversation page it reached,
 *   the conversation inside that page, that conversation's own message page token and the offset answered inside it,
 *   so a trimmed page continues where it stopped and a conversation's token is never replayed against another; a
 *   cursor from another account is refused with CURSOR_INVALID.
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
  // The message's text is cut for the event schema, and a cut value ends with `…`: the raw text is screened first, so no
  // truncated secret reaches an event.
  const refused = secretRefusal(id, title, text)
  if (refused !== undefined) return refused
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
    }),
  }
}

/** The state a cursor holds: when it last read, and where its conversation walk stopped. */
interface ChatState extends Record<string, unknown> {
  /** When the last listing ran, in epoch milliseconds. */
  readonly a: number
  /** gwscli's next conversation page token, absent once every conversation is read. */
  readonly t?: string
  /** The conversation inside the fetched conversation page the walk reached. */
  readonly i?: number
  /** That conversation's own message page token, absent once its walk is drained. */
  readonly m?: string
  /** How many events of that message page the cursor answered. */
  readonly o?: number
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
  const i = state["i"]
  const m = state["m"]
  const o = state["o"]
  if (typeof a !== "number" || !Number.isSafeInteger(a) || a < 0) throw cursorRefusal(account)
  if (t !== undefined && typeof t !== "string") throw cursorRefusal(account)
  if (i !== undefined && (typeof i !== "number" || !Number.isSafeInteger(i) || i < 0)) throw cursorRefusal(account)
  if (m !== undefined && typeof m !== "string") throw cursorRefusal(account)
  if (o !== undefined && (typeof o !== "number" || !Number.isSafeInteger(o) || o < 0)) throw cursorRefusal(account)
  return {
    a,
    ...(typeof t === "string" ? { t } : {}),
    ...(typeof i === "number" ? { i } : {}),
    ...(typeof m === "string" ? { m } : {}),
    ...(typeof o === "number" ? { o } : {}),
  }
}

/** The digest of a conversation id, so a page token never carries a provider id on its own. */
export function conversationDigest(conversation: string): string {
  return createHash("sha256").update(conversation).digest("hex").slice(0, 16)
}

function iso(instant: number): string {
  return new Date(instant).toISOString()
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

  const conversationIndex = Math.min(started?.i ?? 0, spaces.length)
  const space = spaces[conversationIndex]
  const conversation = space === undefined ? "" : typeof space["name"] === "string" && space["name"] !== "" ? space["name"] : typeof space["id"] === "string" ? space["id"] : ""

  const collected: EventItem[] = []
  let messageToken: string | undefined
  if (conversation !== "") {
    const answer = await read("chat.list_messages", {
      conversationId: conversation,
      pageSize: MESSAGE_PAGE,
      startTime: iso(since),
      ...(started?.m === undefined ? {} : { pageToken: started.m }),
    })
    for (const message of recordsOf(answer["messages"])) {
      const event = chatEvent(message, conversation, account)
      if (event !== undefined) collected.push(event)
    }
    const token = answer["nextPageToken"]
    messageToken = typeof token === "string" && token !== "" ? token : undefined
  }

  // The raw text of every message was screened before it was cut, so the events need no second screen.
  const { events, refused } = sortedItems(collected)
  const build = (page: SourceEvent[]) =>
    eventsListResult({ source: CHAT_SOURCE, account, owner }, page, CURSOR_BUDGET, false, {
      plugin: PLUGIN_PACKAGE,
      asOf,
      ...(refused.length === 0 ? {} : { refused }),
    })
  const step = pageStep({ events: oldestFirst(events), offset: started?.o ?? 0, limit: request.limit, ...(started?.m === undefined ? {} : { token: started?.m }), ...(messageToken === undefined ? {} : { next: messageToken }), build, maxBytes: PAGE_MAX_BYTES })

  const last = step.page.at(-1)
  // A trimmed page keeps its conversation and its offset; a drained page moves the walk on, and a drained last
  // conversation moves it to the next conversation page.
  const drained = step.offset === 0 && step.token === undefined
  const nextIndex = conversationIndex + 1
  const state: ChatState = drained
    ? nextIndex < spaces.length
      ? {
          a: last === undefined ? (started?.a ?? since) : Date.parse(last.occurred_at),
          // The same conversation page is read again, so its own token is kept while the walk moves inside it.
          ...(started?.t === undefined ? {} : { t: started.t }),
          i: nextIndex,
        }
      : {
          a: last === undefined ? (started?.a ?? since) : Date.parse(last.occurred_at),
          ...(nextConversations === undefined ? {} : { t: nextConversations }),
        }
    : {
        a: last === undefined ? (started?.a ?? since) : Date.parse(last.occurred_at),
        ...(started?.t === undefined ? {} : { t: started.t }),
        i: conversationIndex,
        ...(step.token === undefined ? {} : { m: step.token }),
        ...(step.offset === 0 ? {} : { o: step.offset }),
      }
  const more = step.more || (drained && nextIndex < spaces.length) || nextConversations !== undefined
  return eventsListResult({ source: CHAT_SOURCE, account, owner }, step.page, encodeBoundCursor(binding(account), state), more, {
    plugin: PLUGIN_PACKAGE,
    asOf,
    ...(refused.length === 0 ? {} : { refused }),
  })
}
