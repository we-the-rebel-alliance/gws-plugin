import type { CallContext } from "../accounts.js"
import type { Runtime } from "../index.js"

/** One read through the runtime: the plugin's one read path, with the policy, audit and token handling every read has. */
export interface SourceRead {
  readonly runtime: Pick<Runtime, "read">
  readonly account: string
  readonly operation: string
  readonly input: Readonly<Record<string, unknown>>
  readonly ctx: CallContext
}

/** One read's parsed JSON, or an empty object when gwscli answered text. */
export async function readData(read: SourceRead): Promise<Record<string, unknown>> {
  const answer = await read.runtime.read(read.account, { operation: read.operation, input: read.input }, read.ctx)
  const data = answer.data
  return typeof data === "object" && data !== null && !Array.isArray(data) ? (data as Record<string, unknown>) : {}
}

/** One read that answered a list at its top level, or the list a named key holds. */
export async function readList(read: SourceRead, ...keys: string[]): Promise<Record<string, unknown>[]> {
  const answer = await read.runtime.read(read.account, { operation: read.operation, input: read.input }, read.ctx)
  const data = answer.data
  if (Array.isArray(data)) return asRecords(data)
  if (typeof data !== "object" || data === null) return []
  const record = data as Record<string, unknown>
  for (const key of [...keys, "items", "results", "files", "threads", "messages", "tasks", "spaces", "calendars"]) {
    const value = record[key]
    if (Array.isArray(value)) return asRecords(value)
  }
  return []
}

function asRecords(value: unknown[]): Record<string, unknown>[] {
  return value.filter((item): item is Record<string, unknown> => typeof item === "object" && item !== null && !Array.isArray(item))
}

/**
 * The signed-in account's owner, as a source's page names it. The alias is a stable, non-secret name: a source read
 * never spends a second call on an identity, and the alias is what the person picked in the plugin's options.
 */
export function sourceOwner(account: string): { id: string; label: string } {
  return { id: `gws:${account}`, label: `Google Workspace ${account}` }
}
