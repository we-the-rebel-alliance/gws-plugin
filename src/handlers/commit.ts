import type { MethodHandler } from "@we-the-rebel-alliance/plugin-contract/register"
import type { CommitCategory } from "../provider/domain/types.js"
import type { Runtime } from "../provider/index.js"
import { throwRefusal } from "./errors.js"
import { COMMIT_OUTPUT } from "./schemas.js"

/** `commit_<category>`: run exactly the stored plan; the register has already confirmed it and bounds its input to planId. */
export function commitHandler(runtime: Runtime, category: CommitCategory): MethodHandler {
  return {
    description: `Commit one ${category} plan from plan_${category}, exactly as its preview showed. Pass only the planId.`,
    input: { type: "object", properties: { planId: { type: "string", minLength: 1 } }, required: ["planId"], additionalProperties: false },
    output: COMMIT_OUTPUT,
    async run(_input, call) {
      try {
        const answer = await runtime.commit(call.account, category, call.plan, {
          sessionId: call.sessionID,
          agentId: call.agent,
          signal: call.signal,
          progress: (update) => void call.progress(update as unknown as Record<string, unknown>),
          ...(call.door === "rpc" ? { caller: "rpc" as const } : {}),
          traceparent: call.traceparent,
          ...(call.tracestate === undefined ? {} : { tracestate: call.tracestate }),
        })
        await call.bus.emit("changed", { capability: `gws.${answer.service}`, account: call.account, reason: "write" })
        return answer
      } catch (error) {
        return throwRefusal(error, `commit_${category}`)
      }
    },
  }
}
