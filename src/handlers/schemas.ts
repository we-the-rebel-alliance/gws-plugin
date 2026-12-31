import type { JsonSchema } from "@we-the-rebel-alliance/plugin-contract/manifest"
import { STATUS_SCHEMA } from "@we-the-rebel-alliance/plugin-contract/accounts"
import { PROBE_SCHEMA } from "@we-the-rebel-alliance/plugin-contract/events"

const CATEGORIES = ["read", "write", "send", "share", "delete", "export"] as const
const COMMIT_CATEGORIES = ["write", "send", "share", "delete", "export"] as const

export const STATUS_OUTPUT = STATUS_SCHEMA
export const PROBE_OUTPUT = PROBE_SCHEMA

/** A property's title, from its name: `maxItems` becomes `Max items`. */
function titleOf(name: string): string {
  const spaced = name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").trim()
  return spaced.charAt(0).toUpperCase() + spaced.slice(1)
}

/**
 * Every object property in `schema` carries a `title`, at every depth, so an app renders a form label for each. An
 * existing title is kept; a property without one takes its name. A title is not a description: the descriptions the
 * schemas already carry stay as they are.
 */
function withTitles(schema: JsonSchema): JsonSchema {
  const visit = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(visit)
    if (typeof value !== "object" || value === null) return value
    const node = value as Record<string, unknown>
    const out: Record<string, unknown> = {}
    for (const [key, child] of Object.entries(node)) {
      if (key !== "properties" || typeof child !== "object" || child === null || Array.isArray(child)) {
        out[key] = visit(child)
        continue
      }
      const properties: Record<string, unknown> = {}
      for (const [name, property] of Object.entries(child as Record<string, unknown>)) {
        const visited = visit(property)
        const record = typeof visited === "object" && visited !== null && !Array.isArray(visited) ? (visited as Record<string, unknown>) : undefined
        properties[name] = record !== undefined && record["title"] === undefined ? { ...record, title: titleOf(name) } : visited
      }
      out[key] = properties
    }
    return out
  }
  return visit(schema) as JsonSchema
}

/** The request every read, plan and action preview sends: one gwscli operation and its flags. */
export const REQUEST_INPUT: JsonSchema = withTitles({
  type: "object",
  properties: {
    operation: {
      type: "string",
      minLength: 1,
      maxLength: 200,
      pattern: "^[a-z][a-z0-9-]*(?:\\.[a-z][a-z0-9_-]*)+$",
      description: "A gwscli service command id from catalog, such as gmail.search_threads or drive.create_file.",
    },
    input: {
      type: "object",
      propertyNames: { type: "string" },
      additionalProperties: {},
      description: "Flags for the gwscli command; call schema for the exact flag names and types.",
    },
    overwrite: {
      type: "boolean",
      description: "Export only: true replaces an existing destination file after the preview.",
    },
  },
  required: ["operation"],
  additionalProperties: false,
})

export const READ_INPUT = REQUEST_INPUT

export const READ_OUTPUT: JsonSchema = {
  type: "object",
  properties: {
    ok: { const: true },
    account: { type: "string", minLength: 1 },
    operation: { type: "string", minLength: 1 },
    service: { type: "string", minLength: 1 },
    data: { description: "Parsed JSON from gwscli, or its plain text output." },
    trust: { const: "untrusted" },
  },
  required: ["ok", "account", "operation", "service", "data", "trust"],
  additionalProperties: false,
}

export const CATALOG_INPUT: JsonSchema = withTitles({
  type: "object",
  properties: {
    query: { type: "string", maxLength: 200, description: "Words matched against operation ids and descriptions." },
    service: { type: "string", minLength: 1, description: "Limit to one service such as gmail, drive or calendar." },
    category: { type: "string", enum: [...CATEGORIES], description: "Limit to one effective operation class; input-dependent commands appear under each available class." },
    limit: { type: "integer", minimum: 1, maximum: 200, description: "Maximum entries; default 50." },
  },
  additionalProperties: false,
})

const CATEGORY_PATHS_SCHEMA: JsonSchema = {
  type: "array",
  description: "Every operation class this command can take, with the condition for each input-dependent path and its plan and commit tools.",
  items: {
    type: "object",
    properties: {
      category: { type: "string", enum: [...CATEGORIES] },
      condition: { type: "string" },
      planTool: { type: "string" },
      commitTool: { type: "string" },
    },
    required: ["category"],
    additionalProperties: false,
  },
}

