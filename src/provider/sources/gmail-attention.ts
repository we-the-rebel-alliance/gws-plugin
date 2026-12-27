import type { CallContext } from "../accounts.js"
import type { Runtime } from "../index.js"
import { threadFacts } from "../domain/gmail.js"
import { NO_SUBJECT, senderOf, threadUrl } from "../domain/mail.js"
import { clip, recordsOf } from "../domain/text.js"
import { GwsError } from "../errors.js"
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
const GMAIL_ATTENTION_QUERY = "in:inbox is:unread -in:drafts -category:promotions -category:social -category:updates"

/** At most this many threads in one answer: the inbox output's own practical limit. */
const MAX_ITEMS = 30
/** Threads read at once. */
const FETCHES = 4
/** The title and sender maxima, the inbox output's own. */
const TITLE_MAX = 120
const FROM_MAX = 60

/** One item of the inbox snapshot. */
interface AttentionItem {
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
interface AttentionData {
  readonly unread: null
  readonly items: AttentionItem[]
}

/** The snapshot answer: its data and when it was read. */
interface AttentionAnswer {
  readonly at: string
  readonly data: AttentionData
}

/** One thread's facts turned into an attention item; undefined when redacted or over the id limit. */
function attentionItemFromFacts(thread: NonNullable<ReturnType<typeof threadFacts>>): AttentionItem | undefined {
  if (thread.id.length > 128 || thread.newest.secretKinds !== undefined) return undefined
  const sender = senderOf(thread.newest.from, FROM_MAX)
  return {
    id: thread.id,
    url: threadUrl(thread.id),
    title: clip(thread.newest.subject, TITLE_MAX) ?? NO_SUBJECT,
    ...(sender === undefined ? {} : { from: sender }),
    at: new Date(thread.newest.time).toISOString(),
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
      const rawId = typeof entry["id"] === "string" ? entry["id"].trim() : ""
      const rawThreadId = typeof entry["threadId"] === "string" ? entry["threadId"].trim() : ""
      const id = rawId !== "" ? rawId : rawThreadId
      if (id === "" || threads.has(id)) return undefined
      threads.add(id)
      const listed = threadFacts(entry)
      if (listed !== undefined) return attentionItemFromFacts(listed)
      // A thread listed in the search may have been deleted before hydration; skip NOT_FOUND and rethrow every other error.
      let answer: Record<string, unknown>
      try {
        answer = await read("gmail.get_thread", { threadId: id, messageFormat: "metadata" })
      } catch (error) {
        if (GwsError.from(error)?.code === "NOT_FOUND") return undefined
        throw error
      }
      const hydrated = threadFacts(answer)
      if (hydrated === undefined) return undefined
      if (hydrated.id !== id) {
        throw new GwsError("GWS_UNAVAILABLE", `Gmail answered thread '${hydrated.id}' when ${id} was requested`, {
          next: "Try the read again; if it keeps naming another thread, check the thread id with a Gmail search.",
        })
      }
      return attentionItemFromFacts(hydrated)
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
const ATTENTION_MAX_BYTES = 65_536
