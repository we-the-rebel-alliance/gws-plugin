import type { MethodHandler } from "@we-the-rebel-alliance/plugin-contract/register"
import type { Runtime } from "../provider/index.js"
import { GwsError } from "../provider/errors.js"
import { EVENT_SOURCES } from "../provider/sources/event-sources.js"
import { throwRefusal } from "./errors.js"
import { PROBE_INPUT, PROBE_OUTPUT } from "./schemas.js"
import { SNAPSHOT_SOURCES } from "./snapshots.js"

/**
 * The source names `probe` serves: every declared events source and every declared snapshot source. `probe` reads the
 * signed-in owner of the account in the source's descriptor, so a name outside the declarations is SOURCE_UNKNOWN.
 */
const PROBE_SOURCES: readonly string[] = [...EVENT_SOURCES, ...SNAPSHOT_SOURCES]

/** `probe`: whose the account is, without reading Workspace content. */
export function probeHandler(runtime: Runtime): MethodHandler {
  return {
    description:
      "Read the signed-in Google account's email identity and granted scopes without Workspace content. Inputs: source (optional) and optional account. Use for GWS owner, not Slack, Notion, Telegram or Wispr Flow profiles.",
    input: PROBE_INPUT,
    output: PROBE_OUTPUT,
    async run(input, call) {
      try {
        const named = input["source"]
        if (named !== undefined) {
          if (typeof named !== "string" || !PROBE_SOURCES.includes(named)) {
            const known = PROBE_SOURCES.map((id) => `"${id}"`).join(", ")
            throw new GwsError("SOURCE_UNKNOWN", `'${String(named)}' is not a source this plugin declares`, {
              next: `Pass one of ${known}, or leave source out.`,
            })
          }
        }
        const answer = await runtime.probe(call.account, {
          sessionId: call.sessionID,
          agentId: call.agent,
          signal: call.signal,
          progress: (update) => void call.progress(update as unknown as Record<string, unknown>),
        })
        return {
          ...answer,
          ...(typeof named === "string" ? { source: named } : {}),
        }
      } catch (error) {
        return throwRefusal(error, "probe")
      }
    },
  }
}
