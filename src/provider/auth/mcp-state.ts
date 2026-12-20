import type { GmailMcpStatus } from "../domain/mcp.js"

/**
 * The live connection state of each alias's Gmail MCP server, shared between setup's MCP registration and the provider.
 * The tracker keeps only the status value: the host's raw error text is never stored, so status and errors never echo
 * it. The alias to server-name map comes from `integrationIds(config.accounts)` in `./google.ts`.
 */

/** One entry of `ctx.mcp.list()`, narrowed to the fields the tracker and the attach path read. */
export interface GmailMcpServerEntry {
  readonly name: string
  readonly status?: { readonly status?: string | undefined } | undefined
  readonly integrationID?: string | undefined
}

const KNOWN_STATUSES: ReadonlySet<string> = new Set(["connected", "pending", "disabled", "failed", "needs_auth"])

/** The tracker status for one listed server, or missing when OpenCode listed none. Unknown statuses read as failed. */
export function gmailMcpStatusOf(server: GmailMcpServerEntry | undefined): GmailMcpStatus {
  if (server === undefined) return "missing"
  const status = server.status?.status
  return typeof status === "string" && KNOWN_STATUSES.has(status) ? (status as Exclude<GmailMcpStatus, "missing">) : "failed"
}

export class GmailMcpStateTracker {
  private readonly states = new Map<string, GmailMcpStatus>()
  private readonly names: ReadonlyMap<string, string>

  /** `names` maps each configured alias to its Gmail MCP server name, as `integrationIds(config.accounts)` returns. */
  constructor(names: ReadonlyMap<string, string>) {
    this.names = new Map(names)
    for (const alias of this.names.keys()) this.states.set(alias, "missing")
  }

  /** Replace every alias's status from one `ctx.mcp.list()` answer. An absent server is missing. */
  update(servers: readonly GmailMcpServerEntry[]): void {
    const byName = new Map<string, GmailMcpServerEntry>()
    for (const server of servers) if (typeof server?.name === "string") byName.set(server.name, server)
    for (const [alias, name] of this.names) this.states.set(alias, gmailMcpStatusOf(byName.get(name)))
  }

  /** The alias's last known status, or undefined for an alias this tracker was not built for. */
  status(alias: string): GmailMcpStatus | undefined {
    return this.states.get(alias)
  }
}
