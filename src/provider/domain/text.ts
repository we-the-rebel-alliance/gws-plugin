/**
 * Text fields as a schema counts them: one line, trimmed, and cut to the schema's maximum without splitting a
 * character or a surrogate pair. Snapshots and action outputs carry short, single-line text, so every field they build
 * goes through here.
 */

import { secretKinds } from "@we-the-rebel-alliance/plugin-contract/events"

/** A text field cut to `max` UTF-16 units (JavaScript's length, which a JSON Schema counts) without splitting a character, or undefined when it is not text or is blank. */
export function clip(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined
  const text = value.replace(/\s+/gu, " ").trim()
  if (text === "") return undefined
  if (text.length <= max) return text
  let kept = ""
  for (const char of text) {
    if (kept.length + char.length > max - 1) break
    kept += char
  }
  return `${kept}…`
}

/**
 * The secret kinds a value's text carries, by the contract's own screening; empty when it carries none. A value that is
 * not a string is skipped, so a provider's `unknown` field can be passed straight in.
 *
 * Screen the RAW text, never a field `clip` has cut: a secret that straddles a clip boundary becomes something shaped
 * like a placeholder (`token: abcdefghijklmnop…`), which the screening reads as documentation and lets through with the
 * secret's prefix.
 */
export function secretKindsOf(...values: readonly unknown[]): string[] {
  const text = values.filter((value): value is string => typeof value === "string" && value !== "").join("\n")
  return text === "" ? [] : secretKinds(text)
}

/** The most sentences a preview shows, and the most characters each takes: the contract's own bounds. */
export const MAX_CHANGES = 20
export const CHANGE_MAX = 500
/** The most parties a preview names, and the most characters each id takes. */
export const MAX_REACHES = 20
export const REACH_ID_MAX = 320

/** One preview sentence inside the contract's bound, or undefined when it is blank. */
export function changeOf(value: string): string | undefined {
  return clip(value, CHANGE_MAX)
}

/** The reaches inside the contract's bounds: at most 20 ids, each at most 320 characters, without repeats. */
export function reachesOf(...groups: readonly { id: string }[][]): { id: string }[] {
  const seen = new Set<string>()
  const kept: { id: string }[] = []
  for (const party of groups.flat()) {
    const id = clip(party.id, REACH_ID_MAX)
    if (id === undefined || seen.has(id)) continue
    seen.add(id)
    kept.push({ id })
    if (kept.length >= MAX_REACHES) break
  }
  return kept
}

/**
 * The one email address in a header or flag, lower case, when it has no whitespace inside it: an `actor.id` is
 * `mailto:<address>` and the contract requires a scheme-qualified id with no spaces after the colon.
 */
export function sharedEmail(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const address = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/u.exec(value)?.[0]?.toLowerCase()
  return address === undefined || /\s/u.test(address) ? undefined : address
}

/** A record, or an empty one: the shape every gwscli answer is read through. */
export function recordOf(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

/** The records of a value that is a list, and nothing for anything else. */
export function recordsOf(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.map(recordOf) : []
}

/** The non-empty strings of a value that is a string or a list. */
export function stringsOf(value: unknown): string[] {
  if (typeof value === "string") return value === "" ? [] : [value]
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string" && item !== "")
  return []
}
