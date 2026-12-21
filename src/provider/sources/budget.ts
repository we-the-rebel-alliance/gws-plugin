import { secretKinds } from "@we-the-rebel-alliance/plugin-contract/events"

/**
 * The answer budget: every snapshot declares a `maxBytes` ceiling on the whole serialized answer, not on its item list
 * alone, so a snapshot fits by trimming its tail rather than by counting an item list. These helpers measure an answer,
 * keep it inside the ceiling, and keep a secret out of one.
 */

/** The `data` a snapshot handler answers: the source's declared output. */
export type SnapshotData = Record<string, unknown>

/** An answer's JSON size, in bytes, as the contract counts it. */
export function bytesOf(value: unknown): number {
  try {
    return Buffer.byteLength(JSON.stringify(value) ?? "null")
  } catch {
    return 0
  }
}

/**
 * How many leading items fit an answer of at most `maxBytes`. `build` renders the whole answer for a prefix, so the
 * envelope (scope, refused, failed, cursor, asOf) crowds the budget too and a trimmed tail is never counted twice.
 */
export function fitPrefix<T>(items: readonly T[], build: (items: T[]) => unknown, maxBytes: number): number {
  let count = items.length
  while (count > 0 && bytesOf(build(items.slice(0, count))) > maxBytes) count--
  return count
}

/** The snapshot answer a handler gives, as the source's declared output and the contract's envelope. */
export function snapshotEnvelope(data: SnapshotData, asOf: string): { data: SnapshotData; asOf: string; trust: "untrusted" } {
  return { data, asOf, trust: "untrusted" }
}

/** The secret kinds a value's text carries, by the contract's own screening; empty when it carries none. */
export function secretKindsOf(...values: readonly (string | undefined)[]): string[] {
  const text = values.filter((value): value is string => typeof value === "string" && value !== "").join("\n")
  return text === "" ? [] : secretKinds(text)
}
