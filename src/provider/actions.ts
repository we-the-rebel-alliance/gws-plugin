import type { CallContext } from "./accounts.js"
import type { Runtime } from "./index.js"
import type { CommitCategory } from "./domain/types.js"
import { GwsError, markNothingWritten } from "./errors.js"
import { calendarUpdateDetails, knownZone } from "./domain/calendar.js"
import { instantOfDateTime, isCalendarDay } from "./domain/instant.js"
import {
  CHANGE_MAX,
  MAX_CHANGES,
  MAX_REACHES,
  REACH_ID_MAX,
  docsUpdateDetails,
  driveShareDescription,
  hasControlChar,
  labeledMailReaches,
  parseMailboxes,
  recipientGroupLines,
  recordOf,
  secretKindsOf,
  slidesUpdateDetails,
  textPreviewLines,
} from "./domain/text.js"
import { assertPlanBudget } from "./operations.js"

/**
 * The typed actions besides mail, as one small plan-then-commit module: each action previews the exact gwscli
 * operation it will run, with the person's own words in the preview, and its commit plans and commits through the
 * runtime, so every typed action inherits the plugin's policy, recipient rules, audit, and Google's own human approval.
 *
 * A preview goes through `runtime.plan`, so it enforces everything a plan does: the service is enabled and visible, the
 * operation resolves, every flag is a gwscli flag, and the plugin's policy and recipient rules decide before a person
 * is asked to confirm. Nothing is written: only a commit runs. The commit re-plans the operation from the plan the
 * preview stored, never from the commit's own input, so a plan cannot be widened after a person confirmed it.
 */

/** One preview enrichment returned by reading the target resource before confirming. */
interface PreparedPreview {
  readonly changes?: string[]
  readonly reaches?: { id: string; label?: string }[]
  readonly output?: Record<string, unknown>
}

/** One typed action: its operation, the class it runs as, and the preview and commit methods it belongs to. */
export interface TypedAction {
  readonly id: string
  readonly operation: string
  readonly category: CommitCategory
  /** The words a person reads on the confirm, built from the input. */
  describe(input: Readonly<Record<string, unknown>>): string
  /** Optional extra preview sentences (such as recipient groups, text snippets or request summaries). */
  extraChanges?(input: Readonly<Record<string, unknown>>): string[]
  /** Optional extra fields carried in `output` (such as full mail or comment text). */
  extraOutput?(input: Readonly<Record<string, unknown>>): Record<string, unknown>
  /** Optional read-only step to inspect target state (such as Calendar guests) before showing the preview. */
  prepare?(runtime: Pick<Runtime, "read">, account: string, flags: Readonly<Record<string, unknown>>, ctx: CallContext): Promise<PreparedPreview>
  /** The flags the preview passes through, checked as gwscli flags by the runtime. */
  flags(input: Readonly<Record<string, unknown>>): Record<string, unknown>
  /** The recipients or people a preview names, when the action reaches someone. */
  reaches?(input: Readonly<Record<string, unknown>>): { id: string; label?: string }[]
}

/** What one typed action's preview and commit answer inside `output`. */
interface TypedOutput {
  readonly account: string
  readonly action: string
  readonly operation: string
  readonly category: CommitCategory
  readonly [key: string]: unknown
}

/** One action's preview answer: the contract's plan fields, and the private action its commit re-plans. */
interface TypedPreview {
  readonly method: string
  readonly output: TypedOutput
  readonly reaches?: { id: string; label?: string }[]
  readonly changes: string[]
  readonly cost: string
  readonly trust: "untrusted"
  readonly action: {
    readonly id: string
    readonly operation: string
    readonly category: CommitCategory
    readonly account: string
    readonly flags: Record<string, unknown>
    readonly ownerId?: string
  }
}

