import { TRUST } from "@we-the-rebel-alliance/plugin-contract/events"
import { COMMIT_INPUT, refusal, RegisterError, type MethodHandler } from "@we-the-rebel-alliance/plugin-contract/register"
import { EMPTY_INPUT, REVOKE_COMMIT_OUTPUT, REVOKE_PLAN_OUTPUT } from "./schemas.js"

/** Preview revoking one account's local sign-in state and deleting its local audit metadata. */
export function planRevokeHandler(): MethodHandler {
  return {
    description:
      "Preview revoking one Google Workspace account alias's local sign-in state and deleting its local audit metadata. Inputs: none; optional account. Show preview, then commit_revoke with planId. Not Slack, Notion, Telegram or Wispr Flow.",
    input: EMPTY_INPUT,
    output: REVOKE_PLAN_OUTPUT,
    async run(_input, call) {
      return {
        method: "commit_revoke",
        output: { account: call.account, revoked: true as const },
        changes: [`Revoke the Google Workspace sign-in state and delete local audit metadata for account "${call.account}" only.`],
        cost: "Revoking local sign-in state is free.",
        trust: TRUST,
      }
    },
  }
}

/**
 * Commit revoking one account alias without affecting other aliases. The answer is the contract's one commit envelope,
 * `{ output, trust }`, so `act` checks the same `output` its preview answered against the action's declared schema.
 */
export function revokeHandler(revokeAccount?: (alias: string, signal?: AbortSignal) => Promise<void>): MethodHandler {
  return {
    description:
      "Commit a plan_revoke plan: revoke that Google Workspace alias's local sign-in state and purge its local audit metadata. Inputs: planId only; account comes from the plan. Not Slack, Notion, Telegram or Wispr Flow.",
    input: COMMIT_INPUT,
    output: REVOKE_COMMIT_OUTPUT,
    async run(_input, call) {
      const plan = typeof call.plan === "object" && call.plan !== null && !Array.isArray(call.plan) ? (call.plan as Record<string, unknown>) : {}
      const output = typeof plan["output"] === "object" && plan["output"] !== null && !Array.isArray(plan["output"]) ? (plan["output"] as Record<string, unknown>) : {}
      if (plan["method"] !== "commit_revoke" || output["account"] !== call.account || output["revoked"] !== true) {
        throw new RegisterError(refusal("PLAN_INVALID", "The stored plan is not the preview plan_revoke answered", "Plan the revoke again, then commit the new planId."))
      }
      await revokeAccount?.(call.account, call.signal)
      return { output: { account: call.account, revoked: true as const }, trust: TRUST }
    },
  }
}
