import type { MethodHandler } from "@we-the-rebel-alliance/plugin-contract/register"
import type { CommitCategory, RequestInput } from "../provider/domain/types.js"
import type { Runtime } from "../provider/index.js"
import { throwRefusal } from "./errors.js"
import { PLAN_HANDLER_OUTPUT, REQUEST_INPUT } from "./schemas.js"

/** `plan_<category>`: preview one change without contacting Google; the matching commit runs it after confirmation. */
export function planHandler(runtime: Runtime, category: CommitCategory): MethodHandler {
  return {
    description:
      `Preview one ${category} operation without making it. The preview names the exact gwscli command, recipients and destination; show it to the person, then call commit_${category} with only the planId. gwscli may ask Google's own approval during the commit.`,
    input: REQUEST_INPUT,
    output: PLAN_HANDLER_OUTPUT,
    async run(input, call) {
      try {
        const record = input as Record<string, unknown>
        const request = {
          operation: String(record["operation"] ?? ""),
          ...(record["input"] === undefined ? {} : { input: record["input"] as Record<string, unknown> }),
          ...(record["overwrite"] === undefined ? {} : { overwrite: Boolean(record["overwrite"]) }),
        } satisfies RequestInput
        return await runtime.plan(call.account, category, request, {
          sessionId: call.sessionID,
          agentId: call.agent,
          signal: call.signal,
          progress: (update) => void call.progress(update as unknown as Record<string, unknown>),
          ...(call.door === "rpc" ? { caller: "rpc" as const } : {}),
          traceparent: call.traceparent,
          ...(call.tracestate === undefined ? {} : { tracestate: call.tracestate }),
        })
      } catch (error) {
        return throwRefusal(error, `plan_${category}`)
      }
    },
  }
}