/** Read a Calendar event's non-self guest emails so update/delete previews disclose whom Google mails. */
async function readCalendarGuests(
  runtime: Pick<Runtime, "read">,
  account: string,
  flags: Readonly<Record<string, unknown>>,
  ctx: CallContext,
  mode: "update" | "delete",
): Promise<PreparedPreview> {
  const eventId = typeof flags["eventId"] === "string" ? flags["eventId"] : ""
  const calendarId = typeof flags["calendarId"] === "string" ? flags["calendarId"] : undefined
  const level = typeof flags["notificationLevel"] === "string" ? flags["notificationLevel"] : "ALL"
  if (level.toUpperCase() === "NONE") {
    return { changes: ["No guests will be mailed (notificationLevel NONE)."] }
  }
  if (eventId === "") {
    return { changes: [`Google's default mails all event guests (notificationLevel ${level}); event id is missing.`] }
  }
  try {
    const answer = await runtime.read(
      account,
      { operation: "calendar.get_event", input: { eventId, ...(calendarId === undefined ? {} : { calendarId }) } },
      ctx,
    )
    const event = recordOf(answer.data)
    if (typeof event["id"] !== "string") throw new Error("no readable event")
    const attendees = Array.isArray(event["attendees"]) ? event["attendees"] : []
    const guests: string[] = []
    for (const entry of attendees) {
      const attendee = recordOf(entry)
      if (attendee["self"] === true) continue
      const email = typeof attendee["email"] === "string" ? attendee["email"].trim() : ""
      if (email !== "" && !guests.includes(email)) guests.push(email)
    }
    if (guests.length === 0) {
      return { changes: ["No other guests are on this event."] }
    }
    const label = mode === "update" ? "existing guest(s)" : "guest(s)"
    const room = Math.max(0, MAX_REACHES - recipientsOf(flags["addedAttendeeEmails"]).length)
    const overflow = guests.length > room ? `; first ${room} listed in reaches` : ""
    return {
      changes: [`Google will mail ${guests.length} ${label} (notificationLevel ${level})${overflow}.`],
      reaches: guests.slice(0, room).map((id) => ({ id, label: "guest" })),
    }
  } catch {
    return { changes: [`Google's default mails all event guests (notificationLevel ${level}); existing guests could not be read.`] }
  }
}

/** A stored plan's private data, checked. */
function typedPlanOf(plan: unknown, method: string): { id: string; operation: string; category: string; account: string; flags: Record<string, unknown>; ownerId?: string } {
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
  const account = typeof action["account"] === "string" ? action["account"] : ""
  const flags = recordOf(action["flags"])
  const rawOwnerId = action["ownerId"]
  if (rawOwnerId !== undefined && (typeof rawOwnerId !== "string" || !rawOwnerId.startsWith("mailto:") || rawOwnerId.length > 320 || /\s/u.test(rawOwnerId))) {
    throw new GwsError("PLAN_INVALID", "the stored plan carries an invalid owner binding", {
      next: "Plan the action again, then commit the new planId.",
    })
  }
  if (id === "" || operation === "" || category === "" || account === "") {
    throw new GwsError("PLAN_INVALID", "the stored plan carries no action to run", { next: "Plan the action again, then commit the new planId." })
  }
  return { id, operation, category, account, flags, ...(rawOwnerId === undefined ? {} : { ownerId: rawOwnerId }) }
}

function isAbortError(error: unknown, ctx: CallContext): boolean {
  return (
    ctx.signal?.aborted === true ||
    (error instanceof Error && error.name === "AbortError") ||
    GwsError.from(error)?.code === "CANCELLED"
  )
}

