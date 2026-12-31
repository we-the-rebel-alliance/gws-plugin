import type { MethodCall, MethodHandler } from "@we-the-rebel-alliance/plugin-contract/register"
import type { Runtime } from "../provider/index.js"
import {
  CALENDAR_EVENT_CREATE,
  CALENDAR_EVENT_DELETE,
  CALENDAR_EVENT_UPDATE,
  CALENDAR_PROPOSE_TIME,
  CALENDAR_RSVP,
  CHAT_MARK_READ,
  CHAT_REACT,
  CHAT_SEND,
  DOCS_UPDATE,
  DRIVE_COMMENT,
  DRIVE_SHARE,
  DRIVE_TRASH,
  MAIL_DRAFT,
  MAIL_FORWARD,
  MAIL_LABEL,
  MAIL_SEND,
  MAIL_TRASH,
  SHEETS_APPEND,
  SLIDES_UPDATE,
  TASKS_COMPLETE,
  TASKS_CREATE,
  TASKS_DELETE,
  TypedRunner,
  type TypedAction,
} from "../provider/actions.js"
import { context } from "./context.js"
import { throwRefusal } from "./errors.js"
import { COMMIT_INPUT, PLAN_OUTPUT, actionCommitOutput, typedActionInput, typedActionOutput } from "./schemas.js"

/**
 * The declared source each typed action changes, so a commit nudges the right declaration. It is the action's own
 * `appliesTo.sources` entry, not the gwscli service: a Docs or Sheets change is a change to Drive, and the manifest
 * declares those actions against `gws.drive`.
 */
const CAPABILITIES: Readonly<Record<string, string>> = {
  "gws.mail.reply": "gws.gmail",
  "gws.mail.archive": "gws.gmail",
  "gws.mail.send": "gws.gmail",
  "gws.mail.forward": "gws.gmail",
  "gws.mail.draft": "gws.gmail",
  "gws.mail.label": "gws.gmail",
  "gws.mail.trash": "gws.gmail",
  "gws.calendar.rsvp": "gws.calendar",
  "gws.calendar.propose-time": "gws.calendar",
  "gws.calendar.event-create": "gws.calendar",
  "gws.calendar.event-update": "gws.calendar",
  "gws.calendar.event-delete": "gws.calendar",
  "gws.chat.send": "gws.chat",
  "gws.chat.react": "gws.chat",
  "gws.chat.mark-read": "gws.chat",
  "gws.tasks.create": "gws.tasks",
  "gws.tasks.complete": "gws.tasks",
  "gws.tasks.delete": "gws.tasks",
  "gws.drive.share": "gws.drive",
  "gws.drive.comment": "gws.drive",
  "gws.drive.trash": "gws.drive",
  "gws.docs.update": "gws.drive",
  "gws.sheets.append": "gws.drive",
  "gws.slides.update": "gws.drive",
}

