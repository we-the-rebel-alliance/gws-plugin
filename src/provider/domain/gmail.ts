import { clip, recordOf, recordsOf, secretKindsOf, stringsOf } from "./text.js"

/**
 * Gmail thread and message facts as events_list and the attention snapshot read them, as pure logic.
 * gwscli answers are read tolerantly: a field is used when it is present, and a thread without a readable time is not
 * an event.
 */

/** Headers whose repeated RFC 5322 lines are combined instead of dropping later lines. */
const MULTI_HEADERS = new Set(["to", "cc"])

/** The headers of a message, from either an array of `{ name, value }` or a plain object. */
function headersOf(message: Record<string, unknown>): Map<string, string> {
  const found = new Map<string, string>()
  const payload = recordOf(message["payload"])
  const candidates = [message["headers"], payload["headers"]]
  for (const candidate of candidates) {
    const local = new Map<string, string>()
    if (Array.isArray(candidate)) {
      for (const entry of candidate) {
        const header = recordOf(entry)
        const name = typeof header["name"] === "string" ? header["name"].trim().toLowerCase() : ""
        const value = typeof header["value"] === "string" ? header["value"] : ""
        if (name === "" || value.trim() === "") continue
        const existing = local.get(name)
        if (existing === undefined) local.set(name, value)
        else if (MULTI_HEADERS.has(name)) local.set(name, `${existing}, ${value}`)
      }
    } else if (typeof candidate === "object" && candidate !== null) {
      for (const [rawName, value] of Object.entries(candidate)) {
        const name = rawName.trim().toLowerCase()
        if (name === "" || typeof value !== "string" || value.trim() === "") continue
        const existing = local.get(name)
        if (existing === undefined) local.set(name, value)
        else if (MULTI_HEADERS.has(name)) local.set(name, `${existing}, ${value}`)
      }
    }
    for (const [name, value] of local) {
      if (!found.has(name)) found.set(name, value)
    }
  }
  return found
}

/** A Gmail time in epoch milliseconds, from an `internalDate` in milliseconds or an RFC 3339 date. */
function timeOf(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return value
  if (typeof value === "string" && value !== "") {
    if (/^\d{1,16}$/u.test(value)) {
      const number = Number(value)
      return Number.isSafeInteger(number) && number > 0 ? number : undefined
    }
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) ? parsed : undefined
  }
  return undefined
}

/** One message of a thread, as a thread's newest message is read. */
interface MessageFacts {
  readonly id?: string
  readonly threadId?: string
  readonly time: number
  readonly subject?: string
  readonly from?: string
  readonly to?: string
  readonly cc?: string
  readonly snippet?: string
  readonly labels: string[]
  /**
   * The kinds of secret the message's RAW text held, when it held one. Its text fields are then all empty, so no cut
   * prefix of the secret is carried anywhere: the feed refuses the thread by these kinds instead.
   */
  readonly secretKinds?: string[]
}

function headerText(direct: unknown, fallback: string | undefined): string | undefined {
  return typeof direct === "string" && direct.trim() !== "" ? direct : fallback
}

/** One message's facts, or undefined when it carries no readable time. */
export function messageFacts(message: Record<string, unknown>): MessageFacts | undefined {
  const headers = headersOf(message)
  const time = timeOf(message["internalDate"]) ?? timeOf(message["date"]) ?? timeOf(message["receivedAt"])
  if (time === undefined) return undefined
  const id = typeof message["id"] === "string" ? message["id"] : undefined
  const subject = headerText(message["subject"], headers.get("subject"))
  const from = headerText(message["from"], headers.get("from"))
  const to = headerText(message["to"], headers.get("to"))
  const cc = headerText(message["cc"], headers.get("cc"))
  const snippet = typeof message["snippet"] === "string" ? message["snippet"] : undefined
  const labels = stringsOf(message["labels"] ?? message["labelIds"])
  // Every text field is cut for the event schema, and a cut value ends with `…`: the raw text is screened first, so no
  // truncated secret is carried. A message holding one keeps its id, time and labels and nothing else.
  const kinds = secretKindsOf(subject, from, to, cc, snippet)
  if (kinds.length > 0) {
    return { ...(id === undefined ? {} : { id }), time, secretKinds: kinds, labels }
  }
  const subjectText = clip(subject, 300)
  const fromText = clip(from, 320)
  const toText = clip(to, 320)
  const ccText = clip(cc, 640)
  const snippetText = clip(snippet, 4096)
  return {
    ...(id === undefined ? {} : { id }),
    time,
    ...(subjectText === undefined ? {} : { subject: subjectText }),
    ...(fromText === undefined ? {} : { from: fromText }),
    ...(toText === undefined ? {} : { to: toText }),
    ...(ccText === undefined ? {} : { cc: ccText }),
    ...(snippetText === undefined ? {} : { snippet: snippetText }),
    labels,
  }
}