/** Read a Calendar event's organiser email so RSVP and propose-time previews disclose whom Google notifies. */
async function readCalendarOrganizer(
  runtime: Pick<Runtime, "read">,
  account: string,
  flags: Readonly<Record<string, unknown>>,
  ctx: CallContext,
): Promise<PreparedPreview> {
  const eventId = typeof flags["eventId"] === "string" ? flags["eventId"] : ""
  const calendarId = typeof flags["calendarId"] === "string" ? flags["calendarId"] : undefined
  if (eventId === "") {
    return {
      changes: ["Google will notify the event organiser; event id is missing."],
      reaches: [{ id: "the organiser" }],
    }
  }
  try {
    const answer = await runtime.read(
      account,
      { operation: "calendar.get_event", input: { eventId, ...(calendarId === undefined ? {} : { calendarId }) } },
      ctx,
    )
    const event = recordOf(answer.data)
    if (event["id"] === eventId) {
      const organizer = recordOf(event["organizer"])
      const rawEmail = typeof organizer["email"] === "string" ? organizer["email"].trim() : ""
      if (rawEmail !== "" && rawEmail.length <= REACH_ID_MAX && !hasControlChar(rawEmail) && secretKindsOf(rawEmail).length === 0) {
        const parsed = parseMailboxes(rawEmail)
        if (!parsed.unresolved && parsed.mailboxes.length === 1) {
          const email = parsed.mailboxes[0]!.address
          if (email.length <= REACH_ID_MAX) {
            const self = organizer["self"] === true
            return {
              changes: [self ? `You are the organiser (${email}).` : `Google will notify the organiser (${email}).`],
              reaches: [{ id: email, label: "organiser" }],
            }
          }
        }
      }
    }
  } catch (error) {
    if (isAbortError(error, ctx)) throw error
    // Fall back to the generic organiser label when the event cannot be read beforehand.
  }
  return {
    changes: ["Google will notify the event organiser; organiser email could not be read."],
    reaches: [{ id: "the organiser" }],
  }
}

/** Compose the comment string for a comment-based Calendar time proposal without silently truncating. */
function proposedTimeComment(input: Readonly<Record<string, unknown>>): string {
  const rawStart = input["startTime"]
  const rawEnd = input["endTime"]
  const rawZone = input["timeZone"]
  const rawNote = input["note"]
  if (typeof rawStart !== "string" || typeof rawEnd !== "string" || hasControlChar(rawStart) || hasControlChar(rawEnd)) {
    throw new GwsError("INPUT_INVALID", "proposed startTime and endTime must be non-empty ISO dates or date-times without control characters", {
      next: "Pass a valid startTime and endTime (for example 2026-12-29T10:00:00Z), then preview again.",
    })
  }
  if (rawZone !== undefined && (typeof rawZone !== "string" || hasControlChar(rawZone))) {
    throw new GwsError("INPUT_INVALID", "proposed timeZone must be a valid IANA time zone without control characters", {
      next: "Pass a valid IANA time zone such as Europe/London or UTC, or omit timeZone.",
    })
  }
  if (rawNote !== undefined && (typeof rawNote !== "string" || hasControlChar(rawNote))) {
    throw new GwsError("INPUT_INVALID", "proposed time note must be a string without control characters or line breaks", {
      next: "Write the note on a single line without control characters, then preview again.",
    })
  }
  const startTime = rawStart.trim()
  const endTime = rawEnd.trim()
  const timeZone = rawZone === undefined ? "" : rawZone.trim()
  const note = rawNote === undefined ? "" : rawNote.trim()
  if (rawZone !== undefined && timeZone === "") {
    throw new GwsError("INPUT_INVALID", "proposed timeZone must be a valid IANA time zone", {
      next: "Pass a valid IANA time zone such as Europe/London or UTC, or omit timeZone.",
    })
  }
  if (startTime === "" || endTime === "") {
    throw new GwsError("INPUT_INVALID", "proposed startTime and endTime must be non-empty ISO dates or date-times without control characters", {
      next: "Pass a valid startTime and endTime (for example 2026-12-29T10:00:00Z), then preview again.",
    })
  }
  const startDay = isCalendarDay(startTime)
  const endDay = isCalendarDay(endTime)
  const startInstant = startDay ? undefined : instantOfDateTime(startTime)
  const endInstant = endDay ? undefined : instantOfDateTime(endTime)
  if ((startDay && !endDay) || (!startDay && endDay)) {
    throw new GwsError("INPUT_INVALID", "proposed startTime and endTime must both be dates or both be zoned date-times", {
      next: "Pass both values in the same format, then preview again.",
    })
  }
  if (startDay && endDay) {
    if (endTime < startTime) {
      throw new GwsError("INPUT_INVALID", "proposed endTime must not precede startTime", {
        next: "Pass an endTime on or after startTime, then preview again.",
      })
    }
  } else if (startInstant === undefined || endInstant === undefined) {
    throw new GwsError("INPUT_INVALID", "proposed startTime and endTime must be valid RFC 3339 date-times with an explicit zone, or calendar dates", {
      next: "Pass valid values (for example 2026-12-29T10:00:00Z and 2026-12-29T10:30:00Z), then preview again.",
    })
  } else if (endInstant <= startInstant) {
    throw new GwsError("INPUT_INVALID", "proposed endTime must be after startTime", {
      next: "Pass an endTime later than startTime, then preview again.",
    })
  }
  if (timeZone !== "" && !knownZone(timeZone)) {
    throw new GwsError("INPUT_INVALID", "proposed timeZone must be a valid IANA time zone", {
      next: "Pass a valid IANA time zone such as Europe/London or UTC, or omit timeZone.",
    })
  }
  const zonePart = timeZone === "" ? "" : ` (${timeZone})`
  const notePart = note === "" ? "" : `. ${note}`
  const comment = `Proposed new time: ${startTime} to ${endTime}${zonePart}${notePart}`
  if (comment.length > 1_000) {
    throw new GwsError("INPUT_INVALID", "proposed time comment exceeds 1,000 characters", {
      next: "Shorten the note or proposed time fields, then preview again.",
    })
  }
  return comment
}