/** One typed action's preview and commit descriptions, with exact inputs and routing boundaries. */
const DESCRIPTIONS: Readonly<Record<string, { readonly preview: string; readonly commit: string }>> = {
  plan_send_mail: {
    preview:
      "Preview sending a new Gmail message; writes nothing. Inputs: to, subject, optional body, cc, bcc, htmlBody; optional account. Show preview, then send_mail with planId. Not Slack, Notion, Telegram or Wispr Flow.",
    commit:
      "Commit a send_mail plan: send the Gmail message exactly as previewed. Inputs: planId only; account comes from the plan. Use for new Gmail messages, not Slack, Notion, Telegram or Wispr Flow.",
  },
  plan_forward_mail: {
    preview:
      "Preview forwarding one Gmail message; writes nothing. Inputs: messageId, to, optional cc, bcc, forwardText; optional account. Show preview, then forward_mail with planId. Not Slack, Notion, Telegram or Wispr Flow.",
    commit:
      "Commit a forward_mail plan: forward the Gmail message exactly as previewed. Inputs: planId only; account comes from the plan. Use for Gmail forwarding, not Slack, Notion, Telegram or Wispr Flow.",
  },
  plan_draft_mail: {
    preview:
      "Preview saving a Gmail draft without sending; writes nothing. Inputs: optional to, subject, body, cc, bcc, replyToMessageId; optional account. Show preview, then draft_mail with planId. Not Slack, Notion, Telegram or Wispr Flow.",
    commit:
      "Commit a draft_mail plan: save the Gmail draft exactly as previewed without sending it. Inputs: planId only; account comes from the plan. Use for Gmail drafts, not Slack, Notion, Telegram or Wispr Flow.",
  },
  plan_label_mail: {
    preview:
      "Preview applying Gmail labels to one thread; writes nothing. Inputs: threadId, labelIds; optional account. Show preview, then label_mail with planId. Use for Gmail labels, not Slack, Notion, Telegram or Wispr Flow.",
    commit:
      "Commit a label_mail plan: apply the Gmail labels exactly as previewed. Inputs: planId only; account comes from the plan. Use for Gmail labels, not Slack, Notion, Telegram or Wispr Flow.",
  },
  plan_trash_mail: {
    preview:
      "Preview moving one Gmail thread to the trash; writes nothing. Inputs: threadId; optional account. Show preview, then trash_mail with planId. Use for Gmail trash, not Slack, Notion, Telegram or Wispr Flow.",
    commit:
      "Commit a trash_mail plan: move the Gmail thread exactly as previewed to the trash. Inputs: planId only; account comes from the plan. Use for Gmail trash, not Slack, Notion, Telegram or Wispr Flow.",
  },
  plan_calendar_rsvp: {
    preview:
      "Preview answering one Google Calendar invitation; writes nothing. Inputs: eventId, responseStatus (accepted, declined, tentative), optional calendarId and responseComment; optional account. Show preview, then calendar_rsvp with planId. Not Slack, Notion, Telegram or Wispr Flow.",
    commit:
      "Commit a calendar_rsvp plan: answer the Google Calendar invitation exactly as previewed. Inputs: planId only; account comes from the plan. Use for Google Calendar, not Slack, Notion, Telegram or Wispr Flow.",
  },
  plan_calendar_propose_time: {
    preview:
      "Preview a tentative/declined proposed-time comment (does not move event); writes nothing. Inputs: eventId, startTime, endTime; optional responseStatus, timeZone, calendarId, note, account. Show preview, then calendar_propose_time with planId. Not Slack, Notion, Telegram or Wispr Flow.",
    commit:
      "Commit a calendar_propose_time plan: send the proposed-time comment response to the Google Calendar invitation exactly as previewed. Inputs: planId only; account comes from the plan. Use for Google Calendar, not Slack, Notion, Telegram or Wispr Flow.",
  },
  plan_calendar_event_create: {
    preview:
      "Preview creating a Google Calendar event. Inputs: summary, startTime, endTime; optional calendarId, location, description, attendeeEmails, attendees, timeZone, addGoogleMeetUrl, allDay, account. Show preview, then calendar_event_create with planId. Not Slack, Notion, Telegram or Wispr Flow.",
    commit:
      "Commit a calendar_event_create plan: create the Google Calendar event exactly as previewed. Inputs: planId only; account comes from the plan. Use for Google Calendar, not Slack, Notion, Telegram or Wispr Flow.",
  },
  plan_calendar_event_update: {
    preview:
      "Preview changing a Google Calendar event. Inputs: eventId; optional calendarId, summary, startTime, endTime, location, description, addedAttendeeEmails, removedAttendeeEmails, timeZone, account. Show preview, then calendar_event_update with planId. Not Slack, Notion, Telegram or Wispr Flow.",
    commit:
      "Commit a calendar_event_update plan: change the Google Calendar event exactly as previewed. Inputs: planId only; account comes from the plan. Use for Google Calendar, not Slack, Notion, Telegram or Wispr Flow.",
  },
  plan_calendar_event_delete: {
    preview:
      "Preview deleting a Google Calendar event. Inputs: eventId, optional calendarId and account. Show preview, then calendar_event_delete with planId. Use for Google Calendar, not Slack, Notion, Telegram or Wispr Flow.",
    commit:
      "Commit a calendar_event_delete plan: delete the Google Calendar event exactly as previewed. Inputs: planId only; account comes from the plan. Use for Google Calendar, not Slack, Notion, Telegram or Wispr Flow.",
  },
  plan_chat_send: {
    preview:
      "Preview sending a Google Chat message; writes nothing. Inputs: conversationId, messageText, optional threadId and account. Show preview with exact text and target, then chat_send with planId. Not Slack, Notion, Telegram or Wispr Flow.",
    commit:
      "Commit a chat_send plan: send the Google Chat message exactly as previewed. Inputs: planId only; account comes from the plan. Use for Google Chat, not Slack, Notion, Telegram or Wispr Flow.",
  },
  plan_chat_react: {
    preview:
      "Preview adding a reaction to a Google Chat message; writes nothing. Inputs: messageId, emoji; optional account. Show preview naming the message, then chat_react with planId. Not Slack, Notion, Telegram or Wispr Flow.",
    commit:
      "Commit a chat_react plan: add the Google Chat reaction exactly as previewed. Inputs: planId only; account comes from the plan. Use for Google Chat, not Slack, Notion, Telegram or Wispr Flow.",
  },
  plan_chat_mark_read: {
    preview:
      "Preview marking Google Chat conversations or threads read; writes nothing. Inputs: optional conversationIds and threadIds; optional account. Show preview, then chat_mark_read with planId. Not Slack, Notion, Telegram or Wispr Flow.",
    commit:
      "Commit a chat_mark_read plan: mark the Google Chat conversations or threads read exactly as previewed. Inputs: planId only; account comes from the plan. Not Slack, Notion, Telegram or Wispr Flow.",
  },
  plan_tasks_create: {
    preview:
      "Preview adding a Google Task; writes nothing. Inputs: optional title, description, taskListId, deadlineDate, scheduledDate; optional account. Show preview, then tasks_create with planId. Not Slack, Notion, Telegram reminders or Wispr Flow notes.",
    commit:
      "Commit a tasks_create plan: add the Google Task exactly as previewed. Inputs: planId only; account comes from the plan. Use for Google Tasks, not Slack, Notion, Telegram reminders or Wispr Flow notes.",
  },
  plan_tasks_complete: {
    preview:
      "Preview completing a Google Task; writes nothing. Inputs: taskId; optional account. Show preview, then tasks_complete with planId. Use for Google Tasks, not Slack, Notion, Telegram reminders or Wispr Flow notes.",
    commit:
      "Commit a tasks_complete plan: complete the Google Task exactly as previewed. Inputs: planId only; account comes from the plan. Use for Google Tasks, not Slack, Notion, Telegram reminders or Wispr Flow notes.",
  },
  plan_tasks_delete: {
    preview:
      "Preview deleting a Google Task; writes nothing. Inputs: taskId, optional deleteSeries and account. Show preview naming a whole recurring series when set, then tasks_delete with planId. Not Slack, Notion, Telegram reminders or Wispr Flow notes.",
    commit:
      "Commit a tasks_delete plan: delete the Google Task exactly as previewed. Inputs: planId only; account comes from the plan. Use for Google Tasks, not Slack, Notion, Telegram reminders or Wispr Flow notes.",
  },
  plan_drive_share: {
    preview:
      "Preview sharing a Google Drive file; writes nothing. Inputs: fileId, role; optional emailAddress, permissionId, chatSpaceId, expirationTime, account. Show preview, then drive_share with planId. Not Slack, Notion or Telegram sharing, or local PDFs.",
    commit:
      "Commit a drive_share plan: share the Google Drive file exactly as previewed. Inputs: planId only; account comes from the plan. Use for Google Drive, not Slack, Notion, Telegram sharing or local PDFs.",
  },
  plan_drive_comment: {
    preview:
      "Preview replying to a Google Drive comment; writes nothing. Inputs: commentId, fileId, replyContent; optional account. Show preview, then drive_comment with planId. Use for Google Drive, not Slack, Notion, Telegram or Wispr Flow.",
    commit:
      "Commit a drive_comment plan: reply to the Google Drive comment exactly as previewed. Inputs: planId only; account comes from the plan. Use for Google Drive, not Slack, Notion, Telegram or Wispr Flow.",
  },
  plan_drive_trash: {
    preview:
      "Preview moving a Google Drive file to the trash; writes nothing. Inputs: fileId; optional account. Show preview, then drive_trash with planId. Use for Google Drive, not Slack, Notion, Telegram or Wispr Flow.",
    commit:
      "Commit a drive_trash plan: move the Google Drive file exactly as previewed to the trash. Inputs: planId only; account comes from the plan. Use for Google Drive, not Slack, Notion, Telegram or Wispr Flow.",
  },
  plan_docs_update: {
    preview:
      "Preview applying batch changes to a Google Doc; writes nothing. Inputs: documentId, optional requests and writeControl; optional account. Show preview, then docs_update with planId. Use for Google Docs, not local PDFs, Slack, Notion, Telegram or Wispr Flow.",
    commit:
      "Commit a docs_update plan: apply the Google Docs batch changes exactly as previewed. Inputs: planId only; account comes from the plan. Use for Google Docs, not local PDFs, Slack, Notion, Telegram or Wispr Flow.",
  },
  plan_sheets_append: {
    preview:
      "Preview appending rows to a Google Sheet; writes nothing. Inputs: spreadsheetId, range, values; optional account. Show preview with the exact rows, then sheets_append with planId. Use for Google Sheets, not local PDFs, Slack, Notion, Telegram or Wispr Flow.",
    commit:
      "Commit a sheets_append plan: append rows to the Google Sheet exactly as previewed. Inputs: planId only; account comes from the plan. Use for Google Sheets, not local PDFs, Slack, Notion, Telegram or Wispr Flow.",
  },
  plan_slides_update: {
    preview:
      "Preview applying batch changes to a Google Slides presentation; writes nothing. Inputs: presentationId, optional requests and writeControl; optional account. Show preview, then slides_update with planId. Use for Google Slides, not local PDFs, Slack, Notion, Telegram or Wispr Flow.",
    commit:
      "Commit a slides_update plan: apply the Google Slides batch changes exactly as previewed. Inputs: planId only; account comes from the plan. Use for Google Slides, not local PDFs, Slack, Notion, Telegram or Wispr Flow.",
  },
}