/** One thread, as the feed lists it: its id, its messages and its facts. */
export interface ThreadFacts {
  readonly id: string
  readonly threadId?: string
  readonly messages: readonly MessageFacts[]
  readonly newest: MessageFacts
  /** The kinds of secret the newest message's raw text held, when it held one. */
  readonly secretKinds?: string[]
}

function trimmedThreadId(thread: Record<string, unknown>): string {
  const first = typeof thread["id"] === "string" ? thread["id"].trim() : ""
  if (first !== "") return first
  return typeof thread["threadId"] === "string" ? thread["threadId"].trim() : ""
}

/**
 * A thread's facts from a `gmail.get_thread` answer, or from one `gmail.search_threads` entry. Undefined when it
 * names no id or carries no message with a readable time.
 */
export function threadFacts(value: unknown): ThreadFacts | undefined {
  const thread = recordOf(value)
  const id = trimmedThreadId(thread)
  if (id === "") return undefined
  const listed = recordsOf(thread["messages"])
  const single = listed.length === 0 && thread["internalDate"] !== undefined ? [thread] : listed
  const messages = single.map(messageFacts).filter((facts): facts is MessageFacts => facts !== undefined)
  const newest = [...messages].sort((left, right) => right.time - left.time)[0]
  if (newest === undefined) return undefined
  return { id, messages, newest, ...(newest.secretKinds === undefined ? {} : { secretKinds: newest.secretKinds }) }
}

/** One message's reply-relevant facts with unclipped, secret-screened recipient headers. */
export interface ReplyMessageFacts {
  readonly id?: string
  readonly time: number
  readonly subject?: string
  readonly from?: string
  readonly to?: string
  readonly cc?: string
  readonly labels: string[]
  readonly secretKinds?: string[]
}

/** One thread's facts for `gws.mail.reply`, preserving unclipped `from`/`to`/`cc` only after secret screening. */
export function replyThreadFacts(value: unknown): { readonly id: string; readonly messages: readonly ReplyMessageFacts[]; readonly newest: ReplyMessageFacts } | undefined {
  const thread = recordOf(value)
  const id = trimmedThreadId(thread)
  if (id === "") return undefined
  const listed = recordsOf(thread["messages"])
  const single = listed.length === 0 && thread["internalDate"] !== undefined ? [thread] : listed
  const messages: ReplyMessageFacts[] = []
  for (const message of single) {
    const headers = headersOf(message)
    const labels = stringsOf(message["labels"] ?? message["labelIds"])
    const rawTime = timeOf(message["internalDate"]) ?? timeOf(message["date"]) ?? timeOf(message["receivedAt"])
    // Preserve timeless SENT messages with time 0 so reply-all still checks their From header and secret status.
    if (rawTime === undefined && !labels.some((label) => label.toUpperCase() === "SENT")) continue
    const time = rawTime ?? 0
    const msgId = typeof message["id"] === "string" && message["id"] !== "" ? message["id"] : undefined
    const subject = headerText(message["subject"], headers.get("subject"))
    const from = headerText(message["from"], headers.get("from"))
    const to = headerText(message["to"], headers.get("to"))
    const cc = headerText(message["cc"], headers.get("cc"))
    const snippet = typeof message["snippet"] === "string" ? message["snippet"] : undefined
    const kinds = secretKindsOf(subject, from, to, cc, snippet)
    if (kinds.length > 0) {
      messages.push({ ...(msgId === undefined ? {} : { id: msgId }), time, labels, secretKinds: kinds })
      continue
    }
    const subjectText = clip(subject, 300)
    messages.push({
      ...(msgId === undefined ? {} : { id: msgId }),
      time,
      ...(subjectText === undefined ? {} : { subject: subjectText }),
      ...(from === undefined ? {} : { from }),
      ...(to === undefined ? {} : { to }),
      ...(cc === undefined ? {} : { cc }),
      labels,
    })
  }
  const newest = [...messages].sort((left, right) => right.time - left.time)[0]
  if (newest === undefined) return undefined
  return { id, messages, newest }
}