/** `gws.calendar.rsvp`: answer an invitation, which notifies the organiser. */
export const CALENDAR_RSVP: TypedAction = {
  id: "gws.calendar.rsvp",
  operation: "calendar.respond_to_event",
  category: "send",
  describe: (input) => `Answer the invitation ${String(input["eventId"] ?? "")} with "${String(input["responseStatus"] ?? "")}".`,
  extraChanges: (input) => textPreviewLines("Comment", input["responseComment"]),
  extraOutput: (input) => (typeof input["responseComment"] === "string" && input["responseComment"] !== "" ? { responseComment: input["responseComment"] } : {}),
  flags: (input) => ({
    eventId: input["eventId"],
    responseStatus: input["responseStatus"],
    ...(input["calendarId"] === undefined ? {} : { calendarId: input["calendarId"] }),
    ...(input["responseComment"] === undefined ? {} : { responseComment: input["responseComment"] }),
  }),
  prepare: (runtime, account, flags, ctx) => readCalendarOrganizer(runtime, account, flags, ctx),
}

/** `gws.calendar.propose-time`: answer an invitation with a proposed-time comment sent to the organiser. */
export const CALENDAR_PROPOSE_TIME: TypedAction = {
  id: "gws.calendar.propose-time",
  operation: "calendar.respond_to_event",
  category: "send",
  describe: (input) =>
    `Propose another time for invitation ${String(input["eventId"] ?? "")} by answering "${String(input["responseStatus"] ?? "tentative")}" with a comment (this does not move the event).`,
  extraChanges: (input) => textPreviewLines("Comment", input["responseComment"]),
  extraOutput: (input) => ({
    responseStatus: input["responseStatus"] === "declined" ? "declined" : "tentative",
    ...(typeof input["responseComment"] === "string" && input["responseComment"] !== "" ? { responseComment: input["responseComment"] } : {}),
  }),
  flags: (input) => {
    const rawStatus = input["responseStatus"]
    if (rawStatus !== undefined && rawStatus !== "tentative" && rawStatus !== "declined") {
      throw new GwsError("INPUT_INVALID", 'proposed time responseStatus must be "tentative" or "declined"', {
        next: 'Pass "tentative" or "declined" (or omit responseStatus for "tentative"), then preview again.',
      })
    }
    return {
      eventId: input["eventId"],
      responseStatus: rawStatus === "declined" ? "declined" : "tentative",
      ...(input["calendarId"] === undefined ? {} : { calendarId: input["calendarId"] }),
      responseComment: proposedTimeComment(input),
    }
  },
  prepare: (runtime, account, flags, ctx) => readCalendarOrganizer(runtime, account, flags, ctx),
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
  // Both attendee flags can be supplied, and gwscli invites both: the preview names everyone either one reaches.
  reaches: (input) => [...recipientsOf(input["attendeeEmails"]), ...recipientsOf(input["attendees"])],
}