/** Nudge every declared source a commit changed. */
async function emitChanged(call: MethodCall, capabilities: readonly string[]): Promise<void> {
  for (const capability of capabilities) await call.bus.emit("changed", { capability, account: call.account, reason: "write" })
}

/** One action's preview handler: the typed action, its method name, and the confirm sentence builder. */
function previewHandler(runtime: Runtime, action: TypedAction, method: string, commit: string, description: string): MethodHandler {
  const runner = new TypedRunner(runtime)
  return {
    description,
    input: typedActionInput(action.id),
    output: PLAN_OUTPUT,
    async run(input, call) {
      try {
        return await runner.preview(action, commit, input, call.account, context(call))
      } catch (error) {
        return throwRefusal(error, method)
      }
    },
  }
}

/** One action's commit handler: run exactly the plan its preview stored. */
function commitHandler(runtime: Runtime, action: TypedAction, method: string, description: string): MethodHandler {
  const runner = new TypedRunner(runtime)
  return {
    description,
    input: COMMIT_INPUT,
    output: actionCommitOutput(typedActionOutput(action.id)),
    async run(input, call) {
      try {
        const reference = typeof input["planId"] === "string" ? input["planId"] : undefined
        const answer = await runner.commit(call.account, call.plan, method, context(call), reference)
        await emitChanged(call, [CAPABILITIES[action.id] ?? answer.capability])
        return { output: answer.output, trust: "untrusted" }
      } catch (error) {
        return throwRefusal(error, method)
      }
    },
  }
}