export const CATALOG_OUTPUT: JsonSchema = {
  type: "object",
  properties: {
    entries: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: { type: "string", minLength: 1 },
          service: { type: "string", minLength: 1 },
          tool: { type: "string", minLength: 1 },
          category: { type: "string", enum: [...CATEGORIES] },
          description: { type: "string" },
          flags: { type: "array", items: { type: "string" } },
          planTool: { type: "string" },
          commitTool: { type: "string" },
          paths: CATEGORY_PATHS_SCHEMA,
        },
        required: ["id", "service", "tool", "category", "description", "flags", "paths"],
        additionalProperties: false,
      },
    },
    total: { type: "integer", minimum: 0 },
    relaxed: { const: true },
  },
  required: ["entries", "total"],
  additionalProperties: false,
}

export const SCHEMA_INPUT: JsonSchema = withTitles({
  type: "object",
  properties: {
    operation: { type: "string", minLength: 1, maxLength: 200, description: "A gwscli command id from catalog." },
  },
  required: ["operation"],
  additionalProperties: false,
})

export const SCHEMA_OUTPUT: JsonSchema = {
  type: "object",
  properties: {
    ok: { const: true },
    account: { type: "string", minLength: 1 },
    operation: { type: "string", minLength: 1 },
    service: { type: "string", minLength: 1 },
    category: { type: "string", enum: [...CATEGORIES] },
    paths: CATEGORY_PATHS_SCHEMA,
    flags: {
      type: "array",
      items: {
        type: "object",
        properties: {
          name: { type: "string", minLength: 1 },
          type: { type: "string", minLength: 1 },
          required: { type: "boolean" },
        },
        required: ["name", "type"],
        additionalProperties: false,
      },
    },
    scopes: { type: "array", items: { type: "string" } },
    help: { type: "string" },
    outputSchema: { description: "Parsed gwscli --schema output, or its text." },
    trust: { const: "untrusted" },
  },
  required: ["ok", "account", "operation", "service", "category", "paths", "flags", "scopes", "help", "outputSchema", "trust"],
  additionalProperties: false,
}

/** `probe`'s input: the source whose descriptor it reads, when the caller names one. */
export const PROBE_INPUT: JsonSchema = withTitles({
  type: "object",
  properties: { source: { type: "string", description: "A declared source name: gmail, gmail-attention, calendar, calendar-today, image, doc, chat, drive, tasks or people." } },
  additionalProperties: false,
})

/** The events_list input: the contract's own schema, so a page, a cursor and a scope read as the contract defines them. */
export const EVENTS_INPUT: JsonSchema = withTitles({
  type: "object",
  properties: {
    source: { type: "string", description: "The events source to list: gmail, calendar, chat or drive." },
    cursor: { type: "string", description: "The cursor a previous page answered; absent for the first page." },
    since: { type: "string", description: "Read events at or after this time: an ISO date-time, or an offset such as -7d." },
    limit: { type: "integer", minimum: 1, maximum: 500, description: "The most events one page carries; 100 by default." },
    scope: { type: "object", description: "The exact scope the source declares: a Gmail query and order, a list of calendars, or a Drive query." },
  },
  additionalProperties: false,
})

/** The events_list answer: the contract's page, whose own schema the register checks. */
export const PAGE_OUTPUT: JsonSchema = { type: "object", additionalProperties: true }

/** A plan handler's answer, which the register replaces with the contract's plan shape and the minted planId. */
export const PLAN_OUTPUT: JsonSchema = { type: "object", additionalProperties: true }

export const REVOKE_PLAN_OUTPUT: JsonSchema = {
  type: "object",
  properties: {
    method: { const: "commit_revoke" },
    output: {
      type: "object",
      properties: {
        account: { type: "string", minLength: 1 },
        revoked: { const: true },
      },
      required: ["account", "revoked"],
      additionalProperties: false,
    },
    changes: { type: "array", items: { type: "string", minLength: 1, maxLength: 500 } },
    cost: { type: "string" },
    trust: { const: "untrusted" },
  },
  required: ["method", "output", "changes", "cost", "trust"],
  additionalProperties: false,
}

