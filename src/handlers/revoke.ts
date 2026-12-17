import { TRUST } from "@we-the-rebel-alliance/plugin-contract/events"
import { COMMIT_INPUT, refusal, RegisterError, type MethodHandler } from "@we-the-rebel-alliance/plugin-contract/register"
import { actionCommitOutput } from "./schemas.js"

const REVOKE_RESULT = {
  type: "object",
  properties: {
    account: { type: "string", minLength: 1, title: "Account" },
    revoked: { type: "boolean", title: "Revoked" },
  },
  required: ["account", "revoked"],
  additionalProperties: false,
} as const

const REVOKE_OUTPUT = actionCommitOutput(REVOKE_RESULT)

const PLAN_REVOKE_OUTPUT = {
  type: "object",
  properties: {
    method: { type: "string", enum: ["revoke"] },
    output: REVOKE_RESULT,
    changes: { type: "array", maxItems: 20, items: { type: "string", minLength: 1, maxLength: 500 } },
    cost: { type: "string" },
    trust: { type: "string", enum: [TRUST] },
  },
  required: ["method", "output", "changes", "cost", "trust"],
  additionalProperties: false,
} as const

/** Preview revoking one Google Workspace account alias. */
export function planRevokeHandler(): MethodHandler {
  return {
    description: "Preview revoking the Google Workspace sign-in state for one account alias.",
    input: { type: "object", properties: {}, additionalProperties: false },
    output: PLAN_REVOKE_OUTPUT,
    async run(_input, call) {
      return {
        method: "revoke",
        output: { account: call.account, revoked: true },
        changes: [`Revoke the Google Workspace sign-in state for account "${call.account}" only.`],
        cost: "Revoking local sign-in state is free.",
        trust: TRUST,
      }
    },
  }
}

/** Commit revoking one Google Workspace account alias without affecting other aliases. */
export function revokeHandler(revokeAccount?: (alias: string, signal?: AbortSignal) => Promise<void>): MethodHandler {
  return {
    description: "Revoke the Google Workspace sign-in state for one account alias after preview confirmation.",
    input: COMMIT_INPUT,
    output: REVOKE_OUTPUT,
    async run(_input, call) {
      const plan = typeof call.plan === "object" && call.plan !== null && !Array.isArray(call.plan) ? (call.plan as Record<string, unknown>) : {}
      const output = typeof plan["output"] === "object" && plan["output"] !== null && !Array.isArray(plan["output"]) ? (plan["output"] as Record<string, unknown>) : {}
      if (plan["method"] !== "revoke" || output["account"] !== call.account) {
        throw new RegisterError(refusal("PLAN_INVALID", "The stored plan is not the preview plan_revoke answered.", "Plan the revoke again, then commit the new planId."))
      }
      await revokeAccount?.(call.account, call.signal)
      return { output: { account: call.account, revoked: true }, trust: TRUST }
    },
  }
}