/** `gws.calendar.event-update`: change an event, which notifies its guests. */
export const CALENDAR_EVENT_UPDATE: TypedAction = {
  id: "gws.calendar.event-update",
  operation: "calendar.update_event",
  category: "send",
  describe: (input) => calendarUpdateDetails(input).join(" "),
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
  prepare: (runtime, account, flags, ctx) => readCalendarGuests(runtime, account, flags, ctx, "update"),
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
  prepare: (runtime, account, flags, ctx) => readCalendarGuests(runtime, account, flags, ctx, "delete"),
}

/** `gws.chat.send`: send a Chat message. */
export const CHAT_SEND: TypedAction = {
  id: "gws.chat.send",
  operation: "chat.send_message",
  category: "send",
  describe: (input) =>
    `Send the Chat message "${String(input["messageText"] ?? "")}" to the Chat conversation ${String(input["conversationId"] ?? "")}${
      input["threadId"] === undefined ? "" : ` in thread ${String(input["threadId"])}`
    }.`,
  flags: (input) => ({
    conversationId: input["conversationId"],
    messageText: input["messageText"],
    ...(input["threadId"] === undefined ? {} : { threadId: input["threadId"] }),
  }),
  reaches: (input) => [{ id: String(input["conversationId"] ?? "") }],
}

/** `gws.chat.react`: add a reaction to a Chat message. */
export const CHAT_REACT: TypedAction = {
  id: "gws.chat.react",
  operation: "chat.add_reaction",
  category: "send",
  describe: (input) => `React to the Chat message ${String(input["messageId"] ?? "")} with ${String(input["emoji"] ?? "")}.`,
  flags: (input) => ({ messageId: input["messageId"], emoji: input["emoji"] }),
  reaches: (input) => [{ id: String(input["messageId"] ?? "") }],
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
  describe: (input) =>
    `Delete the task ${String(input["taskId"] ?? "")}${input["deleteSeries"] === true ? " and the whole recurring series (Google cannot restore a deleted series)" : ""}.`,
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
  extraChanges: (input) => [...recipientGroupLines(input), ...textPreviewLines("Body", input["body"]), ...textPreviewLines("HTML body", input["htmlBody"])],
  extraOutput: (input) => ({
    ...(input["subject"] === undefined ? {} : { subject: input["subject"] }),
    ...(input["to"] === undefined ? {} : { to: input["to"] }),
    ...(input["cc"] === undefined ? {} : { cc: input["cc"] }),
    ...(input["bcc"] === undefined ? {} : { bcc: input["bcc"] }),
    ...(input["body"] === undefined ? {} : { body: input["body"] }),
    ...(input["htmlBody"] === undefined ? {} : { htmlBody: input["htmlBody"] }),
  }),
  flags: (input) => ({
    to: input["to"],
    subject: input["subject"],
    ...(input["body"] === undefined ? {} : { body: input["body"] }),
    ...(input["cc"] === undefined ? {} : { cc: input["cc"] }),
    ...(input["bcc"] === undefined ? {} : { bcc: input["bcc"] }),
    ...(input["htmlBody"] === undefined ? {} : { htmlBody: input["htmlBody"] }),
  }),
  reaches: (input) => labeledMailReaches(input),
}