/** The revoke action's `output`: the account whose local sign-in state was revoked. */
export const REVOKE_OUTPUT: JsonSchema = {
  type: "object",
  properties: {
    account: { type: "string", minLength: 1 },
    revoked: { const: true },
  },
  required: ["account", "revoked"],
  additionalProperties: false,
}

/** The revoke commit's answer: the account and the contract's untrusted mark. */
export const REVOKE_COMMIT_OUTPUT: JsonSchema = actionCommitOutput(REVOKE_OUTPUT)

export const ACCOUNTS_ADD_OUTPUT: JsonSchema = {
  type: "object",
  properties: {
    alias: { type: "string", minLength: 1 },
    name: { type: "string", minLength: 1 },
    addedAt: { type: "string", minLength: 1 },
    label: { type: "string", minLength: 1 },
    ownerId: { type: "string", minLength: 1 },
    problems: { type: "array", items: { type: "string" } },
  },
  required: ["alias", "name", "addedAt", "problems"],
  additionalProperties: false,
}

export const ACCOUNTS_REMOVE_OUTPUT: JsonSchema = {
  type: "object",
  properties: {
    alias: { type: "string", minLength: 1 },
    name: { type: "string", minLength: 1 },
    removed: { const: true },
    problems: { type: "array", items: { type: "string" } },
  },
  required: ["alias", "name", "removed", "problems"],
  additionalProperties: false,
}

export const ACCOUNTS_LIST_OUTPUT: JsonSchema = {
  type: "object",
  properties: {
    accounts: {
      type: "array",
      items: {
        type: "object",
        properties: {
          account: { type: "string", minLength: 1 },
          email: { type: "string", minLength: 1 },
          name: { type: "string", minLength: 1 },
          scopes: { type: "array", items: { type: "string" } },
          active: { type: "boolean" },
        },
        required: ["account", "scopes", "active"],
        additionalProperties: false,
      },
    },
    trust: { const: "untrusted" },
  },
  required: ["accounts", "trust"],
  additionalProperties: false,
}

export const EMPTY_INPUT: JsonSchema = { type: "object", properties: {}, additionalProperties: false }

/**
 * One snapshot source's input: an optional `source`, which must be the handler's own, and, for file snapshots,
 * the Drive file id they read. A snapshot that reads no file has no `fileId` field at all.
 */
function snapshotInput(options: { source: string; fileId: boolean; fileKind?: "picture" | "document"; calendarId?: boolean }): JsonSchema {
  const scopeKey = options.calendarId ? "calendar" : options.fileId ? "file" : undefined
  const idSchema =
    scopeKey === "calendar" || scopeKey === "file"
      ? { type: "string", minLength: 1, maxLength: 200, pattern: "^[^\\s]+$" }
      : { type: "string", minLength: 1, maxLength: 200 }
  const fileLabel = options.fileKind === "document" ? "Google Doc or readable document" : "picture"
  return withTitles({
    type: "object",
    properties: {
      source: { const: options.source, description: `The snapshot source this method reads, "${options.source}". Leave it out to read the same source.` },
      ...(options.fileId
        ? {
            fileId: {
              ...idSchema,
              description: `The Drive file id of the ${fileLabel} to read. On a host-authorised contractRead, the grant must name this exact file; ordinary direct calls check only the input.`,
            },
          }
        : {}),
      ...(options.calendarId
        ? {
            calendarId: {
              ...idSchema,
              default: "primary",
              description:
                "The calendar to read: primary by default, or one exact calendar id or email address. On a host-authorised contractRead, the grant must name it; ordinary direct calls check only the input.",
            },
          }
        : {}),
      ...(scopeKey === undefined
        ? {}
        : {
            scope: {
              type: "object",
              properties: { [scopeKey]: idSchema },
              required: [scopeKey],
              additionalProperties: false,
              description: `On a host-authorised contractRead, the exact restricted scope selection the host granted for ${scopeKey}.`,
            },
          }),
    },
    ...(options.fileId ? { required: ["fileId"] } : {}),
    additionalProperties: false,
  })
}

