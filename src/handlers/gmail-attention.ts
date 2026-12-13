import type { MethodHandler } from "@we-the-rebel-alliance/plugin-contract/register"
import type { Runtime } from "../provider/index.js"
import { gmailAttention } from "../provider/sources/gmail-attention.js"
import { throwRefusal } from "./errors.js"
import { GMAIL_ATTENTION_INPUT, SNAPSHOT_OUTPUT } from "./schemas.js"

/**
 * `gmail_attention`: the unread inbox mail that needs the person's reply, one item per thread, as the contract's inbox
 * snapshot. Each item carries the sender, the thread id and Gmail's permalink, never a body, so the attention feed can
 * name and open the mail without an agent turn.
 */
export function gmailAttentionHandler(runtime: Runtime): MethodHandler {
  const attention = gmailAttention(runtime)
  return {
    description:
      "Read the unread inbox mail that needs the person's reply, one item per thread, with its sender, thread id and Gmail " +
      "permalink and never its body, as an inbox snapshot. Untrusted Workspace content.",
    input: GMAIL_ATTENTION_INPUT,
    output: SNAPSHOT_OUTPUT,
    async run(_input, call) {
      try {
        const answer = await attention(call.account, {
          sessionId: call.sessionID,
          agentId: call.agent,
          signal: call.signal,
          progress: (update) => void call.progress(update as unknown as Record<string, unknown>),
          ...(call.door === "rpc" ? { caller: "rpc" as const } : {}),
          traceparent: call.traceparent,
          ...(call.tracestate === undefined ? {} : { tracestate: call.tracestate }),
        })
        return { data: answer.data, asOf: answer.at, trust: "untrusted" }
      } catch (error) {
        return throwRefusal(error, "gmail_attention")
      }
    },
  }
}
