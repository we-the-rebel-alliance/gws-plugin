import type { CallContext } from "../accounts.js"
import type { Runtime } from "../index.js"

/** One read through the runtime: the plugin's one read path, with the policy, audit and token handling every read has. */
interface SourceRead {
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

/**
 * The signed-in account's owner, as a source's page names it. The alias is a stable, non-secret name: a source read
 * never spends a second call on an identity, and the alias is what the person picked in the plugin's options.
 */
export function sourceOwner(account: string): { id: string; label: string } {
  return { id: `gws:${account}`, label: `Google Workspace ${account}` }
}