/** The inbox snapshot's input. */
export const ATTENTION_INPUT: JsonSchema = snapshotInput({ source: "gmail-attention", fileId: false })
/** The agenda snapshot's input: primary by default, or one exact calendar. On a host-authorised contractRead, the grant must name it. */
export const CALENDAR_TODAY_INPUT: JsonSchema = snapshotInput({ source: "calendar-today", fileId: false, calendarId: true })
/** The picture snapshot's input, taking one exact Drive file id. */
export const IMAGE_INPUT: JsonSchema = snapshotInput({ source: "image", fileId: true, fileKind: "picture" })
/** The document snapshot's input, taking one exact Drive file id. */
export const DOC_INPUT: JsonSchema = snapshotInput({ source: "doc", fileId: true, fileKind: "document" })
/** The list snapshot's input. */
export const TASKS_INPUT: JsonSchema = snapshotInput({ source: "tasks", fileId: false })
/** The contacts table snapshot's input. */
export const PEOPLE_INPUT: JsonSchema = snapshotInput({ source: "people", fileId: false })

/** The snapshot answer: `data` in the source's declared output, when it was read, and the untrusted mark. */
export const SNAPSHOT_OUTPUT: JsonSchema = {
  type: "object",
  properties: {
    data: { type: "object" },
    asOf: { type: "string" },
    cost: { type: "object" },
    trust: { const: "untrusted" },
  },
  required: ["data", "asOf", "trust"],
  additionalProperties: false,
}

/** The action route's input for one generic plan: the operation and its flags, with a title on every property. */
export const ACTION_INPUT: JsonSchema = REQUEST_INPUT

/**
 * The `output` behind every generic action, for both its preview and its commit: the operation and its class, the
 * service, the redacted command a preview names, and, on a commit only, gwscli's answer and the file an export wrote.
 */
export const ACTION_OUTPUT: JsonSchema = withTitles({
  type: "object",
  properties: {
    operation: { type: "string", minLength: 1, maxLength: 200, description: "The gwscli operation the plan runs or the commit ran." },
    category: { type: "string", enum: [...COMMIT_CATEGORIES], description: "The plan's or the commit's class." },
    service: { type: "string", minLength: 1, maxLength: 64, description: "The gwscli service the operation belongs to." },
    preview: { type: "object", description: "The redacted command, its destination and the recipients it reaches." },
    result: { description: "gwscli's answer to the commit, with bodies redacted." },
    file: { type: "object", description: "The local file an export wrote, named by its path, size and SHA-256." },
  },
  required: ["operation", "category"],
  additionalProperties: false,
})

/** A commit's answer for an action: the answer the person saw inside `output`, and the contract's untrusted mark. */
export function actionCommitOutput(output: JsonSchema): JsonSchema {
  return {
    type: "object",
    properties: { output, trust: { const: "untrusted" } },
    required: ["output", "trust"],
    additionalProperties: false,
  }
}

/** The generic action's commit answer. */
export const ACTION_COMMIT_OUTPUT: JsonSchema = actionCommitOutput(ACTION_OUTPUT)

/** `gws.mail.reply`'s input: one thread and the person's text. */
export const MAIL_REPLY_INPUT: JsonSchema = withTitles({
  type: "object",
  properties: {
    threadId: { type: "string", minLength: 1, maxLength: 128, description: "The Gmail thread id, as the attention feed item's id gives it." },
    body: { type: "string", minLength: 1, maxLength: 20_000, description: "The reply's plain text." },
    replyAll: { type: "boolean", description: "When true, include all other recipients from To and Cc of the message being answered." },
  },
  required: ["threadId", "body"],
  additionalProperties: false,
})

/** `gws.mail.reply`'s output: the thread, its subject, the recipients (at most 20, each at most 320 characters) and the text. */
export const MAIL_REPLY_OUTPUT: JsonSchema = withTitles({
  type: "object",
  properties: {
    threadId: { type: "string", minLength: 1, maxLength: 128 },
    subject: { type: "string", minLength: 1, maxLength: 200 },
    to: { type: "array", minItems: 1, maxItems: 20, items: { type: "string", minLength: 3, maxLength: 320 } },
    body: { type: "string", minLength: 1, maxLength: 20_000 },
  },
  required: ["threadId", "subject", "to", "body"],
  additionalProperties: false,
})

/** `gws.mail.archive`'s input: one thread. */
export const MAIL_ARCHIVE_INPUT: JsonSchema = withTitles({
  type: "object",
  properties: {
    threadId: { type: "string", minLength: 1, maxLength: 128, description: "The Gmail thread id, as the attention feed item's id gives it." },
  },
  required: ["threadId"],
  additionalProperties: false,
})

