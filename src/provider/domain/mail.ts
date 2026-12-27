import { clip, parseMailboxes } from "./text.js"

/**
 * The mail actions' shapes, as pure logic: the subject a reply carries, the Gmail permalink that opens a thread, and
 * the sender an item names. Nothing here reads Google or the clock.
 */

/** What Google's own Gmail shows for a message without a subject. */
export const NO_SUBJECT = "(no subject)"

/** The reply output's subject maximum. */
export const REPLY_SUBJECT_MAX = 200
/** The sender maximum an item carries. */
const SENDER_MAX = 120

/** The Gmail permalink that opens a thread. */
export function threadUrl(threadId: string): string {
  return `https://mail.google.com/mail/u/0/#all/${encodeURIComponent(threadId)}`
}

/** The subject a reply carries: the thread's subject with one `Re:` prefix. */
export function replySubject(subject: string | undefined): string {
  const text = clip(subject, REPLY_SUBJECT_MAX) ?? NO_SUBJECT
  return /^re:\s/i.test(text) ? text : (clip(`Re: ${text}`, REPLY_SUBJECT_MAX) ?? NO_SUBJECT)
}

/** The first real mailbox's display name or address, as an item or a preview names its sender. */
export function senderOf(value: unknown, max = SENDER_MAX): string | undefined {
  if (typeof value !== "string") return undefined
  const mailbox = parseMailboxes(value).mailboxes[0]
  if (mailbox === undefined) return undefined
  const emailShaped = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/u.test(mailbox.name ?? "")
  const name = mailbox.name !== undefined && !emailShaped && mailbox.name.toLowerCase() !== mailbox.address.toLowerCase() ? mailbox.name : undefined
  return clip(name ?? mailbox.address, max)
}

/** Every real address in a header value, preserving the exact local part and lower-case domain, without repeats; display-name text is ignored. */
export function addressesOf(value: unknown): string[] {
  return [...new Set(parseMailboxes(value).mailboxes.map((mailbox) => mailbox.address))]
}
