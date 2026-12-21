import type { CallContext } from "./accounts.js"
import type { Runtime } from "./index.js"
import { GwsError } from "./errors.js"
import { recordOf } from "./domain/text.js"

/**
 * The typed actions besides mail, as one small plan-then-commit module: each action previews the exact gwscli
 * operation it will run, with the person's own words in the preview, and its commit plans and commits through the
 * runtime, so every typed action inherits the plugin's policy, recipient rules, audit, and Google's own human approval.
 *
 * A preview never contacts Google: it checks the input and answers what the person confirms. The commit reads the
 * operation from the plan the preview stored, never from the commit's own input, so a plan cannot be widened after a
 * person confirmed it.
 */

/** One typed action: its operation, the class it runs as, and the preview and commit methods it belongs to. */
export interface TypedAction {
  readonly id: string
  readonly operation: string
  readonly category: "write" | "send" | "share" | "delete" | "local"
  /** The words a person reads on the confirm, built from the input. */
  describe(input: Readonly<Record<string, unknown>>): string
  /** The flags the preview passes through, checked as gwscli flags by the runtime. */
  flags(input: Readonly<Record<string, unknown>>): Record<string, unknown>
  /** The recipients or people a preview names, when the action reaches someone. */
  reaches?(input: Readonly<Record<string, unknown>>): { id: string }[]
}

/** One action's preview answer. */
export interface TypedPreview {
  readonly method: string
  readonly output: Record<string, unknown>
  readonly reaches?: { id: string }[]
  readonly changes: string[]
  readonly cost: string
  readonly trust: "untrusted"
  readonly action: { readonly id: string; readonly operation: string; readonly category: string; readonly flags: Record<string, unknown> }
}

/** A stored plan's private data, checked. */
export function typedPlanOf(plan: unknown, method: string): { id: string; operation: string; category: string; flags: Record<string, unknown> } {
  const stored = recordOf(plan)
  if (stored["method"] !== method) {
    throw new GwsError("PLAN_INVALID", `the stored plan is not the preview ${method} answered`, {
      next: "Plan the action again, then commit the new planId.",
    })
  }
  const action = recordOf(stored["action"])
  const id = typeof action["id"] === "string" ? action["id"] : ""
  const operation = typeof action["operation"] === "string" ? action["operation"] : ""
  const category = typeof action["category"] === "string" ? action["category"] : ""
  const flags = recordOf(action["flags"])
  if (id === "" || operation === "" || category === "") {
    throw new GwsError("PLAN_INVALID", "the stored plan carries no action to run", { next: "Plan the action again, then commit the new planId." })
  }
  return { id, operation, category, flags }
}

/** `gws.calendar.rsvp`: answer an invitation, which notifies the organiser. */
export const CALENDAR_RSVP: TypedAction = {
  id: "gws.calendar.rsvp",
  operation: "calendar.respond_to_event",
  category: "send",
  describe: (input) => `Answer the invitation ${String(input["eventId"] ?? "")} with "${String(input["responseStatus"] ?? "")}".`,
  flags: (input) => ({
    eventId: input["eventId"],
    responseStatus: input["responseStatus"],
    ...(input["calendarId"] === undefined ? {} : { calendarId: input["calendarId"] }),
    ...(input["responseComment"] === undefined ? {} : { responseComment: input["responseComment"] }),
  }),
  reaches: () => [{ id: "the organiser" }],
}

/** `gws.calendar.event-create`: create an event on a calendar. */
export const CALENDAR_EVENT_CREATE: TypedAction = {
  id: "gws.calendar.event-create",
  operation: "calendar.create_event",
  category: "send",
  describe: (input) => `Create the event "${String(input["summary"] ?? "")}" from ${String(input["startTime"] ?? "")} to ${String(input["endTime"] ?? "")}.`,
  flags: (input) => ({
    summary: input["summary"],
    startTime: input["startTime"],
    endTime: input["endTime"],
    ...(input["calendarId"] === undefined ? {} : { calendarId: input["calendarId"] }),
    ...(input["location"] === undefined ? {} : { location: input["location"] }),
    ...(input["description"] === undefined ? {} : { description: input["description"] }),
    ...(input["attendeeEmails"] === undefined ? {} : { attendeeEmails: input["attendeeEmails"] }),
    ...(input["attendees"] === undefined ? {} : { attendees: input["attendees"] }),
    ...(input["timeZone"] === undefined ? {} : { timeZone: input["timeZone"] }),
    ...(input["addGoogleMeetUrl"] === undefined ? {} : { addGoogleMeetUrl: input["addGoogleMeetUrl"] }),
    ...(input["allDay"] === undefined ? {} : { allDay: input["allDay"] }),
  }),
  reaches: (input) => recipientsOf(input["attendeeEmails"] ?? input["attendees"]),
}