/** `gws.mail.archive`'s output: the thread, its subject and sender, and its Gmail permalink. */
export const MAIL_ARCHIVE_OUTPUT: JsonSchema = withTitles({
  type: "object",
  properties: {
    threadId: { type: "string", minLength: 1, maxLength: 128 },
    subject: { type: "string", minLength: 1, maxLength: 200 },
    from: { type: "string", minLength: 1, maxLength: 120 },
    url: { type: "string", minLength: 1, maxLength: 2048 },
  },
  required: ["threadId", "subject", "from", "url"],
  additionalProperties: false,
})

/** A typed action's commit input: only the planId its preview answered. */
export const COMMIT_INPUT: JsonSchema = {
  type: "object",
  properties: { planId: { type: "string", minLength: 1 } },
  required: ["planId"],
  additionalProperties: false,
}

const text = (description: string, maxLength = 2_000): JsonSchema => ({ type: "string", minLength: 1, maxLength, description })
const id = (description: string, maxLength = 200): JsonSchema => ({ type: "string", minLength: 1, maxLength, description })
const many = (description: string): JsonSchema => ({ type: "array", items: { type: "string", minLength: 1, maxLength: 320 }, maxItems: 50, description })

/**
 * The input schema of one typed action: the fields it reads, each with a title, and nothing else. An action's input is
 * narrower than the gwscli operation's flags, so a person sees only the fields the action means.
 */
