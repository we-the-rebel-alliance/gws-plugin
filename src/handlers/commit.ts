import type { MethodCall, MethodHandler } from "@we-the-rebel-alliance/plugin-contract/register"
import type { CommitCategory, RequestInput } from "../provider/domain/types.js"
import type { Runtime } from "../provider/index.js"
import { context } from "./context.js"
import { throwRefusal } from "./errors.js"
import { ACTION_COMMIT_OUTPUT, PLAN_OUTPUT, REQUEST_INPUT } from "./schemas.js"

/**
 * The declared source each gwscli service changes, so a commit nudges the right declaration: a Docs, Sheets or Slides
 * change is a change to Drive, and the manifest declares those services against `gws.drive`.
 */
const CAPABILITIES: Readonly<Record<string, string>> = {
  docs: "gws.drive",
  sheets: "gws.drive",
  slides: "gws.drive",
}

/** The source a class's operation changes, so a commit nudges the right declaration. */
function capabilityOf(operation: string): string {
  const service = operation.split(".")[0] ?? "drive"
  return CAPABILITIES[service] ?? `gws.${service}`
}

/** `plan_<category>`: preview one change without contacting Google; the matching commit runs it after confirmation. */
export function planHandler(runtime: Runtime, category: CommitCategory): MethodHandler {
  const inputs = category === "export" ? "operation, input flags with absolute destinationPath, optional overwrite" : "operation, input flags"
  return {
    description:
      `Preview one Google Workspace ${category} operation without running gwscli. Inputs: ${inputs}; optional account. Show preview, then call commit_${category} with planId. For Google Workspace only, not Slack, Notion, Telegram or local PDFs.`,
    input: REQUEST_INPUT,
    output: PLAN_OUTPUT,
    async run(input, call) {
      try {
        return await runtime.plan(call.account, category, requestOf(input), context(call))
      } catch (error) {
        return throwRefusal(error, `plan_${category}`)
      }
    },
  }
}

/**
 * `commit_<category>`: run exactly the stored plan; the register has already confirmed it and bounds its input to
 * planId. The answer is the contract's one commit envelope, `{ output, trust }`, whose `output` is the same shape the
 * preview answered, so `act` checks both against the action's declared schema.
 */
export function commitHandler(runtime: Runtime, category: CommitCategory): MethodHandler {
  return {
    description: `Commit one ${category} plan from plan_${category} exactly as previewed. Inputs: planId only; account comes from the plan. Use for Google Workspace ${category} actions, not Slack, Notion, Telegram or local PDFs.`,
    input: { type: "object", properties: { planId: { type: "string", minLength: 1 } }, required: ["planId"], additionalProperties: false },
    output: ACTION_COMMIT_OUTPUT,
    async run(input, call) {
      try {
        const reference = typeof input["planId"] === "string" ? input["planId"] : undefined
        const answer = await runtime.commit(call.account, category, call.plan, context(call), reference === undefined ? {} : { reference })
        await call.bus.emit("changed", { capability: capabilityOf(answer.operation), account: call.account, reason: "write" })
        return {
          output: {
            operation: answer.operation,
            category: answer.category,
            service: answer.service,
            result: answer.result,
            ...(answer.file === undefined ? {} : { file: answer.file }),
          },
          trust: "untrusted" as const,
        }
      } catch (error) {
        return throwRefusal(error, `commit_${category}`)
      }
    },
  }
}

/** The request a read, plan or preview builds from a handler's input. */
export function requestOf(input: Readonly<Record<string, unknown>>): RequestInput {
  return {
    operation: String(input["operation"] ?? ""),
    ...(input["input"] === undefined ? {} : { input: input["input"] as Record<string, unknown> }),
    ...(input["overwrite"] === undefined ? {} : { overwrite: Boolean(input["overwrite"]) }),
  }
}

/** A handler call's context, so a commit and a preview audit the same way. */
export type { MethodCall }