/** `gws.calendar.event-update`: change an event, which notifies its guests. */
export const CALENDAR_EVENT_UPDATE: TypedAction = {
  id: "gws.calendar.event-update",
  operation: "calendar.update_event",
  category: "send",
  describe: (input) => `Change the event ${String(input["eventId"] ?? "")}${input["summary"] === undefined ? "" : `, now "${String(input["summary"])}"`}.`,
  flags: (input) => ({
    eventId: input["eventId"],
    ...(input["calendarId"] === undefined ? {} : { calendarId: input["calendarId"] }),
    ...(input["summary"] === undefined ? {} : { summary: input["summary"] }),
    ...(input["startTime"] === undefined ? {} : { startTime: input["startTime"] }),
    ...(input["endTime"] === undefined ? {} : { endTime: input["endTime"] }),
    ...(input["location"] === undefined ? {} : { location: input["location"] }),
    ...(input["description"] === undefined ? {} : { description: input["description"] }),
    ...(input["addedAttendeeEmails"] === undefined ? {} : { addedAttendeeEmails: input["addedAttendeeEmails"] }),
    ...(input["removedAttendeeEmails"] === undefined ? {} : { removedAttendeeEmails: input["removedAttendeeEmails"] }),
    ...(input["timeZone"] === undefined ? {} : { timeZone: input["timeZone"] }),
  }),
  reaches: (input) => recipientsOf(input["addedAttendeeEmails"]),
}

/** `gws.calendar.event-delete`: delete an event, which notifies its guests. */
export const CALENDAR_EVENT_DELETE: TypedAction = {
  id: "gws.calendar.event-delete",
  operation: "calendar.delete_event",
  category: "delete",
  describe: (input) => `Delete the event ${String(input["eventId"] ?? "")}.`,
  flags: (input) => ({
    eventId: input["eventId"],
    ...(input["calendarId"] === undefined ? {} : { calendarId: input["calendarId"] }),
  }),
}

/** `gws.chat.send`: send a Chat message. */
export const CHAT_SEND: TypedAction = {
  id: "gws.chat.send",
  operation: "chat.send_message",
  category: "send",
  describe: (input) => `Send a message to the Chat conversation ${String(input["conversationId"] ?? "")}.`,
  flags: (input) => ({
    conversationId: input["conversationId"],
    messageText: input["messageText"],
    ...(input["threadId"] === undefined ? {} : { threadId: input["threadId"] }),
  }),
  reaches: () => [{ id: "the Chat conversation" }],
}

/** `gws.chat.react`: add a reaction to a Chat message. */
export const CHAT_REACT: TypedAction = {
  id: "gws.chat.react",
  operation: "chat.add_reaction",
  category: "send",
  describe: (input) => `React to the Chat message ${String(input["messageId"] ?? "")} with ${String(input["emoji"] ?? "")}.`,
  flags: (input) => ({ messageId: input["messageId"], emoji: input["emoji"] }),
  reaches: () => [{ id: "the Chat conversation" }],
}

/** `gws.chat.mark-read`: mark conversations or threads read. */
export const CHAT_MARK_READ: TypedAction = {
  id: "gws.chat.mark-read",
  operation: "chat.mark_as_read",
  category: "write",
  describe: (input) => `Mark ${countOf(input["conversationIds"] ?? input["threadIds"])} Chat conversation(s) read.`,
  flags: (input) => ({
    ...(input["conversationIds"] === undefined ? {} : { conversationIds: input["conversationIds"] }),
    ...(input["threadIds"] === undefined ? {} : { threadIds: input["threadIds"] }),
  }),
}

/** `gws.tasks.create`: add a task. */
export const TASKS_CREATE: TypedAction = {
  id: "gws.tasks.create",
  operation: "tasks.create_task",
  category: "write",
  describe: (input) => `Add the task "${String(input["title"] ?? "")}".`,
  flags: (input) => ({
    ...(input["title"] === undefined ? {} : { title: input["title"] }),
    ...(input["description"] === undefined ? {} : { description: input["description"] }),
    ...(input["taskListId"] === undefined ? {} : { taskListId: input["taskListId"] }),
    ...(input["deadlineDate"] === undefined ? {} : { deadlineDate: input["deadlineDate"] }),
    ...(input["scheduledDate"] === undefined ? {} : { scheduledDate: input["scheduledDate"] }),
  }),
}

/** `gws.tasks.complete`: complete a task. */
export const TASKS_COMPLETE: TypedAction = {
  id: "gws.tasks.complete",
  operation: "tasks.complete_task",
  category: "write",
  describe: (input) => `Complete the task ${String(input["taskId"] ?? "")}.`,
  flags: (input) => ({ taskId: input["taskId"] }),
}