export function typedActionInput(action: string): JsonSchema {
  const schemas: Record<string, JsonSchema> = {
    "gws.mail.send": {
      type: "object",
      properties: {
        to: many("The email addresses to send to."),
        subject: text("The message's subject.", 300),
        body: text("The message's plain text."),
        cc: many("The email addresses to copy."),
        bcc: many("The email addresses to blind copy."),
        htmlBody: text("The message's HTML body, when it has one."),
      },
      required: ["to", "subject"],
      additionalProperties: false,
    },
    "gws.mail.forward": {
      type: "object",
      properties: {
        messageId: id("The Gmail message to forward."),
        to: many("The email addresses to forward to."),
        cc: many("The email addresses to copy."),
        bcc: many("The email addresses to blind copy."),
        forwardText: text("A note to send above the forwarded message."),
      },
      required: ["messageId", "to"],
      additionalProperties: false,
    },
    "gws.mail.draft": {
      type: "object",
      properties: {
        to: many("The email addresses the draft is for."),
        subject: text("The draft's subject.", 300),
        body: text("The draft's plain text."),
        cc: many("The email addresses to copy."),
        bcc: many("The email addresses to blind copy."),
        replyToMessageId: id("The message the draft replies to."),
      },
      additionalProperties: false,
    },
    "gws.mail.label": {
      type: "object",
      properties: {
        threadId: id("The Gmail thread to label."),
        labelIds: many("The Gmail label ids to apply."),
      },
      required: ["threadId", "labelIds"],
      additionalProperties: false,
    },
    "gws.mail.trash": {
      type: "object",
      properties: { threadId: id("The Gmail thread to move to the trash.") },
      required: ["threadId"],
      additionalProperties: false,
    },
    "gws.calendar.rsvp": {
      type: "object",
      properties: {
        eventId: id("The Google Calendar event id to answer."),
        responseStatus: { type: "string", enum: ["accepted", "declined", "tentative"], description: "The answer to give the invitation." },
        calendarId: id("The calendar the event is on; the primary calendar when absent."),
        responseComment: text("A note to the organiser, sent with the answer.", 1_000),
      },
      required: ["eventId", "responseStatus"],
      additionalProperties: false,
    },
    "gws.calendar.propose-time": {
      type: "object",
      properties: {
        eventId: id("The Google Calendar event id to propose another time for."),
        startTime: id("The proposed start, an RFC 3339 date-time or a date."),
        endTime: id("The proposed end, an RFC 3339 date-time or a date."),
        responseStatus: {
          type: "string",
          enum: ["tentative", "declined"],
          description: "The answer sent alongside the proposed-time comment; tentative when absent.",
        },
        timeZone: id("The time zone for the proposed time, such as Europe/London."),
        calendarId: id("The calendar the event is on; the primary calendar when absent."),
        note: text("An optional note to the organiser sent with the proposed time.", 700),
      },
      required: ["eventId", "startTime", "endTime"],
      additionalProperties: false,
    },
    "gws.calendar.event-create": {
      type: "object",
      properties: {
        summary: text("The event's title.", 300),
        startTime: id("The event's start, an RFC 3339 date-time or a date."),
        endTime: id("The event's end, an RFC 3339 date-time or a date."),
        calendarId: id("The calendar to create the event on; the primary calendar when absent."),
        location: text("Where the event happens.", 300),
        description: text("The event's description."),
        attendeeEmails: many("The email addresses to invite."),
        attendees: many("Further attendees, as gwscli names them."),
        timeZone: id("The event's time zone, such as Europe/London."),
        addGoogleMeetUrl: { type: "boolean", description: "Add a Google Meet link to the event." },
        allDay: { type: "boolean", description: "True for an all-day event." },
      },
      required: ["summary", "startTime", "endTime"],
      additionalProperties: false,
    },
    "gws.calendar.event-update": {
      type: "object",
      properties: {
        eventId: id("The Google Calendar event id to change."),
        calendarId: id("The calendar the event is on; the primary calendar when absent."),
        summary: text("The event's new title.", 300),
        startTime: id("The event's new start."),
        endTime: id("The event's new end."),
        location: text("The event's new location.", 300),
        description: text("The event's new description."),
        addedAttendeeEmails: many("The email addresses to invite."),
        removedAttendeeEmails: many("The email addresses to remove."),
        timeZone: id("The event's time zone, such as Europe/London."),
      },
      required: ["eventId"],
      additionalProperties: false,
    },
    "gws.calendar.event-delete": {
      type: "object",
      properties: {
        eventId: id("The Google Calendar event id to delete."),
        calendarId: id("The calendar the event is on; the primary calendar when absent."),
      },
      required: ["eventId"],
      additionalProperties: false,
    },
    "gws.chat.send": {
      type: "object",
      properties: {
        conversationId: id("The Chat conversation (space, DM or group DM) id."),
        messageText: text("The message's plain text.", 8_000),
        threadId: id("The thread to reply in; a new thread when absent."),
      },
      required: ["conversationId", "messageText"],
      additionalProperties: false,
    },
    "gws.chat.react": {
      type: "object",
      properties: {
        messageId: id("The Chat message to react to."),
        emoji: text("The reaction, such as 👍.", 64),
      },
      required: ["messageId", "emoji"],
      additionalProperties: false,
    },
    "gws.chat.mark-read": {
      type: "object",
      properties: {
        conversationIds: many("The conversations to mark read."),
        threadIds: many("The threads to mark read."),
      },
      additionalProperties: false,
    },
    "gws.tasks.create": {
      type: "object",
      properties: {
        title: text("The task's title.", 300),
        description: text("The task's notes."),
        taskListId: id("The task list to add it to; the default list when absent."),
        deadlineDate: id("The task's due date, as YYYY-MM-DD."),
        scheduledDate: id("The day the task is scheduled for, as YYYY-MM-DD."),
      },
      additionalProperties: false,
    },
    "gws.tasks.complete": {
      type: "object",
      properties: { taskId: id("The task to complete.") },
      required: ["taskId"],
      additionalProperties: false,
    },
    "gws.tasks.delete": {
      type: "object",
      properties: {
        taskId: id("The task to delete."),
        deleteSeries: { type: "boolean", description: "True to delete the whole recurring series." },
      },
      required: ["taskId"],
      additionalProperties: false,
    },
    "gws.drive.share": {
      type: "object",
      properties: {
        fileId: id("The Drive file to share."),
        role: { type: "string", enum: ["reader", "commenter", "writer", "fileOrganizer", "organizer"], description: "The access to grant." },
        emailAddress: text("The person to share with, by email address.", 320),
        permissionId: id("An existing permission to change, such as anyoneWithLink."),
        chatSpaceId: id("A Chat space to share with, instead of a person."),
        expirationTime: id("When the access ends, as an RFC 3339 date-time."),
      },
      required: ["fileId", "role"],
      additionalProperties: false,
    },
    "gws.drive.comment": {
      type: "object",
      properties: {
        commentId: id("The comment to reply to."),
        fileId: id("The Drive file the comment is on."),
        replyContent: text("The reply's text.", 8_000),
      },
      required: ["commentId", "fileId", "replyContent"],
      additionalProperties: false,
    },
    "gws.drive.trash": {
      type: "object",
      properties: { fileId: id("The Drive file to move to the trash.") },
      required: ["fileId"],
      additionalProperties: false,
    },
    "gws.docs.update": {
      type: "object",
      properties: {
        documentId: id("The Google Doc to change."),
        requests: { type: "array", items: { type: "string", minLength: 1, maxLength: 16_000 }, maxItems: 100, description: "The batch update requests, each as its JSON text." },
        writeControl: text("The write control gwscli passes for a conditional update, as its JSON text.", 2_000),
      },
      required: ["documentId"],
      additionalProperties: false,
    },
    "gws.sheets.append": {
      type: "object",
      properties: {
        spreadsheetId: id("The Google Sheet to append to."),
        range: id("The A1 range the rows follow.", 300),
        values: many("The row values, each row as its comma-separated text."),
      },
      required: ["spreadsheetId", "range", "values"],
      additionalProperties: false,
    },
    "gws.slides.update": {
      type: "object",
      properties: {
        presentationId: id("The Google Slides presentation to change."),
        requests: { type: "array", items: { type: "string", minLength: 1, maxLength: 16_000 }, maxItems: 100, description: "The batch update requests, each as its JSON text." },
        writeControl: text("The write control gwscli passes for a conditional update, as its JSON text.", 2_000),
      },
      required: ["presentationId"],
      additionalProperties: false,
    },
  }
  const schema = schemas[action]
  if (schema === undefined) throw new Error(`schemas: ${action} declares no input`)
  return withTitles(schema)
}

