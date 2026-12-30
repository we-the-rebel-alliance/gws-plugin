import type { CallContext } from "../accounts.js"
import type { Runtime } from "../index.js"
import { clip, recordOf, recordsOf, secretKindsOf } from "../domain/text.js"
import { type SnapshotData, fitPrefix, snapshotEnvelope } from "./budget.js"
import { readData } from "./read.js"

/**
 * `people_list`, the contract's `table` snapshot of the account's Google contacts.
 *
 * - The listing searches `people.search_contacts` for up to 50 contacts and renders a display table of name, email,
 *   phone and organisation. Every cell is one line and bounded, and a contact carrying a secret in any raw field is
 *   dropped before clipping, so the snapshot never carries one.
 * - The table columns are fixed in one order, every row fills all four keys with a string or null, and the whole answer
 *   stays inside the `gws.people` source's `maxBytes` envelope, marking the table truncated when rows are trimmed.
 */

/** At most this many contacts one snapshot answers. */
const MAX_ROWS = 50
/** The longest one cell may be. */
const CELL_MAX = 200
/** The source's own envelope ceiling: the `gws.people` declaration's `maxBytes`. */
const PEOPLE_MAX_BYTES = 65_536

/** The display table's fixed columns. */
const COLUMNS = [
  { key: "name", label: "Name" },
  { key: "email", label: "Email" },
  { key: "phone", label: "Phone" },
  { key: "organization", label: "Organization" },
] as const

/** The snapshot answer: its data and when it was read. */
interface PeopleAnswer {
  readonly at: string
  readonly data: SnapshotData
}

/** The first non-empty string from an array of named fields, or a direct string field. */
function firstText(value: unknown, field: string): string | undefined {
  if (Array.isArray(value)) {
    for (const entry of value) {
      const record = recordOf(entry)
      const candidate = record[field]
      if (typeof candidate === "string" && candidate.trim() !== "") return candidate
    }
  }
  return typeof value === "string" && value.trim() !== "" ? value : undefined
}

/** One contact's organisation line, combining an organisation name and title when both are present. */
function organizationOf(value: unknown): string | undefined {
  if (Array.isArray(value)) {
    for (const entry of value) {
      const record = recordOf(entry)
      const name = typeof record["name"] === "string" ? record["name"].trim() : ""
      const title = typeof record["title"] === "string" ? record["title"].trim() : ""
      const combined = name !== "" && title !== "" ? `${name} (${title})` : name !== "" ? name : title
      if (combined !== "") return combined
    }
  }
  return typeof value === "string" && value.trim() !== "" ? value : undefined
}

/** A person record unwrapped from a searchContacts result wrapper when present. */
function personOf(value: unknown): Record<string, unknown> {
  const record = recordOf(value)
  const nested = record["person"]
  return typeof nested === "object" && nested !== null && !Array.isArray(nested) ? recordOf(nested) : record
}

/** One table row; undefined without an id, without content, or when any raw field holds a secret. */
function rowOf(value: unknown): { id: string; row: Record<string, string | null> } | undefined {
  const person = personOf(value)
  const id = typeof person["resourceName"] === "string" ? person["resourceName"] : typeof person["id"] === "string" ? person["id"] : ""
  const rawName = firstText(person["names"], "displayName") ?? (typeof person["displayName"] === "string" ? person["displayName"] : undefined)
  const rawEmail = firstText(person["emailAddresses"], "value") ?? (typeof person["email"] === "string" ? person["email"] : undefined)
  const rawPhone = firstText(person["phoneNumbers"], "value") ?? (typeof person["phone"] === "string" ? person["phone"] : undefined)
  const rawOrganization = organizationOf(person["organizations"]) ?? (typeof person["organization"] === "string" ? person["organization"] : undefined)
  if (id.trim() === "" || secretKindsOf(id, rawName, rawEmail, rawPhone, rawOrganization).length > 0) return undefined
  const name = clip(rawName, CELL_MAX)
  const email = clip(rawEmail, CELL_MAX)
  const phone = clip(rawPhone, CELL_MAX)
  const organization = clip(rawOrganization, CELL_MAX)
  if (name === undefined && email === undefined && phone === undefined && organization === undefined) return undefined
  return {
    id: id.trim(),
    row: { name: name ?? null, email: email ?? null, phone: phone ?? null, organization: organization ?? null },
  }
}

/** `people_list` over `runtime`, as the module says. */
export function peopleList(runtime: Pick<Runtime, "read">, now = Date.now) {
  return async (account: string, ctx: CallContext): Promise<PeopleAnswer> => {
    const answer = await readData({ runtime, account, operation: "people.search_contacts", input: { maxResults: MAX_ROWS }, ctx })
    const raw = answer["results"] ?? answer["people"] ?? answer["connections"] ?? answer["items"]
    const kept: { id: string; row: Record<string, string | null> }[] = []
    const seen = new Set<string>()
    for (const entry of recordsOf(raw)) {
      const item = rowOf(entry)
      if (item === undefined || seen.has(item.id)) continue
      seen.add(item.id)
      kept.push(item)
      if (kept.length >= MAX_ROWS) break
    }
    const at = new Date(now()).toISOString()
    const rows = kept.map((entry) => entry.row)
    const fit = fitPrefix(rows, (list) => snapshotEnvelope({ columns: [...COLUMNS], rows: list, ...(list.length < rows.length ? { truncated: true } : {}) }, at), PEOPLE_MAX_BYTES)
    const data: SnapshotData = { columns: [...COLUMNS], rows: rows.slice(0, fit), ...(fit < rows.length ? { truncated: true } : {}) }
    return { at, data }
  }
}