/** `gws.tasks.delete`: delete a task. */
export const TASKS_DELETE: TypedAction = {
  id: "gws.tasks.delete",
  operation: "tasks.delete_task",
  category: "delete",
  describe: (input) => `Delete the task ${String(input["taskId"] ?? "")}.`,
  flags: (input) => ({
    taskId: input["taskId"],
    ...(input["deleteSeries"] === undefined ? {} : { deleteSeries: input["deleteSeries"] }),
  }),
}

/** `gws.mail.send`: send a new message. */
export const MAIL_SEND: TypedAction = {
  id: "gws.mail.send",
  operation: "gmail.send_message",
  category: "send",
  describe: (input) => `Send "${String(input["subject"] ?? "(no subject)")}" to ${countOf(input["to"])} recipient(s).`,
  flags: (input) => ({
    to: input["to"],
    subject: input["subject"],
    ...(input["body"] === undefined ? {} : { body: input["body"] }),
    ...(input["cc"] === undefined ? {} : { cc: input["cc"] }),
    ...(input["bcc"] === undefined ? {} : { bcc: input["bcc"] }),
    ...(input["htmlBody"] === undefined ? {} : { htmlBody: input["htmlBody"] }),
  }),
  reaches: (input) => [...recipientsOf(input["to"]), ...recipientsOf(input["cc"]), ...recipientsOf(input["bcc"])],
}

/** `gws.mail.forward`: forward one message. */
export const MAIL_FORWARD: TypedAction = {
  id: "gws.mail.forward",
  operation: "gmail.forward",
  category: "send",
  describe: (input) => `Forward the message ${String(input["messageId"] ?? "")} to ${countOf(input["to"])} recipient(s).`,
  flags: (input) => ({
    messageId: input["messageId"],
    to: input["to"],
    ...(input["cc"] === undefined ? {} : { cc: input["cc"] }),
    ...(input["bcc"] === undefined ? {} : { bcc: input["bcc"] }),
    ...(input["forwardText"] === undefined ? {} : { forwardText: input["forwardText"] }),
  }),
  reaches: (input) => [...recipientsOf(input["to"]), ...recipientsOf(input["cc"]), ...recipientsOf(input["bcc"])],
}

/** `gws.mail.draft`: save a draft. */
export const MAIL_DRAFT: TypedAction = {
  id: "gws.mail.draft",
  operation: "gmail.create_draft",
  category: "write",
  describe: (input) => `Save a draft titled "${String(input["subject"] ?? "(no subject)")}".`,
  flags: (input) => ({
    ...(input["to"] === undefined ? {} : { to: input["to"] }),
    ...(input["subject"] === undefined ? {} : { subject: input["subject"] }),
    ...(input["body"] === undefined ? {} : { body: input["body"] }),
    ...(input["cc"] === undefined ? {} : { cc: input["cc"] }),
    ...(input["bcc"] === undefined ? {} : { bcc: input["bcc"] }),
    ...(input["replyToMessageId"] === undefined ? {} : { replyToMessageId: input["replyToMessageId"] }),
  }),
  reaches: (input) => [...recipientsOf(input["to"]), ...recipientsOf(input["cc"]), ...recipientsOf(input["bcc"])],
}

/** `gws.mail.label`: apply one Gmail label to a thread. */
export const MAIL_LABEL: TypedAction = {
  id: "gws.mail.label",
  operation: "gmail.label_thread",
  category: "write",
  describe: (input) => `Label the thread ${String(input["threadId"] ?? "")} with ${countOf(input["labelIds"])} label(s).`,
  flags: (input) => ({ threadId: input["threadId"], labelIds: input["labelIds"] }),
}

/** `gws.mail.trash`: move a thread to the trash. */
export const MAIL_TRASH: TypedAction = {
  id: "gws.mail.trash",
  operation: "gmail.trash_thread",
  category: "delete",
  describe: (input) => `Move the thread ${String(input["threadId"] ?? "")} to the trash.`,
  flags: (input) => ({ threadId: input["threadId"] }),
}

/** `gws.drive.share`: share a Drive file with a person. */
export const DRIVE_SHARE: TypedAction = {
  id: "gws.drive.share",
  operation: "drive.share_file",
  category: "share",
  describe: (input) => `Share the Drive file ${String(input["fileId"] ?? "")} with ${String(input["emailAddress"] ?? "a link")} as ${String(input["role"] ?? "")}.`,
  flags: (input) => ({
    fileId: input["fileId"],
    role: input["role"],
    ...(input["emailAddress"] === undefined ? {} : { emailAddress: input["emailAddress"] }),
    ...(input["permissionId"] === undefined ? {} : { permissionId: input["permissionId"] }),
    ...(input["chatSpaceId"] === undefined ? {} : { chatSpaceId: input["chatSpaceId"] }),
    ...(input["expirationTime"] === undefined ? {} : { expirationTime: input["expirationTime"] }),
  }),
  reaches: (input) => recipientsOf(input["emailAddress"]),
}

