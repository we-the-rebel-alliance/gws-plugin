import type { CallContext } from "../accounts.js"
import type { Runtime } from "../index.js"
import { NO_SUBJECT, senderOf, threadUrl } from "../domain/mail.js"
import { clip, recordOf, recordsOf, secretKindsOf } from "../domain/text.js"
import { fitPrefix, snapshotEnvelope } from "./budget.js"
import { each } from "./each.js"
import { readData } from "./read.js"

/**
 * `gmail_attention`, the contract's inbox snapshot for a person's attention feed: the unread inbox threads that need a
 * reply, one item per thread, with the sender, the thread id and Gmail's permalink, and never a body.
 *
 * - The search is `in:inbox is:unread`, without drafts, Promotions, Social and Updates: the mail a person reads and
 *   answers, not receipts and announcements.
 * - Each listed thread is read with a metadata format, so no body leaves Google at all. The From header names the
 *   sender, the Subject the title, and the thread id the item, so a client opens the thread in Gmail and calls an
 *   action with the same id.
 * - A thread holding a secret is dropped, so a feed never carries one. The snapshot is bounded by the `inbox` output's
 *   own maxima (30 items, a 120-character title, a 60-character sender) and by the source's `maxBytes` envelope; a
 *   thread deleted between the list and the read is skipped, and any other failure is the read's failure.
 */

/** The search the feed reads: unread inbox mail that asks the person, without the automated categories. */
export const GMAIL_ATTENTION_QUERY = "in:inbox is:unread -in:drafts -category:promotions -category:social -category:updates"

/** At most this many threads in one answer: the inbox output's own practical limit. */
const MAX_ITEMS = 30
/** Threads read at once. */
const FETCHES = 4
/** The title and sender maxima, the inbox output's own. */
const TITLE_MAX = 120
const FROM_MAX = 60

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

/** The snapshot answer: its data and when it was read. */
export interface AttentionAnswer {
  readonly at: string
  readonly data: AttentionData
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

/** One thread's newest message, as an item; undefined without a thread id or a readable time. */
export function attentionItemOf(value: unknown): AttentionItem | undefined {
  const thread = recordOf(value)
  const id = typeof thread["id"] === "string" ? thread["id"].trim() : typeof thread["threadId"] === "string" ? (thread["threadId"] as string).trim() : ""
  const messages = recordsOf(thread["messages"])
  const single = messages.length === 0 ? [thread] : messages
  const newest = [...single]
    .map((message) => ({ message, at: timeOf(message["internalDate"]) ?? timeOf(message["receivedAt"]) ?? timeOf(message["date"]) }))
    .filter((entry): entry is { message: Record<string, unknown>; at: number } => entry.at !== undefined)
    .sort((left, right) => right.at - left.at)[0]
  if (id === "" || id.length > 128 || newest === undefined) return undefined
  const headers = recordOf(newest.message["headers"])
  const subject = typeof newest.message["subject"] === "string" ? newest.message["subject"] : typeof headers["subject"] === "string" ? (headers["subject"] as string) : undefined
  const from = typeof newest.message["from"] === "string" ? newest.message["from"] : typeof headers["from"] === "string" ? (headers["from"] as string) : undefined
  // The raw subject and sender are screened before either is cut, so no cut prefix of a secret reaches the item.
  if (secretKindsOf(subject, from).length > 0) return undefined
  const sender = senderOf(from, FROM_MAX)
  return {
    id,
    url: threadUrl(id),
    title: clip(subject, TITLE_MAX) ?? NO_SUBJECT,
    ...(sender === undefined ? {} : { from: sender }),
    at: new Date(newest.at).toISOString(),
  }
}

/**
 * The attention feed of `account`. `runtime.read` runs each read under the plugin's read policy and the audit; `ctx`
 * cancels them.
 */
export function gmailAttention(runtime: Pick<Runtime, "read">, now = Date.now) {
  return async (account: string, ctx: CallContext): Promise<AttentionAnswer> => {
    const read = (operation: string, input: Record<string, unknown>): Promise<Record<string, unknown>> =>
      readData({ runtime, account, operation, input, ctx })
    const listed = await read("gmail.search_threads", { query: GMAIL_ATTENTION_QUERY, pageSize: MAX_ITEMS })
    const entries = recordsOf(listed["threads"] ?? listed["items"] ?? listed["messages"]).slice(0, MAX_ITEMS)
    const threads = new Set<string>()
    const items = await each(entries, FETCHES, async (entry): Promise<AttentionItem | undefined> => {
      const id = typeof entry["id"] === "string" ? entry["id"] : typeof entry["threadId"] === "string" ? entry["threadId"] : ""
      if (id === "" || threads.has(id)) return undefined
      threads.add(id)
      const listed = attentionItemOf(entry)
      if (listed !== undefined) return listed
      const answer = await read("gmail.get_thread", { threadId: id, messageFormat: "metadata" })
      return attentionItemOf(answer)
    })
    const seen = new Set<string>()
    const kept = items.filter((item): item is AttentionItem => {
      if (item === undefined || seen.has(item.id)) return false
      seen.add(item.id)
      return true
    })
    const at = new Date(now()).toISOString()
    const capped = kept.slice(0, MAX_ITEMS)
    const fit = fitPrefix(capped, (list) => snapshotEnvelope({ unread: null, items: list }, at), ATTENTION_MAX_BYTES)
    return { at, data: { unread: null, items: capped.slice(0, fit) } }
  }
}

/** The source's own envelope ceiling: the `gws.gmail.attention` declaration's `maxBytes`. */
export const ATTENTION_MAX_BYTES = 65_536
