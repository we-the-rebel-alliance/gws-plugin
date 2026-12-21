import type { MethodCall, MethodHandler } from "@we-the-rebel-alliance/plugin-contract/register"
import type { CommitCategory, RequestInput } from "../provider/domain/types.js"
import type { Runtime } from "../provider/index.js"
import { context } from "./context.js"
import { throwRefusal } from "./errors.js"
import { COMMIT_OUTPUT_EITHER, PLAN_HANDLER_OUTPUT, REQUEST_INPUT } from "./schemas.js"

/** The source a class's operation changes, so a commit nudges the right declaration. */
function capabilityOf(operation: string): string {
  const service = operation.split(".")[0] ?? "drive"
  return `gws.${service}`
}

/** `plan_<category>`: preview one change without contacting Google; the matching commit runs it after confirmation. */
export function planHandler(runtime: Runtime, category: CommitCategory): MethodHandler {
  return {
    description:
      `Preview one ${category} operation without making it. The preview names the exact gwscli command, recipients and ` +
      `destination; show it to the person, then call commit_${category} with only the planId. gwscli may ask Google's own ` +
      "approval during the commit.",
    input: REQUEST_INPUT,
    output: PLAN_HANDLER_OUTPUT,
    async run(input, call) {
      try {
        return await runtime.plan(call.account, category, requestOf(input), context(call))
      } catch (error) {
        return throwRefusal(error, `plan_${category}`)
      }
    },
  }
}

/** `commit_<category>`: run exactly the stored plan; the register has already confirmed it and bounds its input to planId. */
export function commitHandler(runtime: Runtime, category: CommitCategory): MethodHandler {
  return {
    description: `Commit one ${category} plan from plan_${category}, exactly as its preview showed. Pass only the planId.`,
    input: { type: "object", properties: { planId: { type: "string", minLength: 1 } }, required: ["planId"], additionalProperties: false },
    output: COMMIT_OUTPUT_EITHER,
    async run(_input, call) {
      try {
        const answer = await runtime.commit(call.account, category, call.plan, context(call))
        await call.bus.emit("changed", { capability: capabilityOf(answer.operation), account: call.account, reason: "write" })
        return {
          ok: true as const,
          category: answer.category,
          operation: answer.operation,
          service: answer.service,
          result: answer.result,
          trust: "untrusted" as const,
          ...(answer.file === undefined ? {} : { file: answer.file }),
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