/** Every typed action's preview and commit handler, by the method the manifest declares. */
export function typedActionHandlers(runtime: Runtime): Record<string, MethodHandler> {
  const entry = (action: TypedAction, preview: string, commit: string): Record<string, MethodHandler> => {
    const text = DESCRIPTIONS[preview]
    if (text === undefined) throw new Error(`descriptions: ${preview} has no description`)
    return {
      [preview]: previewHandler(runtime, action, preview, commit, text.preview),
      [commit]: commitHandler(runtime, action, commit, text.commit),
    }
  }
  return {
    ...entry(MAIL_SEND, "plan_send_mail", "send_mail"),
    ...entry(MAIL_FORWARD, "plan_forward_mail", "forward_mail"),
    ...entry(MAIL_DRAFT, "plan_draft_mail", "draft_mail"),
    ...entry(MAIL_LABEL, "plan_label_mail", "label_mail"),
    ...entry(MAIL_TRASH, "plan_trash_mail", "trash_mail"),
    ...entry(CALENDAR_RSVP, "plan_calendar_rsvp", "calendar_rsvp"),
    ...entry(CALENDAR_PROPOSE_TIME, "plan_calendar_propose_time", "calendar_propose_time"),
    ...entry(CALENDAR_EVENT_CREATE, "plan_calendar_event_create", "calendar_event_create"),
    ...entry(CALENDAR_EVENT_UPDATE, "plan_calendar_event_update", "calendar_event_update"),
    ...entry(CALENDAR_EVENT_DELETE, "plan_calendar_event_delete", "calendar_event_delete"),
    ...entry(CHAT_SEND, "plan_chat_send", "chat_send"),
    ...entry(CHAT_REACT, "plan_chat_react", "chat_react"),
    ...entry(CHAT_MARK_READ, "plan_chat_mark_read", "chat_mark_read"),
    ...entry(TASKS_CREATE, "plan_tasks_create", "tasks_create"),
    ...entry(TASKS_COMPLETE, "plan_tasks_complete", "tasks_complete"),
    ...entry(TASKS_DELETE, "plan_tasks_delete", "tasks_delete"),
    ...entry(DRIVE_SHARE, "plan_drive_share", "drive_share"),
    ...entry(DRIVE_COMMENT, "plan_drive_comment", "drive_comment"),
    ...entry(DRIVE_TRASH, "plan_drive_trash", "drive_trash"),
    ...entry(DOCS_UPDATE, "plan_docs_update", "docs_update"),
    ...entry(SHEETS_APPEND, "plan_sheets_append", "sheets_append"),
    ...entry(SLIDES_UPDATE, "plan_slides_update", "slides_update"),
  }
}