/** `gws.drive.comment`: reply to a Drive comment. */
export const DRIVE_COMMENT: TypedAction = {
  id: "gws.drive.comment",
  operation: "drive.add_comment_reply",
  category: "send",
  describe: (input) => `Reply to the comment ${String(input["commentId"] ?? "")} on the Drive file ${String(input["fileId"] ?? "")}.`,
  flags: (input) => ({ commentId: input["commentId"], fileId: input["fileId"], replyContent: input["replyContent"] }),
  reaches: () => [{ id: "the comment's audience" }],
}

/** `gws.drive.trash`: move a Drive file to the trash. */
export const DRIVE_TRASH: TypedAction = {
  id: "gws.drive.trash",
  operation: "drive.trash_file",
  category: "delete",
  describe: (input) => `Move the Drive file ${String(input["fileId"] ?? "")} to the trash.`,
  flags: (input) => ({ fileId: input["fileId"] }),
}

/** `gws.docs.update`: apply a batch of requests to a Google Doc. */
export const DOCS_UPDATE: TypedAction = {
  id: "gws.docs.update",
  operation: "docs.update_doc",
  category: "write",
  describe: (input) => `Apply ${countOf(input["requests"])} change(s) to the Google Doc ${String(input["documentId"] ?? "")}.`,
  flags: (input) => ({
    documentId: input["documentId"],
    ...(input["requests"] === undefined ? {} : { requests: input["requests"] }),
    ...(input["writeControl"] === undefined ? {} : { writeControl: input["writeControl"] }),
  }),
}

/** `gws.sheets.append`: append rows to a Google Sheet. */
export const SHEETS_APPEND: TypedAction = {
  id: "gws.sheets.append",
  operation: "sheets.append_values",
  category: "write",
  describe: (input) => `Append ${countOf(input["values"])} row(s) to ${String(input["spreadsheetId"] ?? "")} at ${String(input["range"] ?? "")}.`,
  flags: (input) => ({ spreadsheetId: input["spreadsheetId"], range: input["range"], values: input["values"] }),
}

/** One typed action's preview, and its commit through the runtime's plan and commit. */
export class TypedRunner {
  constructor(private readonly runtime: Pick<Runtime, "plan" | "commit">) {}

  async preview(action: TypedAction, method: string, input: Readonly<Record<string, unknown>>): Promise<TypedPreview> {
    const flags = action.flags(input)
    const changes = [action.describe(input)]
    const reaches = action.reaches?.(input)
    return {
      method,
      output: { action: action.id, operation: action.operation, category: action.category },
      ...(reaches === undefined || reaches.length === 0 ? {} : { reaches: reaches.slice(0, 20) }),
      changes,
      cost: "Counts against your Google Cloud project's Google Workspace quotas; gwscli itself has no separate tool charge.",
      trust: "untrusted",
      action: { id: action.id, operation: action.operation, category: action.category, flags },
    }
  }

  async commit(account: string, plan: unknown, method: string, ctx: CallContext): Promise<{ output: Record<string, unknown>; capability: string }> {
    const stored = typedPlanOf(plan, method)
    const category = stored.category
    if (category !== "write" && category !== "send" && category !== "share" && category !== "delete") {
      throw new GwsError("PLAN_INVALID", `the stored plan's class ${category} is not one this action commits`, {
        next: "Plan the action again, then commit the new planId.",
      })
    }
    const planned = await this.runtime.plan(account, category, { operation: stored.operation, input: stored.flags }, ctx)
    const answer = await this.runtime.commit(account, category, planned, ctx)
    return {
      output: { action: stored.id, operation: stored.operation, category, result: answer.result },
      capability: `gws.${stored.operation.split(".")[0] ?? "drive"}`,
    }
  }
}

/** The recipients in one recipient flag: an address, or a list of them. */
export function recipientsOf(value: unknown): { id: string }[] {
  const items = typeof value === "string" ? [value] : Array.isArray(value) ? value : []
  return items
    .filter((item): item is string => typeof item === "string")
    .flatMap((item) => [...item.matchAll(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/gu)].map((match) => ({ id: match[0].toLowerCase() })))
}

/** How many items one flag names, for a person-facing sentence. */
function countOf(value: unknown): number {
  if (typeof value === "string") return 1
  return Array.isArray(value) ? value.length : 0
}
