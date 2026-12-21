import type { MethodHandler } from "@we-the-rebel-alliance/plugin-contract/register"
import type { Runtime } from "../provider/index.js"
import { throwRefusal } from "./errors.js"
import { PROBE_INPUT, PROBE_OUTPUT } from "./schemas.js"

/** `probe`: whose the account is, without reading Workspace content. */
export function probeHandler(runtime: Runtime): MethodHandler {
  return {
    description: "Read the signed-in Google account's email identity for an account, without reading any Workspace content.",
    input: PROBE_INPUT,
    output: PROBE_OUTPUT,
    async run(input, call) {
      try {
        const source = (input as Record<string, unknown>)["source"]
        const answer = await runtime.probe(call.account, {
          sessionId: call.sessionID,
          agentId: call.agent,
          signal: call.signal,
          progress: (update) => void call.progress(update as unknown as Record<string, unknown>),
        })
        return {
          ...answer,
          ...(typeof source === "string" ? { source } : {}),
        }
      } catch (error) {
        return throwRefusal(error, "probe")
      }
    },
  }
}
