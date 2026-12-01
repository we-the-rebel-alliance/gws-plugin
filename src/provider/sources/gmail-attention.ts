import type { CallContext } from "../accounts.js"
import { GwsError } from "../domain/errors.js"
import { ATTENTION_FROM_MAX, ATTENTION_TITLE_MAX, NO_SUBJECT, senderOf, threadUrl } from "../domain/mail.js"
import { clip } from "../domain/text.js"
import type { Runtime } from "../index.js"
import { each } from "./each.js"

/**
 * `gmail_attention`, the contract's inbox snapshot for the person's attention feed: the unread mail in the inbox that
 * needs the person's reply, one item per thread, with the sender, the thread id and Gmail's permalink, and never a
 * body.
 *
 * - The search is `in:inbox is:unread`, without drafts, Promotions, Social and Updates: the mail a person reads and
 *   answers, not receipts and announcements. Gmail answers newest first; the newest message of a thread names it.
 * - Each listed message is read with `format: "metadata"` and a field mask over its headers, so no body or snippet
 *   leaves Google at all. The From header names the sender, the Subject the title, and the thread id the item.
 * - The item's `id` is the Gmail thread id and its `url` is the thread's permalink, so a client opens the thread in
 *   Gmail and calls `mail.reply` or `mail.archive` with the same id.
 * - A message deleted between the list and the read is skipped; any other failure is the read's failure.
 */

/** The `source` value that names this snapshot. */
export const GMAIL_ATTENTION_SOURCE = "gmail-attention"

/** The Gmail search the feed reads: unread inbox mail that asks the person, without the automated categories. */
export const GMAIL_ATTENTION_QUERY = "in:inbox is:unread -in:drafts -category:promotions -category:social -category:updates"

/** Every operation this source reads. The tool asserts gws.read on each before the read runs. */
export const GMAIL_ATTENTION_READS = ["gmail.users.messages.list", "gmail.users.messages.get"] as const

/** One item of the inbox snapshot. */
export interface AttentionItem {
  /** The Gmail thread id. */
  readonly id: string
  /** The Gmail permalink that opens the thread. */
  readonly url: string
  readonly title: string
  readonly from?: string
  /** The newest message's receive time, as an offset-aware ISO timestamp. */
  readonly at: string
}

/** The inbox snapshot's data. */
export interface AttentionData {
  readonly unread: null
  readonly items: AttentionItem[]
}

export interface AttentionAnswer {
  readonly at: string
  readonly data: AttentionData
}

/** At most this many threads in one answer: the inbox output's own limit. */
const MAX_ITEMS = 30
/** messages.get calls at once. */
const FETCHES = 4
/** The headers one listed message needs, and no body. */
const MESSAGE_FIELDS = "id,threadId,internalDate,payload(headers(name,value))"

type Data = Record<string, unknown>
const record = (value: unknown): Data => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Data) : {})
const list = (value: unknown): Data[] => (Array.isArray(value) ? value.map(record) : [])

/** The message's headers, by lower-case name. */
function headers(message: Data): Map<string, string> {
  const found = new Map<string, string>()
  for (const header of list(record(message["payload"])["headers"])) {
    const name = typeof header["name"] === "string" ? header["name"].trim().toLowerCase() : ""
    const value = typeof header["value"] === "string" ? header["value"] : ""
    if (name !== "" && value !== "" && !found.has(name)) found.set(name, value)
  }
  return found
}

/** One listed message, as a thread item; undefined when it has no thread id or no readable time. */
function itemOf(message: Data): AttentionItem | undefined {
  const id = typeof message["threadId"] === "string" ? message["threadId"].trim() : ""
  const at = Number(message["internalDate"])
  if (id === "" || id.length > 128 || !Number.isSafeInteger(at) || at <= 0) return undefined
  const fields = headers(message)
  const from = senderOf(fields.get("reply-to") ?? fields.get("from") ?? "", ATTENTION_FROM_MAX)
  return {
    id,
    url: threadUrl(id),
    title: clip(fields.get("subject"), ATTENTION_TITLE_MAX) ?? NO_SUBJECT,
    ...(from === undefined ? {} : { from }),
    at: new Date(at).toISOString(),
  }
}

/**
 * The attention feed of `account`. `runtime.read` runs each read under the plugin's read policy and the audit; `ctx`
 * cancels them.
 */
export function gmailAttention(runtime: Pick<Runtime, "read">, now = Date.now) {
  return async (account: string, ctx: CallContext): Promise<AttentionAnswer> => {
    const read = async (operation: string, params: Data, fields: string): Promise<Data> =>
      record((await runtime.read({ account, operation, params: { userId: "me", ...params }, fields }, ctx)).data)
    const listed = await read("gmail.users.messages.list", { q: GMAIL_ATTENTION_QUERY, maxResults: MAX_ITEMS }, "messages(id,threadId),nextPageToken")
    const threads = new Set<string>()
    const messages: Array<{ id: string; threadId: string }> = []
    for (const message of list(listed["messages"])) {
      const id = typeof message["id"] === "string" ? message["id"] : ""
      const threadId = typeof message["threadId"] === "string" ? message["threadId"] : ""
      if (id === "" || threadId === "" || threads.has(threadId)) continue
      threads.add(threadId)
      messages.push({ id, threadId })
      if (messages.length >= MAX_ITEMS) break
    }
    const got = await each(messages, FETCHES, async (message) => {
      try {
        return await read("gmail.users.messages.get", { id: message.id, format: "metadata" }, MESSAGE_FIELDS)
      } catch (error) {
        // A message deleted between the list and the read is not a failed feed.
        if (GwsError.from(error)?.status === 404) return undefined
        throw error
      }
    })
    const items: AttentionItem[] = []
    for (const message of got) {
      const item = message === undefined ? undefined : itemOf(message)
      if (item !== undefined) items.push(item)
    }
    return { at: new Date(now()).toISOString(), data: { unread: null, items } }
  }
}
