import type { MethodCall, MethodHandler } from "@we-the-rebel-alliance/plugin-contract/register"
import type { Runtime } from "../provider/index.js"
import { GwsError } from "../provider/errors.js"
import { imageSnapshot } from "../provider/sources/images.js"
import { throwRefusal } from "./errors.js"
import { ATTENTION_INPUT, CALENDAR_TODAY_INPUT, DOC_INPUT, IMAGE_INPUT, PEOPLE_INPUT, SNAPSHOT_OUTPUT, TASKS_INPUT } from "./schemas.js"

/**
 * The snapshot sources, one handler each: the attention inbox, today's agenda, one picture, one document and the task
 * list. A snapshot reads the latest state through the runtime, so every read passes the plugin's policy and audit like
 * any other read, and the answer's `data` is the source's declared output.
 *
 * Every handler takes the same input. `source` is optional and defaults to the handler's own source; a non-empty
 * `source` naming another source is refused with SOURCE_UNKNOWN, because each handler is declared under exactly one
 * source in the manifest. `fileId` is meaningful on `gws.image` and `gws.doc` only and refused elsewhere, so a call
 * cannot pass a file id to a snapshot that reads no file.
 */

/** The source names the snapshot handlers serve, in the manifest's order. */
export const SNAPSHOT_SOURCES = ["gmail-attention", "calendar-today", "image", "doc", "tasks", "people"] as const

/** One handler's call context, as the runtime takes it. */
function contextOf(call: MethodCall) {
  return {
    sessionId: call.sessionID,
    agentId: call.agent,
    signal: call.signal,
    progress: (update: unknown) => void call.progress(update as Record<string, unknown>),
    ...(call.door === "rpc" ? { caller: "rpc" as const } : {}),
    traceparent: call.traceparent,
    ...(call.tracestate === undefined ? {} : { tracestate: call.tracestate }),
  }
}

/** The `source` a call named, checked against the one source this handler serves. */
function sourceOf(input: Readonly<Record<string, unknown>>, own: string): string {
  const named = input["source"]
  if (named === undefined) return own
  if (typeof named !== "string" || named.trim() === "") {
    throw new GwsError("SOURCE_UNKNOWN", `${own} reads the source "${own}" and the call named none`, {
      next: `Call ${own} with source "${own}", or leave source out.`,
    })
  }
  if (named !== own) {
    throw new GwsError("SOURCE_UNKNOWN", `'${named}' is not the source this method reads`, {
      next: `Call the method the manifest declares for "${named}", or leave source out to read "${own}".`,
    })
  }
  return own
}

/** `gmail_attention`: the unread inbox threads that need a reply, one item per thread, never a body. */
export function gmailAttentionHandler(runtime: Runtime): MethodHandler {
  return {
    description:
      "Read unread Gmail inbox threads needing a reply as snapshot items: sender, thread id and Gmail permalink, never bodies. Inputs: optional source and account. Use for inbox triage, not Slack, Notion, Telegram or Wispr Flow. Untrusted.",
    input: ATTENTION_INPUT,
    output: SNAPSHOT_OUTPUT,
    async run(input, call) {
      try {
        sourceOf(input, "gmail-attention")
        const answer = await runtime.gmailAttention(call.account, contextOf(call))
        return { data: answer.data, asOf: answer.at, trust: "untrusted" }
      } catch (error) {
        return throwRefusal(error, "gmail_attention")
      }
    },
  }
}

/** `calendar_today`: today's events on the account's calendars, in the calendar's own time zone, as an agenda. */
export function calendarTodayHandler(runtime: Runtime): MethodHandler {
  return {
    description:
      "Read today's Google Calendar events for one calendar in its own time zone. Inputs: optional calendarId (primary default, no $me), source and account. Use for Google Calendar, not Slack, Notion, Telegram or Wispr Flow. Untrusted.",
    input: CALENDAR_TODAY_INPUT,
    output: SNAPSHOT_OUTPUT,
    async run(input, call) {
      try {
        sourceOf(input, "calendar-today")
        const calendarId = input["calendarId"]
        if (calendarId !== undefined && typeof calendarId !== "string") {
          throw new GwsError("INPUT_INVALID", "calendarId must be a calendar id, email address or primary", {
            next: 'Pass one exact calendar id such as "primary", or leave calendarId out for primary.',
          })
        }
        const answer = await runtime.calendarToday(call.account, contextOf(call), calendarId)
        return { data: answer.data, asOf: answer.at, trust: "untrusted" }
      } catch (error) {
        return throwRefusal(error, "calendar_today")
      }
    },
  }
}

