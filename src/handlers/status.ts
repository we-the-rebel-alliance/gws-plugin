import { accountStatuses, redactReason, statusAnswer, type AccountTelemetry } from "@we-the-rebel-alliance/plugin-contract/accounts"
import type { Manifest } from "@we-the-rebel-alliance/plugin-contract/manifest"
import type { MethodHandler } from "@we-the-rebel-alliance/plugin-contract/register"
import type { AccountView, RuntimeStatus } from "../provider/accounts.js"
import type { Shortfall } from "../provider/domain/types.js"
import { STATUS_OUTPUT } from "./schemas.js"
import type { StatusState } from "./state.js"

/**
 * The contract's `status` (contract §11): the plugin and host, one entry per alias, and the agents that lack the
 * generated access rules. It reads stored state and probes the host connector-token broker when configured; it never
 * calls Google APIs directly.
 */
export interface StatusCheckToken {
  readonly epoch: number
  readonly seq: number
}

export function statusHandler(input: {
  readonly manifest: Manifest
  readonly version: string
  readonly state: StatusState
  readonly runtimeStatus: (sessionID?: string) => Promise<RuntimeStatus>
  readonly accountTelemetry: AccountTelemetry
  readonly beginStatusCheck?: () => StatusCheckToken
  readonly onAccountStates?: (
    states: readonly { readonly alias: string; readonly state: "ready" | "needs_sign_in" | "error" }[],
    sessionID?: string,
    startedToken?: StatusCheckToken,
  ) => void | Promise<void>
}): MethodHandler {
  return {
    description:
      "Read gws plugin status, host range and every Google Workspace account alias's sign-in state. Inputs: none. Use for GWS status, not Slack, Notion, Telegram or Wispr Flow.",
    input: { type: "object", properties: {}, additionalProperties: false },
    output: STATUS_OUTPUT,
    async run(_input, call) {
      const startedToken = input.beginStatusCheck?.()
      const status = await input.runtimeStatus(call.sessionID)
      const brokerProblems = status.accounts
        .filter((account) => account.brokerError === true)
        .map((account) =>
          account.nextStep === undefined
            ? `Account '${account.alias}' broker check failed.`
            : `Account '${account.alias}': ${account.nextStep}`,
        )
      const problems = [...input.state.accountProblems, ...brokerProblems]
      const signals = Object.fromEntries(status.accounts.map((account) => [account.alias, signalOf(account)]))
      const aliases = status.accounts.map((account) => ({ alias: account.alias, profile: {} }))
      const accounts = accountStatuses(aliases, signals)
      if (input.onAccountStates !== undefined) {
        try {
          await input.onAccountStates(accounts, call.sessionID, startedToken)
        } catch {
          // Observer failures must not prevent status from returning.
        }
      }
      input.accountTelemetry.record(accounts, {
        traceparent: call.traceparent,
        ...(call.tracestate === undefined ? {} : { tracestate: call.tracestate }),
      })
      const answer = statusAnswer({
        manifest: input.manifest,
        version: input.version,
        hostVersion: input.state.hostVersion,
        accounts,
        problems,
        unguardedAgents: await call.unguardedAgents(),
      })
      const allBroker = status.accounts.length > 0 && status.accounts.every((account) => account.mode === "broker")
      const brokerNextStep = status.accounts.find(
        (account) => !account.connected && account.brokerError !== true && account.nextStep !== undefined && account.nextStep.trim() !== "",
      )?.nextStep
      if (allBroker && answer.state === "needs_sign_in" && brokerNextStep !== undefined) {
        const redacted = redactReason(brokerNextStep)
        if (redacted.trim() !== "") return { ...answer, nextStep: redacted }
      }
      return answer
    },
  }
}

function signalOf(account: AccountView): {
  state: "ready" | "needs_sign_in" | "error"
  integrationID?: string
  owner?: { id: string; label: string }
  reason?: string
  shortfalls?: Shortfall[]
} {
  const integrationID = account.integrationID === undefined ? {} : { integrationID: account.integrationID }
  if (account.brokerError === true) {
    return { state: "error", ...integrationID, ...(account.nextStep === undefined ? {} : { reason: account.nextStep }) }
  }
  if (account.needsAuth === true || !account.connected) {
    return { state: "needs_sign_in", ...integrationID, ...(account.nextStep === undefined ? {} : { reason: account.nextStep }) }
  }
  const owner = account.email === undefined ? undefined : { id: `mailto:${account.email}`, label: account.email }
  const shortfalls = account.shortfalls ?? []
  return {
    state: "ready",
    ...integrationID,
    ...(owner === undefined ? {} : { owner }),
    ...(shortfalls.length === 0 ? {} : { shortfalls }),
  }
}
