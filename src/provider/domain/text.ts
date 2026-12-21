/**
 * Text fields as a schema counts them: one line, trimmed, and cut to the schema's maximum without splitting a
 * character or a surrogate pair. Snapshots and action outputs carry short, single-line text, so every field they build
 * goes through here.
 */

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