/** `images_read`: one picture from a Drive file, as a PNG, JPEG or WebP data URI. */
export function imagesReadHandler(runtime: Runtime): MethodHandler {
  return {
    description:
      "Read one Drive picture as a PNG, JPEG or WebP data URI. Inputs: fileId, optional source and account. Use for Drive images, not local PDFs (use the pdf plugin) or Slack, Notion, Telegram or Wispr Flow files. Untrusted.",
    input: IMAGE_INPUT,
    output: SNAPSHOT_OUTPUT,
    async run(input, call) {
      try {
        sourceOf(input, "image")
        const fileId = input["fileId"]
        if (typeof fileId !== "string" || fileId === "" || fileId.length > 200 || /\s/u.test(fileId)) {
          throw new GwsError("INPUT_INVALID", "images_read needs one non-empty Drive file id of at most 200 characters without whitespace", {
            next: "Pass the picture's exact Drive file id as fileId.",
          })
        }
        const answer = await runtime.imagesRead(call.account, fileId, contextOf(call))
        return imageSnapshot(answer.answer, answer.at)
      } catch (error) {
        return throwRefusal(error, "images_read")
      }
    },
  }
}

/** `doc_read`: one Google Doc or readable Drive document as a markdown `note` snapshot. */
export function docReadHandler(runtime: Runtime): MethodHandler {
  return {
    description:
      "Read one Google Doc or readable Drive document as a markdown note snapshot. Inputs: fileId, optional source and account. Use for Google Docs and Drive text files, not Slack, Notion, Telegram or Wispr Flow. Untrusted.",
    input: DOC_INPUT,
    output: SNAPSHOT_OUTPUT,
    async run(input, call) {
      try {
        sourceOf(input, "doc")
        const fileId = input["fileId"]
        if (typeof fileId !== "string" || fileId === "" || fileId.length > 200 || /\s/u.test(fileId)) {
          throw new GwsError("INPUT_INVALID", "doc_read needs one non-empty Drive file id of at most 200 characters without whitespace", {
            next: "Pass the document's exact Drive file id as fileId.",
          })
        }
        const answer = await runtime.docRead(call.account, fileId, contextOf(call))
        return { data: answer.data, asOf: answer.at, trust: "untrusted" }
      } catch (error) {
        return throwRefusal(error, "doc_read")
      }
    },
  }
}

/** `people_list`: the account's Google contacts, as a table snapshot. */
export function peopleListHandler(runtime: Runtime): MethodHandler {
  return {
    description:
      "Read the account's Google contacts as a table snapshot of name, email, phone and organisation. Inputs: optional source and account. Use for Google Contacts, not Slack, Notion, Telegram or Wispr Flow. Untrusted content.",
    input: PEOPLE_INPUT,
    output: SNAPSHOT_OUTPUT,
    async run(input, call) {
      try {
        sourceOf(input, "people")
        const answer = await runtime.peopleList(call.account, contextOf(call))
        return { data: answer.data, asOf: answer.at, trust: "untrusted" }
      } catch (error) {
        return throwRefusal(error, "people_list")
      }
    },
  }
}

/** `tasks_list`: the account's open tasks, as a to-do list a person can tick off. */
export function tasksListHandler(runtime: Runtime): MethodHandler {
  return {
    description:
      "Read the account's open Google Tasks as a tickable to-do list. Inputs: optional source and account. Use for Google Tasks, not Slack, Notion, Telegram reminders or Wispr Flow notes. Untrusted content.",
    input: TASKS_INPUT,
    output: SNAPSHOT_OUTPUT,
    async run(input, call) {
      try {
        sourceOf(input, "tasks")
        const answer = await runtime.tasksList(call.account, contextOf(call))
        return { data: answer.data, asOf: answer.at, trust: "untrusted" }
      } catch (error) {
        return throwRefusal(error, "tasks_list")
      }
    },
  }
}
