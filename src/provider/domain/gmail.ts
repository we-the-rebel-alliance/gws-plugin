import { clip, recordOf, recordsOf, secretKindsOf, stringsOf } from "./text.js"

/**
 * Gmail thread and message facts as events_list and the attention snapshot read them, as pure logic.
 * gwscli answers are read tolerantly: a field is used when it is present, and a thread without a readable time is not
 * an event.
 */

/** The headers of a message, from either an array of `{ name, value }` or a plain object. */
export function headersOf(message: Record<string, unknown>): Map<string, string> {
  const found = new Map<string, string>()
  const payload = recordOf(message["payload"])
  const candidates = [message["headers"], payload["headers"]]
  for (const candidate of candidates) {
    if (Array.isArray(candidate)) {
      for (const entry of candidate) {
        const header = recordOf(entry)
        const name = typeof header["name"] === "string" ? header["name"].trim().toLowerCase() : ""
        const value = typeof header["value"] === "string" ? header["value"] : ""
        if (name !== "" && value !== "" && !found.has(name)) found.set(name, value)
      }
      continue
    }
    if (typeof candidate === "object" && candidate !== null) {
      for (const [name, value] of Object.entries(candidate)) {
        if (typeof value === "string" && value !== "" && !found.has(name.toLowerCase())) found.set(name.toLowerCase(), value)
      }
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
export interface MessageFacts {
  readonly id?: string
  readonly threadId?: string
  readonly time: number
  readonly subject?: string
  readonly from?: string
  readonly to?: string
  readonly snippet?: string
  readonly labels: string[]
  /**
   * The kinds of secret the message's RAW text held, when it held one. Its text fields are then all empty, so no cut
   * prefix of the secret is carried anywhere: the feed refuses the thread by these kinds instead.
   */
  readonly secretKinds?: string[]
}

/** One message's facts, or undefined when it carries no readable time. */
export function messageFacts(message: Record<string, unknown>, index: number): MessageFacts | undefined {
  const headers = headersOf(message)
  const time = timeOf(message["internalDate"]) ?? timeOf(message["date"]) ?? timeOf(message["receivedAt"])
  if (time === undefined) return undefined
  const id = typeof message["id"] === "string" ? message["id"] : undefined
  const subject = typeof message["subject"] === "string" ? message["subject"] : headers.get("subject")
  const from = typeof message["from"] === "string" ? message["from"] : headers.get("from")
  const to = typeof message["to"] === "string" ? message["to"] : headers.get("to")
  const snippet = typeof message["snippet"] === "string" ? message["snippet"] : undefined
  const labels = stringsOf(message["labels"] ?? message["labelIds"])
  // Every text field is cut for the event schema, and a cut value ends with `…`: the raw text is screened first, so no
  // truncated secret is carried. A message holding one keeps its id, time and labels and nothing else.
  const kinds = secretKindsOf(subject, from, to, snippet)
  return {
    ...(id === undefined ? {} : { id }),
    time,
    ...(kinds.length > 0
      ? { secretKinds: kinds }
      : {
          ...(clip(subject, 300) === undefined ? {} : { subject: clip(subject, 300)! }),
          ...(clip(from, 320) === undefined ? {} : { from: clip(from, 320)! }),
          ...(clip(to, 320) === undefined ? {} : { to: clip(to, 320)! }),
          ...(clip(snippet, 4096) === undefined ? {} : { snippet: clip(snippet, 4096)! }),
        }),
    labels,
    ...(index < 0 ? {} : {}),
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

/**
 * A thread's facts from a `gmail.get_thread` answer, or from one `gmail.search_threads` entry. Undefined when it
 * names no id or carries no message with a readable time.
 */
export function threadFacts(value: unknown): ThreadFacts | undefined {
  const thread = recordOf(value)
  const id = typeof thread["id"] === "string" && thread["id"] !== "" ? thread["id"] : typeof thread["threadId"] === "string" ? thread["threadId"] : ""
  if (id === "") return undefined
  const listed = recordsOf(thread["messages"])
  const single = listed.length === 0 && thread["internalDate"] !== undefined ? [thread] : listed
  const messages = single.map(messageFacts).filter((facts): facts is MessageFacts => facts !== undefined)
  const newest = [...messages].sort((left, right) => right.time - left.time)[0]
  if (newest === undefined) return undefined
  return { id, messages, newest, ...(newest.secretKinds === undefined ? {} : { secretKinds: newest.secretKinds }) }
}

/** A thread's display subject, its newest message's, or undefined. */
export function threadSubject(thread: ThreadFacts): string | undefined {
  return thread.newest.subject
}
