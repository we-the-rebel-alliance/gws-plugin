import { clip } from "./text.js"

/**
 * The mail actions' shapes, as pure logic: the subject a reply carries, the Gmail permalink that opens a thread, and
 * the sender an item names. Nothing here reads Google or the clock.
 */

/** What Google's own Gmail shows for a message without a subject. */
export const NO_SUBJECT = "(no subject)"

/** The reply output's subject maximum. */
export const REPLY_SUBJECT_MAX = 200
/** The sender maximum an item carries. */
export const SENDER_MAX = 120

/** The Gmail permalink that opens a thread. */
export function threadUrl(threadId: string): string {
  return `https://mail.google.com/mail/u/0/#all/${encodeURIComponent(threadId)}`
}

/** The subject a reply carries: the thread's subject with one `Re:` prefix. */
export function replySubject(subject: string | undefined): string {
  const text = clip(subject, REPLY_SUBJECT_MAX) ?? NO_SUBJECT
  return /^re:\s/i.test(text) ? text : (clip(`Re: ${text}`, REPLY_SUBJECT_MAX) ?? NO_SUBJECT)
}

/** The first address in a header, as an item or a preview names its sender. */
export function senderOf(value: unknown, max = SENDER_MAX): string | undefined {
  if (typeof value !== "string") return undefined
  const address = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/u.exec(value)?.[0]
  const name = value.includes("<") ? value.slice(0, value.indexOf("<")).trim().replace(/^"([\s\S]*)"$/u, "$1") : ""
  return clip(name !== "" && name.toLowerCase() !== address ? name : (address ?? name), max)
}

/** Every address in a header value, lower case and without repeats. */
export function addressesOf(value: unknown): string[] {
  if (typeof value === "string") {
    return [...new Set([...value.matchAll(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/gu)].map((match) => match[0].toLowerCase()))]
  }
  return Array.isArray(value) ? [...new Set(value.flatMap((item) => addressesOf(item)))] : []
}
