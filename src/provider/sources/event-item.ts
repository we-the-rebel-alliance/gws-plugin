import type { RefusedEvent, SourceEvent } from "@we-the-rebel-alliance/plugin-contract/events"
import { secretKindsOf } from "../domain/text.js"

/**
 * What one provider item became: the event a page lists, the refusal a secret earns, or nothing at all.
 *
 * A feed screens an item's RAW text before it cuts a field to the schema's maximum, because `clip` ends a cut value with
 * `…`, and a secret straddling that boundary then reads as a placeholder (`token: abcdefghijklmnop…`) that the
 * contract's screening lets through. Refusing before the cut keeps a truncated secret's prefix out of the feed and names
 * the kinds in `refused[]`, which is what a consumer retracts.
 */
export type EventItem = { readonly event: SourceEvent; readonly refused?: undefined } | { readonly event?: undefined; readonly refused: RefusedEvent } | undefined

/** An item refused because its raw text holds a secret, named by kind only and never by content. */
export function secretRefusal(externalId: string, ...values: readonly unknown[]): EventItem {
  const kinds = secretKindsOf(...values)
  return kinds.length === 0 ? undefined : refusedFor(externalId, kinds)
}

/** The refusal a `refused[]` entry carries, from kinds already screened: the kinds, and never the secret's text. */
export function refusedFor(externalId: string, kinds: readonly string[]): EventItem {
  return { refused: { external_id: externalId, reason: "secret", detail: `holds a secret (${kinds.join(", ")})`.slice(0, 200) } }
}

/** The events, the refusals and nothing else, out of one feed's per-item answers, without repeating an external id. */
export function sortedItems(items: readonly EventItem[]): { events: SourceEvent[]; refused: RefusedEvent[] } {
  const events: SourceEvent[] = []
  const refused: RefusedEvent[] = []
  const seen = new Set<string>()
  for (const item of items) {
    if (item === undefined) continue
    if (item.event !== undefined) {
      events.push(item.event)
      continue
    }
    if (seen.has(item.refused.external_id)) continue
    seen.add(item.refused.external_id)
    refused.push(item.refused)
  }
  return { events, refused }
}

/** Two `refused[]` lists as one, keeping the first entry for each external id. */
export function mergeRefused(first: readonly RefusedEvent[], second: readonly RefusedEvent[]): RefusedEvent[] {
  const seen = new Set<string>()
  const merged: RefusedEvent[] = []
  for (const entry of [...first, ...second]) {
    if (seen.has(entry.external_id)) continue
    seen.add(entry.external_id)
    merged.push(entry)
  }
  return merged
}