/** `gws.mail.forward`: forward one message. */
export const MAIL_FORWARD: TypedAction = {
  id: "gws.mail.forward",
  operation: "gmail.forward",
  category: "send",
  describe: (input) => `Forward the message ${String(input["messageId"] ?? "")} to ${countOf(input["to"])} recipient(s).`,
  extraChanges: (input) => [...recipientGroupLines(input), ...textPreviewLines("Forward note", input["forwardText"])],
  extraOutput: (input) => ({
    ...(input["messageId"] === undefined ? {} : { messageId: input["messageId"] }),
    ...(input["to"] === undefined ? {} : { to: input["to"] }),
    ...(input["cc"] === undefined ? {} : { cc: input["cc"] }),
    ...(input["bcc"] === undefined ? {} : { bcc: input["bcc"] }),
    ...(input["forwardText"] === undefined ? {} : { forwardText: input["forwardText"] }),
  }),
  flags: (input) => ({
    messageId: input["messageId"],
    to: input["to"],
    ...(input["cc"] === undefined ? {} : { cc: input["cc"] }),
    ...(input["bcc"] === undefined ? {} : { bcc: input["bcc"] }),
    ...(input["forwardText"] === undefined ? {} : { forwardText: input["forwardText"] }),
  }),
  reaches: (input) => labeledMailReaches(input),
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

/** `gws.drive.share`: share a Drive file with a person, link or Chat space. */
export const DRIVE_SHARE: TypedAction = {
  id: "gws.drive.share",
  operation: "drive.share_file",
  category: "share",
  describe: (input) => driveShareDescription(input).summary,
  flags: (input) => ({
    fileId: input["fileId"],
    role: input["role"],
    ...(input["emailAddress"] === undefined ? {} : { emailAddress: input["emailAddress"] }),
    ...(input["permissionId"] === undefined ? {} : { permissionId: input["permissionId"] }),
    ...(input["chatSpaceId"] === undefined ? {} : { chatSpaceId: input["chatSpaceId"] }),
    ...(input["expirationTime"] === undefined ? {} : { expirationTime: input["expirationTime"] }),
  }),
  reaches: (input) => driveShareDescription(input).reaches,
}

/** `gws.drive.comment`: reply to a Drive comment. */
export const DRIVE_COMMENT: TypedAction = {
  id: "gws.drive.comment",
  operation: "drive.add_comment_reply",
  category: "send",
  describe: (input) => `Reply to the comment ${String(input["commentId"] ?? "")} on the Drive file ${String(input["fileId"] ?? "")}.`,
  extraChanges: (input) => textPreviewLines("Comment", input["replyContent"]),
  extraOutput: (input) => ({
    commentId: input["commentId"],
    fileId: input["fileId"],
    replyContent: input["replyContent"],
  }),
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
  extraChanges: (input) => docsUpdateDetails(input["requests"]),
  flags: (input) => ({
    documentId: input["documentId"],
    ...(input["requests"] === undefined ? {} : { requests: input["requests"] }),
    ...(input["writeControl"] === undefined ? {} : { writeControl: input["writeControl"] }),
  }),
}

/** `gws.slides.update`: apply a batch of requests to a Google Slides presentation. */
export const SLIDES_UPDATE: TypedAction = {
  id: "gws.slides.update",
  operation: "slides.update_presentation",
  category: "write",
  describe: (input) => `Apply ${countOf(input["requests"])} change(s) to the Google Slides presentation ${String(input["presentationId"] ?? "")}.`,
  extraChanges: (input) => slidesUpdateDetails(input["requests"]),
  flags: (input) => ({
    presentationId: input["presentationId"],
    ...(input["requests"] === undefined ? {} : { requests: input["requests"] }),
    ...(input["writeControl"] === undefined ? {} : { writeControl: input["writeControl"] }),
  }),
}

/** `gws.sheets.append`: append rows to a Google Sheet. */
export const SHEETS_APPEND: TypedAction = {
  id: "gws.sheets.append",
  operation: "sheets.append_values",
  category: "write",
  describe: (input) =>
    `Append ${countOf(input["values"])} row(s) to ${String(input["spreadsheetId"] ?? "")} at ${String(input["range"] ?? "")}: ${JSON.stringify(input["values"])}.`,
  flags: (input) => ({ spreadsheetId: input["spreadsheetId"], range: input["range"], values: input["values"] }),
}

/** A refusal to show one preview because the contract's single confirm screen cannot carry it exactly. */
function previewTooLarge(method: string, what: string): GwsError {
  return new GwsError("INPUT_INVALID", `${method} cannot show ${what} exactly on one confirm screen`, {
    next: "Shorten the text or list, then preview again.",
  })
}

/** The changes inside the contract's bounds without cutting, dropping or repeating any of them. */
function exactChanges(method: string, sentences: readonly string[]): string[] {
  const seen = new Set<string>()
  const kept: string[] = []
  for (const sentence of sentences) {
    if (sentence.trim() === "") continue
    if (seen.has(sentence)) continue
    if (sentence.length > CHANGE_MAX) throw previewTooLarge(method, "every change")
    if (kept.length >= MAX_CHANGES) throw previewTooLarge(method, "every change")
    seen.add(sentence)
    kept.push(sentence)
  }
  return kept
}

/** The parties inside the contract's bounds without cutting or dropping any of them, preserving the first label for each id. */
function exactReaches(method: string, ...groups: readonly { id: string; label?: string }[][]): { id: string; label?: string }[] {
  const seen = new Set<string>()
  const kept: { id: string; label?: string }[] = []
  for (const party of groups.flat()) {
    if (party.id.trim() === "") continue
    if (party.id.length > REACH_ID_MAX) throw previewTooLarge(method, "every recipient or target")
    if (seen.has(party.id)) continue
    if (kept.length >= MAX_REACHES) throw previewTooLarge(method, "every recipient or target")
    seen.add(party.id)
    kept.push(party.label === undefined ? { id: party.id } : { id: party.id, label: party.label })
  }
  return kept
}

/**
 * One typed action's preview, and its commit through the runtime's plan and commit. The preview runs `runtime.plan`,
 * so the service, the operation, every flag and the plugin's policy and recipient rules are checked before a person is
 * asked to confirm, and the confirm sentence and parties are the plan's plus the action's own.
 */
export class TypedRunner {
  constructor(private readonly runtime: Pick<Runtime, "read" | "plan" | "commit"> & Partial<Pick<Runtime, "ownerOf">>) {}

  async preview(action: TypedAction, method: string, input: Readonly<Record<string, unknown>>, account: string, ctx: CallContext): Promise<TypedPreview> {
    const flags = action.flags(input)
    const planned = await this.runtime.plan(account, action.category, { operation: action.operation, input: flags }, ctx)
    // Describe and list only the normalized flags the runtime accepted and stored for the commit, never raw input.
    const privatePlan = recordOf((planned as { private?: unknown }).private)
    const normalized = privatePlan["input"] !== undefined ? recordOf(privatePlan["input"]) : flags
    const rawOwnerId = privatePlan["ownerId"]
    const ownerId =
      typeof rawOwnerId === "string" && rawOwnerId.startsWith("mailto:") && rawOwnerId.length <= 320 && !/\s/u.test(rawOwnerId)
        ? rawOwnerId
        : undefined
    const prepared = action.prepare ? await action.prepare(this.runtime, account, normalized, ctx) : undefined
    const preparedActive = (prepared?.changes?.length ?? 0) > 0
    const organizerResolved = prepared?.reaches?.some((party) => party.label === "organiser" && party.id !== "the organiser") === true
    const extraChanges = action.extraChanges?.(normalized) ?? []
    const extraSet = new Set(extraChanges)
    const plannedChanges = planned.changes.filter((line) => {
      if (preparedActive && (line.startsWith("Google's default mails all event guests") || line.startsWith("No guests will be mailed"))) return false
      if (organizerResolved && line.startsWith("Recipients unknown: responding to an event notifies the organiser")) return false
      if (line.includes("; full text redacted in output): ") && extraSet.has(line.replace("; full text redacted in output): ", "; full text in output): "))) return false
      return true
    })
    const changes = exactChanges(method, [
      action.describe(normalized),
      ...extraChanges,
      ...(prepared?.changes ?? []),
      ...plannedChanges,
    ])
    const reaches = exactReaches(method, action.reaches?.(normalized) ?? [], prepared?.reaches ?? [], planned.reaches ?? [])
    const answer: TypedPreview = {
      method,
      output: {
        account,
        action: action.id,
        operation: action.operation,
        category: action.category,
        ...(action.extraOutput?.(normalized) ?? {}),
        ...(prepared?.output ?? {}),
      },
      ...(reaches.length === 0 ? {} : { reaches }),
      changes,
      cost: planned.cost,
      trust: "untrusted",
      action: {
        id: action.id,
        operation: action.operation,
        category: action.category,
        account,
        flags: normalized,
        ...(ownerId === undefined ? {} : { ownerId }),
      },
    }
    // The action's own flags travel inside the plan, so a large multi-byte input is refused here rather than crashing
    // the register's plan store after a person has already been shown a confirm.
    assertPlanBudget(answer, method)
    return answer
  }

  async commit(account: string, plan: unknown, method: string, ctx: CallContext, reference?: string): Promise<{ output: Record<string, unknown>; capability: string }> {
    let dispatched = false
    try {
      const stored = typedPlanOf(plan, method)
      if (stored.account !== account) {
        throw new GwsError("PLAN_INVALID", `the stored plan was made for account '${stored.account}', not '${account}'`, {
          next: "Plan the action again for this account, then commit the new planId.",
        })
      }
      const output = recordOf(recordOf(plan)["output"])
      if (output["account"] !== account || output["action"] !== stored.id) {
        throw new GwsError("PLAN_INVALID", "the stored plan's answer is not this action's preview", {
          next: "Plan the action again, then commit the new planId.",
        })
      }
      const category = stored.category
      if (category !== "write" && category !== "send" && category !== "share" && category !== "delete") {
        throw new GwsError("PLAN_INVALID", `the stored plan's class ${category} is not one this action commits`, {
          next: "Plan the action again, then commit the new planId.",
        })
      }
      if (stored.ownerId !== undefined && this.runtime.ownerOf !== undefined) {
        const current = await this.runtime.ownerOf(account, ctx)
        if (current?.id !== stored.ownerId) {
          throw new GwsError("ACCOUNT_MISMATCH", `the signed-in owner of account '${account}' changed since this plan was made`, {
            next: "Plan the action again for the currently signed-in account.",
          })
        }
      }
      const planned = await this.runtime.plan(account, category, { operation: stored.operation, input: stored.flags }, ctx)
      if (stored.ownerId !== undefined) {
        const replannedOwnerId = recordOf((planned as { private?: unknown }).private)["ownerId"]
        if (replannedOwnerId !== stored.ownerId) {
          throw new GwsError("ACCOUNT_MISMATCH", `the signed-in owner of account '${account}' changed since this plan was made`, {
            next: "Plan the action again for the currently signed-in account.",
          })
        }
      }
      dispatched = true
      const answer = await this.runtime.commit(account, category, planned, ctx, reference === undefined ? {} : { reference })
      return {
        output: { account, action: stored.id, operation: stored.operation, category, result: answer.result },
        capability: `gws.${stored.operation.split(".")[0] ?? "drive"}`,
      }
    } catch (error) {
      throw dispatched ? error : markNothingWritten(error)
    }
  }
}

/** The recipients in one recipient flag, parsed as whole mailboxes; ambiguous input refuses rather than clipping. */
export function recipientsOf(value: unknown): { id: string }[] {
  if (value === undefined || value === null) return []
  const parsed = parseMailboxes(value)
  if (parsed.unresolved) {
    throw new GwsError("INPUT_INVALID", "a recipient flag names a mailbox that could not be parsed exactly", {
      next: "Pass each recipient as one unambiguous mailbox, including quoted local parts in full, then preview again.",
    })
  }
  return parsed.mailboxes.map((mailbox) => ({ id: mailbox.address }))
}

/** How many items one flag names, for a person-facing sentence. */
function countOf(value: unknown): number {
  if (typeof value === "string") return 1
  return Array.isArray(value) ? value.length : 0
}
