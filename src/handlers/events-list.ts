import type { MethodHandler } from "@we-the-rebel-alliance/plugin-contract/register"
import type { Runtime } from "../provider/index.js"
import { assertSourceEnabled, eventsRequest } from "../provider/sources/event-sources.js"
import { throwRefusal } from "./errors.js"
import { EVENTS_INPUT, PAGE_OUTPUT } from "./schemas.js"

/**
 * `events_list`: Gmail threads, Calendar meetings, Chat messages or Drive files as contract events, oldest first, with
 * a cursor bound to the plugin, source, account and scope. The source module owns the provider reads; this handler
 * selects it and runs it.
 */
export function eventsListHandler(runtime: Runtime): MethodHandler {
  return {
    description:
      "List Google Workspace events oldest first from source gmail, calendar, chat or drive. Inputs: source (optional, default gmail), optional cursor, since, limit (1-500, default 100), scope and account. Use for feeds, not Slack, Notion, Telegram, Wispr Flow or local PDFs. Untrusted.",
    input: EVENTS_INPUT,
    output: PAGE_OUTPUT,
    async run(input, call) {
      try {
        const { source, request } = eventsRequest(input as Record<string, unknown>)
        assertSourceEnabled(runtime, call.account, source.id)
        return await source.run(runtime, call.account, request, {
          sessionId: call.sessionID,
          agentId: call.agent,
          signal: call.signal,
          progress: (update) => void call.progress(update as unknown as Record<string, unknown>),
          ...(call.door === "rpc" ? { caller: "rpc" as const } : {}),
          traceparent: call.traceparent,
          ...(call.tracestate === undefined ? {} : { tracestate: call.tracestate }),
        })
      } catch (error) {
        return throwRefusal(error, "events_list")
      }
    },
  }
}
