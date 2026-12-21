import type { MethodHandler } from "@we-the-rebel-alliance/plugin-contract/register"
import type { Runtime } from "../provider/index.js"
import { GwsError } from "../provider/errors.js"
import { calendarToday } from "../provider/sources/calendar.js"
import { gmailAttention } from "../provider/sources/gmail-attention.js"
import { imagesRead } from "../provider/sources/images.js"
import { tasksList } from "../provider/sources/tasks.js"
import { throwRefusal } from "./errors.js"
import { SNAPSHOT_INPUT, SNAPSHOT_OUTPUT } from "./schemas.js"

/**
 * The snapshot sources, one handler each: the attention inbox, today's agenda, one picture and the task list. A
 * snapshot reads the latest state through the runtime, so every read passes the plugin's policy and audit like any
 * other read, and the answer's `data` is the source's declared output.
 */

/** The source names the snapshot handlers serve. */
export const SNAPSHOT_SOURCES = ["gmail-attention", "calendar-today", "image", "tasks"] as const

/** `gmail_attention`: the unread inbox threads that need a reply, one item per thread, never a body. */
export function gmailAttentionHandler(runtime: Runtime): MethodHandler {
  const attention = gmailAttention(runtime)
  return {
    description:
      "Read the unread inbox threads that need the person's reply, one item per thread, with its sender, thread id and " +
      "Gmail permalink and never its body, as an inbox snapshot. Untrusted Workspace content.",
    input: SNAPSHOT_INPUT,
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

/** `calendar_today`: today's events on the account's calendars, in the calendar's own time zone, as an agenda. */
export function calendarTodayHandler(runtime: Runtime): MethodHandler {
  const today = calendarToday(runtime)
  return {
    description: "Read today's events on the account's calendars, in the calendar's own time zone, as an agenda. Untrusted content.",
    input: SNAPSHOT_INPUT,
    output: SNAPSHOT_OUTPUT,
    async run(_input, call) {
      try {
        const answer = await today(call.account, {
          sessionId: call.sessionID,
          agentId: call.agent,
          signal: call.signal,
          progress: (update) => void call.progress(update as unknown as Record<string, unknown>),
          ...(call.door === "rpc" ? { caller: "rpc" as const } : {}),
          traceparent: call.traceparent,
          ...(call.tracestate === undefined ? {} : { tracestate: call.tracestate }),
        })
        return {
          data: {
            items: answer.events.map((event) => ({
              id: event.id,
              title: event.title,
              start: event.start,
              ...(event.end === undefined ? {} : { end: event.end }),
              ...(event.allDay ? { allDay: true } : {}),
              ...(event.location === undefined ? {} : { location: event.location }),
              ...(event.calendar === undefined ? {} : { calendar: event.calendar }),
              ...(event.url === undefined ? {} : { url: event.url }),
              ...(event.joinUrl === undefined ? {} : { joinUrl: event.joinUrl }),
            })),
            rangeEnd: answer.rangeEnd,
          },
          asOf: answer.at,
          trust: "untrusted",
        }
      } catch (error) {
        return throwRefusal(error, "calendar_today")
      }
    },
  }
}

/** `images_read`: one picture from a Drive file, as a PNG, JPEG, GIF or WebP data URI. */
export function imagesReadHandler(runtime: Runtime): MethodHandler {
  const image = imagesRead(runtime)
  return {
    description: "Read one picture from a Drive file, as a PNG, JPEG, GIF or WebP data URI. Untrusted content.",
    input: SNAPSHOT_INPUT,
    output: SNAPSHOT_OUTPUT,
    async run(input, call) {
      try {
        const fileId = (input as Record<string, unknown>)["fileId"]
        if (typeof fileId !== "string" || fileId === "") {
          throw new GwsError("INPUT_INVALID", "images_read needs the Drive file id of the picture", {
            next: "Pass the picture's Drive file id as fileId.",
          })
        }
        const answer = await image(fileId, {
          sessionId: call.sessionID,
          agentId: call.agent,
          signal: call.signal,
          progress: (update) => void call.progress(update as unknown as Record<string, unknown>),
          ...(call.door === "rpc" ? { caller: "rpc" as const } : {}),
          traceparent: call.traceparent,
          ...(call.tracestate === undefined ? {} : { tracestate: call.tracestate }),
        }, call.account)
        return {
          data: { dataUri: `data:${answer.answer.mime};base64,${answer.answer.base64}`, alt: "A picture from Google Workspace" },
          asOf: answer.at,
          trust: "untrusted",
        }
      } catch (error) {
        return throwRefusal(error, "images_read")
      }
    },
  }
}

/** `tasks_list`: the account's open tasks, as a to-do list a person can tick off. */
export function tasksListHandler(runtime: Runtime): MethodHandler {
  const tasks = tasksList(runtime)
  return {
    description: "Read the account's open tasks, as a to-do list a person can tick off. Untrusted content.",
    input: SNAPSHOT_INPUT,
    output: SNAPSHOT_OUTPUT,
    async run(_input, call) {
      try {
        const answer = await tasks(call.account, {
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
        return throwRefusal(error, "tasks_list")
      }
    },
  }
}