/**
 * The `output` behind one typed action, for both its preview and its commit: the account, the action, its operation and
 * class, and, on a commit only, gwscli's own result. `act` checks a preview's output and a commit's output against this
 * one schema, so `result` is optional and its absence is what marks a preview.
 */
export function typedActionOutput(action: string): JsonSchema {
  const extra: Record<string, JsonSchema> =
    action === "gws.mail.send"
      ? {
          subject: { type: "string", description: "The message's subject." },
          to: { type: "array", items: { type: "string" }, description: "Primary recipients." },
          cc: { type: "array", items: { type: "string" }, description: "Copied recipients." },
          bcc: { type: "array", items: { type: "string" }, description: "Blind-copied recipients." },
          body: { type: "string", description: "The full plain-text body." },
          htmlBody: { type: "string", description: "The full HTML body, when present." },
        }
      : action === "gws.mail.forward"
        ? {
            messageId: { type: "string", description: "The forwarded message id." },
            to: { type: "array", items: { type: "string" }, description: "Primary recipients." },
            cc: { type: "array", items: { type: "string" }, description: "Copied recipients." },
            bcc: { type: "array", items: { type: "string" }, description: "Blind-copied recipients." },
            forwardText: { type: "string", description: "The full forward note, when present." },
          }
        : action === "gws.drive.comment"
          ? {
              commentId: { type: "string", description: "The comment id." },
              fileId: { type: "string", description: "The Drive file id." },
              replyContent: { type: "string", description: "The full comment reply text." },
            }
          : action === "gws.calendar.rsvp"
            ? {
                responseComment: { type: "string", description: "The full note to the organiser, when present." },
              }
            : action === "gws.calendar.propose-time"
              ? {
                  responseStatus: { type: "string", enum: ["tentative", "declined"], description: "The answer sent with the proposal." },
                  responseComment: { type: "string", description: "The full proposed-time comment sent to the organiser." },
                }
              : {}
  return withTitles({
    type: "object",
    properties: {
      account: { type: "string", minLength: 1, description: "The account alias the action runs as." },
      action: { const: action },
      operation: { type: "string", minLength: 1, description: "The gwscli operation the preview will run or the commit ran." },
      category: { type: "string", enum: [...COMMIT_CATEGORIES], description: "The operation's class." },
      ...extra,
      result: { description: "gwscli's answer to the commit; absent from a preview, which writes nothing." },
    },
    required: ["account", "action", "operation", "category"],
    additionalProperties: false,
  })
}
