import type { MethodCall } from "@we-the-rebel-alliance/plugin-contract/register"
import type { CallContext } from "../provider/accounts.js"

/** A handler's call as the runtime's context: the session, the agent, cancellation, progress and the RPC audit mark. */
export function context(call: MethodCall): CallContext {
  return {
    sessionId: call.sessionID,
    agentId: call.agent,
    signal: call.signal,
    progress: (update) => void call.progress(update as unknown as Record<string, unknown>),
    ...(call.door === "rpc" ? { caller: "rpc" as const } : {}),
    traceparent: call.traceparent,
    ...(call.tracestate === undefined ? {} : { tracestate: call.tracestate }),
  }
}
