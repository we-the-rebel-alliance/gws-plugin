import { accountStatuses, statusAnswer, type AccountTelemetry } from "@we-the-rebel-alliance/plugin-contract/accounts"
import type { Manifest } from "@we-the-rebel-alliance/plugin-contract/manifest"
import type { AccountView, RuntimeStatus } from "../provider/domain/status.js"
import type { MethodHandler } from "@we-the-rebel-alliance/plugin-contract/register"
import { statusShortfalls } from "../provider/auth/shortfall.js"
import { gmailMcpRemediation, type GmailMcpStatus } from "../provider/domain/mcp.js"
import type { AccountProfile, PluginConfig, Shortfall } from "../provider/domain/types.js"
import { STATUS_OUTPUT } from "./schemas.js"
import type { StatusState } from "./state.js"

/**
 * The contract's `status` (contract §11): the plugin and host, one entry per alias, and the agents that lack the
 * generated access rules. It reads the provider's stored sign-ins and never calls Google.
 */
export function statusHandler(input: {
  readonly manifest: Manifest
  readonly version: string
  readonly state: StatusState
  readonly config: PluginConfig
  readonly runtimeStatus: (sessionID?: string) => Promise<RuntimeStatus>
  readonly accountTelemetry: AccountTelemetry
}): MethodHandler {
  return {
    description: "Read the plugin's state, its host range, and every account alias with its sign-in state.",
    input: { type: "object", properties: {}, additionalProperties: false },
    output: STATUS_OUTPUT,
    async run(_input, call) {
      const status = await input.runtimeStatus(call.sessionID)
      const problems = [...input.state.accountProblems]
      const signals = Object.fromEntries(status.accounts.map((account) => [account.alias, signalOf(account, input.manifest, input.config)]))
      const aliases = status.accounts.map((account) => ({ alias: account.alias, profile: {} }))
      const accounts = accountStatuses(aliases, signals)
      // Contract §19: every status list goes to the one recorder, which writes the account's change and nothing else.
      // The call's W3C trace continues into the account event, so a sign-in or sign-out joins the call that saw it.
      input.accountTelemetry.record(accounts, {
        traceparent: call.traceparent,
        ...(call.tracestate === undefined ? {} : { tracestate: call.tracestate }),
      })
      return statusAnswer({
        manifest: input.manifest,
        version: input.version,
        hostVersion: input.state.hostVersion,
        accounts,
        problems,
        unguardedAgents: await call.unguardedAgents(),
      })
    },
  }
}

/** One provider account as the contract's account signal: ready, needs_sign_in or error, and what it cannot do yet. */
function signalOf(
  account: AccountView,
  manifest: Manifest,
  config: PluginConfig,
): { state: "ready" | "needs_sign_in" | "error"; owner?: { id: string; label: string }; reason?: string; shortfalls?: Shortfall[] } {
  if (account.needsAuth === true || !account.connected) {
    return { state: "needs_sign_in", ...(account.nextStep === undefined ? {} : { reason: account.nextStep }) }
  }
  const owner = account.email === undefined ? undefined : { id: `mailto:${account.email}`, label: account.email }
  const profile = config.accounts[account.alias]
  const scopeShortfalls = profile === undefined || account.grantedScopes === undefined ? [] : statusShortfalls(manifest, profile, account.grantedScopes)
  const mcpShortfall = gmailMcpShortfall(account, profile)
  const shortfalls = mcpShortfall === undefined ? scopeShortfalls : [...scopeShortfalls, mcpShortfall]
  return {
    state: "ready",
    ...(owner === undefined ? {} : { owner }),
    ...(shortfalls.length === 0 ? {} : { shortfalls }),
  }
}

/** A ready interactive account with Gmail enabled warns when its Gmail MCP server is not connected; the gws fallback works. */
function gmailMcpShortfall(account: AccountView, profile: AccountProfile | undefined): Shortfall | undefined {
  if (account.mode !== "interactive" || profile === undefined || !profile.enabledServices.includes("gmail")) return undefined
  if (account.gmailMcp === undefined || account.gmailMcp === "connected") return undefined
  const what = gmailMcpRemediation(account.gmailMcp)
  if (what === undefined) return undefined
  return { what, fix: gmailMcpFix(account.gmailMcp) }
}

function gmailMcpFix(status: GmailMcpStatus): Shortfall["fix"] {
  if (status === "needs_auth") return "sign_in"
  if (status === "failed") return "settings"
  return "none"
}
