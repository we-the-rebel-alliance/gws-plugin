import { accountName } from "@we-the-rebel-alliance/plugin-contract/accounts"
import { GwsError } from "../provider/domain/errors.js"
import { gmailMcpNextStep } from "../provider/domain/mcp.js"
import type { Runtime } from "../provider/index.js"

/**
 * While an interactive account's Gmail MCP server is connected, the Gmail operations it serves are handed to its tools:
 * a call that still names a covered operation is refused with the tool that replaces it. When that server is not
 * connected, or for a headless profile, the plugin's own gws pipeline stays available and runs the operation.
 */
export function refuseGmailMcp(runtime: Runtime, operation: string, account: string, action: string): void {
  if (!runtime.gmailOnMcp(account)) return
  // An export writes the answer to a file and an admin plan reads it for an audit: Google's server offers neither act.
  if (action === "plan_export" || action === "plan_admin") return
  const next = gmailMcpNextStep(operation, accountName("gws", account))
  if (next === undefined) return
  throw new GwsError("MCP_HANDOFF", `${operation} is served by Google's Gmail MCP server, and ${action} no longer runs it`, { next })
}
