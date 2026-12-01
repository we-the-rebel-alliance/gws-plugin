import { addressList } from "./gmail.js"
import { clip } from "./text.js"

/**
 * The two mail actions' shapes, as pure logic: the subject a reply carries, the sender an attention item or an archive
 * preview names, and the thread's Gmail permalink. Nothing here reads Google or the clock; the host passes both.
 *
 * A reply and an archive are Gmail threads, so the permalink opens the thread, and the thread id is the item the
 * attention feed keeps. No body text is ever read for the feed.
 */

/** What Google's own Gmail shows for a message without a subject. */
export const NO_SUBJECT = "(no subject)"
/** What the preview names when the sender's header cannot be read. */
export const UNKNOWN_SENDER = "(unknown sender)"

/** The attention item's title maximum, the inbox output's limit. */
export const ATTENTION_TITLE_MAX = 120
/** The attention item's sender maximum, the inbox output's limit. */
export const ATTENTION_FROM_MAX = 60
/** The archive output's sender maximum. */
export const MAIL_FROM_MAX = 120
/** The reply output's subject maximum. */
export const REPLY_SUBJECT_MAX = 200

/** One Gmail thread, as the attention feed and both previews name it. */
export interface ThreadFacts {
  readonly threadId: string
  /** The newest message's id, the message a reply answers. */
  readonly messageId: string
  /** The newest message's receive time, in epoch milliseconds. */
  readonly at: number
  readonly subject: string
  /** The sender's display name, or its address. */
  readonly from?: string
  /** The newest message's headers a reply's recipients come from. */
  readonly replyTo: string
  readonly fromHeader: string
  readonly toHeader: string
}

/** What a reply's preview and commit answer inside `output`. */
export interface ReplyOutput {
  readonly threadId: string
  readonly subject: string
  readonly to: string[]
  readonly body: string
}

/** What an archive's preview and commit answer inside `output`. */
export interface ArchiveOutput {
  readonly threadId: string
  readonly subject: string
  readonly from: string
  readonly url: string
}

/** The Gmail permalink that opens a thread. */
export function threadUrl(threadId: string): string {
  return `https://mail.google.com/mail/u/0/#all/${encodeURIComponent(threadId)}`
}

/** The subject a reply carries: the thread's subject with one `Re:` prefix. */
export function replySubject(subject: string): string {
  const text = clip(subject, REPLY_SUBJECT_MAX) ?? NO_SUBJECT
  return /^re:\s/i.test(text) ? text : (clip(`Re: ${text}`, REPLY_SUBJECT_MAX) ?? NO_SUBJECT)
}

/** The sender a preview names: the display name, or the address. */
export function senderOf(value: string, max = MAIL_FROM_MAX): string | undefined {
  const person = addressList(value)[0]
  if (person === undefined) return undefined
  return clip(person.name ?? person.address, max)
}

/** The addresses a reply reaches from the newest message: its reply-to, or its from. */
export function replyAddresses(replyTo: string, from: string, to: string, self?: string): string[] {
  const sender = addressList(replyTo || from)
  const addresses = [...new Set(sender.map((person) => person.address))]
  // A reply to the account's own message goes to that message's recipients instead.
  const target = self !== undefined && addresses.length > 0 && addresses.every((address) => address === self) ? addressList(to) : sender
  return [...new Set(target.map((person) => person.address))].slice(0, 10)
}
