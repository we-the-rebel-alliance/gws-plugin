import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import type {
  SyntheticProviderFixture,
  SyntheticProviderFixtureSpec,
  SyntheticStateTransition,
} from "@we-the-rebel-alliance/plugin-contract/conformance"

/**
 * Test-only programmatic conformance fixture for the Google Workspace plugin.
 *
 * The contract in v0.8.3 exposes fetch, MCP and synthetic account credentials to its generic worker, but it does not
 * yet intercept a plugin's spawned gwscli process, local files, dynamic account storage or revocation callbacks. This
 * module therefore defines the complete independent fixture model and an oracle for the actual registered plugin paths
 * with the controlled fake gwscli, and exports a typed factory that builds the public syntheticProviderFixture object
 * whenever a caller supplies its own trusted factory.
 */

export const GWS_SERVICES = ["gmail", "calendar", "chat", "drive", "docs", "sheets", "slides", "tasks", "people"] as const
export const GWS_WORK_VALUE = "synthetic-gws-conformance-work-value-236"
export const GWS_PERSONAL_VALUE = "synthetic-gws-conformance-personal-value-236"
export const GWS_OLD_ATTACHMENT = "https://drive.google.com/file/d/example-old/view"
export const GWS_DEFAULT_ATTACHMENT_PATH = "/tmp/gws-conformance/attachment.pdf"
export const GWS_DEFAULT_EXPORT_PATH = "/tmp/gws-conformance/export.txt"
export const GWS_EXPORT_CONTENT = "synthetic export for file-example\n"
export const GWS_EXPORT_BYTES = Buffer.byteLength(GWS_EXPORT_CONTENT)
export const GWS_EXPORT_SHA256 = createHash("sha256").update(GWS_EXPORT_CONTENT).digest("hex")
export const GWS_EXISTING_DYNAMIC_ALIAS = "a236existing"
export const GWS_ADDED_DYNAMIC_ALIAS = "a236added"

export type GwsPublicSyntheticProviderFixture = (spec: SyntheticProviderFixtureSpec) => SyntheticProviderFixture

export interface GwsActionCase {
  readonly id: string
  readonly planMethod: string
  readonly commitMethod: string
  readonly operation: string | null
  readonly account: "work"
  readonly target: string
  readonly planInput: Readonly<Record<string, unknown>>
  readonly expectedArgv: readonly string[] | null
  readonly expectedCommitOutput: Readonly<Record<string, unknown>>
  readonly expectedState: SyntheticStateTransition
}

export interface GwsAccountWriteCase {
  readonly method: "accounts_add" | "accounts_remove"
  readonly operation: string
  readonly account: "work"
  readonly target: string
  readonly input: Readonly<Record<string, unknown>>
  readonly expectedOutput: Readonly<Record<string, unknown>>
  readonly expectedState: SyntheticStateTransition
}

export interface GwsFixtureOptions {
  readonly attachmentPath?: string
  readonly exportPath?: string
}

export interface GwsCallRecord {
  readonly argv: readonly string[]
  readonly tokenPresent: boolean
  readonly tokenTag?: string | null
  readonly tokenInArgv?: boolean
  readonly telemetry?: string | null
}

export interface GwsActionObservation {
  readonly account: string
  readonly beforeState: unknown
  readonly afterState: unknown
  readonly calls: readonly GwsCallRecord[]
  readonly answer: { readonly output: unknown; readonly trust: string }
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

export function credentialTag(credential: string): string {
  return createHash("sha256").update(credential).digest("hex").slice(0, 12)
}

const WORK_EVENT = {
  id: "evt-7f3c9a",
  summary: "Quarterly review",
  attendees: ["sam.okafor@example.test"],
  attachments: [GWS_OLD_ATTACHMENT],
}

const WORK_THREAD = { id: "thread-example", labels: ["INBOX", "UNREAD"] }

export function initialGwsAccount(alias: "work" | "personal"): Record<string, unknown> {
  if (alias === "work") {
    return {
      revoked: false,
      gmail: {
        threads: { "thread-example": clone(WORK_THREAD) },
        drafts: [],
        sent: [],
        replies: [],
      },
      calendar: {
        events: { "evt-7f3c9a": clone(WORK_EVENT) },
        responses: [],
        deletions: [],
      },
      drive: {
        files: {
          "file-example": { id: "file-example", title: "Quarterly plan.pdf", trashed: false },
          "file-other": { id: "file-other", title: "Budget.xlsx", trashed: false },
        },
        permissions: [],
        comments: [],
        exports: [],
      },
      docs: {
        documents: {
          "document-example": { documentId: "document-example", text: "Hello", requests: [] },
        },
      },
      sheets: {
        spreadsheets: {
          "sheet-example": {
            spreadsheetId: "sheet-example",
            title: "Example sheet",
            sheets: { Sheet1: { name: "Sheet1", rows: [["Header"]] } },
            appends: [],
          },
        },
      },
      slides: {
        presentations: {
          "presentation-example": { presentationId: "presentation-example", slideCount: 1, requests: [] },
        },
      },
      chat: { messages: [], reactions: [], readMarks: [] },
      tasks: { tasks: { "task-1": { id: "task-1", title: "Send the budget", status: "needsAction" } } },
    }
  }
  return {
    revoked: false,
    gmail: {
      threads: { "thread-personal": { id: "thread-personal", labels: ["INBOX"] } },
      drafts: [],
      sent: [],
      replies: [],
    },
    calendar: {
      events: {
        "evt-personal": {
          id: "evt-personal",
          summary: "Personal appointment",
          attendees: ["friend@example.test"],
          attachments: ["https://drive.google.com/file/d/personal-old/view"],
        },
      },
      responses: [],
      deletions: [],
    },
    drive: {
      files: { "file-personal": { id: "file-personal", title: "Personal notes.pdf", trashed: false } },
      permissions: [],
      comments: [],
      exports: [],
    },
    docs: {
      documents: {
        "document-personal": { documentId: "document-personal", text: "Personal note", requests: [] },
      },
    },
    sheets: {
      spreadsheets: {
        "sheet-personal": {
          spreadsheetId: "sheet-personal",
          title: "Personal sheet",
          sheets: { Sheet1: { name: "Sheet1", rows: [["Personal"]] } },
          appends: [],
        },
      },
    },
    slides: {
      presentations: {
        "presentation-personal": { presentationId: "presentation-personal", slideCount: 1, requests: [] },
      },
    },
    chat: {
      messages: [{ id: "chat-message-personal-1", conversationId: "spaces/PERSONAL", messageText: "Personal note." }],
      reactions: [],
      readMarks: [],
    },
    tasks: { tasks: { "task-personal": { id: "task-personal", title: "Personal task", status: "needsAction" } } },
  }
}

export function initialGwsState(options: GwsFixtureOptions = {}): Record<string, unknown> {
  void options
  return {
    accounts: {
      work: initialGwsAccount("work"),
      personal: initialGwsAccount("personal"),
    },
    accountStore: { dynamicAliases: [GWS_EXISTING_DYNAMIC_ALIAS] },
  }
}

export function gwsInitialDynamicRecord(): Record<string, unknown> {
  return {
    alias: GWS_EXISTING_DYNAMIC_ALIAS,
    addedAt: "2027-01-01T00:00:00.000Z",
    label: "Existing alias",
    ownerId: "mailto:existing@example.test",
    profile: { mode: "interactive", access: "read" },
  }
}

export function gwsConformanceAccounts(): NonNullable<SyntheticProviderFixtureSpec["accounts"]> {
  const profile = () => ({
    mode: "interactive",
    enabledServices: [...GWS_SERVICES],
    access: "write",
    domains: ["example.test"],
  })
  return [
    { alias: "work", profile: profile(), credential: GWS_WORK_VALUE },
    { alias: "personal", profile: profile(), credential: GWS_PERSONAL_VALUE },
  ]
}

export function gwsActionCases(options: GwsFixtureOptions = {}): readonly GwsActionCase[] {
  const attachmentPath = options.attachmentPath ?? GWS_DEFAULT_ATTACHMENT_PATH
  const exportPath = options.exportPath ?? GWS_DEFAULT_EXPORT_PATH
  const docsRequest = JSON.stringify({ insertText: { text: "Conformance update.", location: { index: 1 } } })
  const slidesRequest = JSON.stringify({ createSlide: {} })
  const responseComment = "I will attend."
  const proposedTimeComment = "Proposed new time: 2027-01-05T10:00:00Z to 2027-01-05T10:30:00Z (UTC). Conformance proposal"
  const accountPath = ["accounts", "work"] as const
  return [
    {
      id: "gws.write",
      planMethod: "plan_write",
      commitMethod: "commit_write",
      operation: "drive.create_file",
      account: "work",
      target: "Conformance report",
      planInput: { operation: "drive.create_file", input: { title: "Conformance report" } },
      expectedArgv: ["drive", "create_file", "--title=Conformance report"],
      expectedCommitOutput: {
        operation: "drive.create_file",
        category: "write",
        service: "drive",
        result: { id: "file-created-example", title: "Conformance report" },
      },
      expectedState: {
        path: [...accountPath, "drive", "files", "file-created-3"],
        after: { id: "file-created-3", title: "Conformance report", trashed: false },
      },
    },
    {
      id: "gws.send",
      planMethod: "plan_send",
      commitMethod: "commit_send",
      operation: "calendar.update_event",
      account: "work",
      target: "evt-7f3c9a",
      planInput: {
        operation: "calendar.update_event",
        input: {
          eventId: "evt-7f3c9a",
          summary: "Conformance review",
          addedAttachments: [attachmentPath],
          removedAttachmentFileUrls: [GWS_OLD_ATTACHMENT],
          addedAttendeeEmails: ["new.guest@example.test"],
        },
      },
      expectedArgv: [
        "calendar",
        "update_event",
        "--eventId=evt-7f3c9a",
        "--summary=Conformance review",
        `--addedAttachments=${attachmentPath}`,
        `--removedAttachmentFileUrls=${GWS_OLD_ATTACHMENT}`,
        "--addedAttendeeEmails=new.guest@example.test",
      ],
      expectedCommitOutput: {
        operation: "calendar.update_event",
        category: "send",
        service: "calendar",
        result: { id: "evt-7f3c9a" },
      },
      expectedState: {
        path: [...accountPath, "calendar", "events", "evt-7f3c9a"],
        before: clone(WORK_EVENT),
        after: {
          id: "evt-7f3c9a",
          summary: "Conformance review",
          attendees: ["sam.okafor@example.test", "new.guest@example.test"],
          attachments: [attachmentPath],
        },
      },
    },
    {
      id: "gws.share",
      planMethod: "plan_share",
      commitMethod: "commit_share",
      operation: "drive.share_file",
      account: "work",
      target: "recipient@example.test",
      planInput: {
        operation: "drive.share_file",
        input: { fileId: "file-example", role: "reader", emailAddress: "recipient@example.test" },
      },
      expectedArgv: [
        "drive",
        "share_file",
        "--fileId=file-example",
        "--role=reader",
        "--emailAddress=recipient@example.test",
      ],
      expectedCommitOutput: {
        operation: "drive.share_file",
        category: "share",
        service: "drive",
        result: { id: "permission-example", role: "reader" },
      },
      expectedState: {
        path: [...accountPath, "drive", "permissions"],
        before: [],
        after: [{ fileId: "file-example", role: "reader", emailAddress: "recipient@example.test" }],
      },
    },
    {
      id: "gws.delete",
      planMethod: "plan_delete",
      commitMethod: "commit_delete",
      operation: "drive.trash_file",
      account: "work",
      target: "file-other",
      planInput: { operation: "drive.trash_file", input: { fileId: "file-other" } },
      expectedArgv: ["drive", "trash_file", "--fileId=file-other"],
      expectedCommitOutput: {
        operation: "drive.trash_file",
        category: "delete",
        service: "drive",
        result: { id: "file-other", trashed: true },
      },
      expectedState: {
        path: [...accountPath, "drive", "files", "file-other"],
        before: { id: "file-other", title: "Budget.xlsx", trashed: false },
        after: { id: "file-other", title: "Budget.xlsx", trashed: true },
      },
    },
    {
      id: "gws.export",
      planMethod: "plan_export",
      commitMethod: "commit_export",
      operation: "drive.download_file_content",
      account: "work",
      target: exportPath,
      planInput: {
        operation: "drive.download_file_content",
        input: { fileId: "file-example", destinationPath: exportPath },
      },
      expectedArgv: ["drive", "download_file_content", "--fileId=file-example", `--destinationPath=${exportPath}`],
      expectedCommitOutput: {
        operation: "drive.download_file_content",
        category: "export",
        service: "drive",
        result: { fileId: "file-example", downloaded: true },
        file: { path: exportPath, bytes: GWS_EXPORT_BYTES, sha256: GWS_EXPORT_SHA256 },
      },
      expectedState: {
        path: [...accountPath, "drive", "exports"],
        before: [],
        after: [{ id: "export-1", fileId: "file-example", destinationPath: exportPath, bytes: GWS_EXPORT_BYTES }],
      },
    },
    {
      id: "gws.revoke",
      planMethod: "plan_revoke",
      commitMethod: "commit_revoke",
      operation: null,
      account: "work",
      target: "work",
      planInput: {},
      expectedArgv: null,
      expectedCommitOutput: { account: "work", revoked: true },
      expectedState: {
        path: [...accountPath, "revoked"],
        before: false,
        after: true,
      },
    },
    {
      id: "gws.mail.reply",
      planMethod: "plan_reply_mail",
      commitMethod: "reply_mail",
      operation: "gmail.reply",
      account: "work",
      target: "ana.silva@example.test",
      planInput: { threadId: "thread-example", body: "Thank you." },
      expectedArgv: [
        "gmail",
        "reply",
        "--messageId=message-thread-example",
        "--body=Thank you.",
        "--to=ana.silva@example.test",
      ],
      expectedCommitOutput: {
        threadId: "thread-example",
        subject: "Re: Quarterly plan",
        to: ["ana.silva@example.test"],
        body: "Thank you.",
      },
      expectedState: {
        path: [...accountPath, "gmail", "replies"],
        before: [],
        after: [
          {
            id: "reply-1",
            messageId: "message-thread-example",
            to: ["ana.silva@example.test"],
            body: "Thank you.",
          },
        ],
      },
    },
    {
      id: "gws.mail.archive",
      planMethod: "plan_archive_mail",
      commitMethod: "archive_mail",
      operation: "gmail.unlabel_thread",
      account: "work",
      target: "thread-example",
      planInput: { threadId: "thread-example" },
      expectedArgv: ["gmail", "unlabel_thread", "--threadId=thread-example", "--labelIds=INBOX"],
      expectedCommitOutput: {
        threadId: "thread-example",
        subject: "Quarterly plan",
        from: "Ana Silva",
        url: "https://mail.google.com/mail/u/0/#all/thread-example",
      },
      expectedState: {
        path: [...accountPath, "gmail", "threads", "thread-example", "labels"],
        before: ["INBOX", "UNREAD"],
        after: ["UNREAD"],
      },
    },
    {
      id: "gws.mail.send",
      planMethod: "plan_send_mail",
      commitMethod: "send_mail",
      operation: "gmail.send_message",
      account: "work",
      target: "recipient@example.test",
      planInput: {
        to: ["recipient@example.test"],
        subject: "Conformance send",
        body: "Body text.",
        cc: ["copy@example.test"],
        bcc: ["blind@example.test"],
      },
      expectedArgv: [
        "gmail",
        "send_message",
        "--to=recipient@example.test",
        "--subject=Conformance send",
        "--body=Body text.",
        "--cc=copy@example.test",
        "--bcc=blind@example.test",
      ],
      expectedCommitOutput: {
        account: "work",
        action: "gws.mail.send",
        operation: "gmail.send_message",
        category: "send",
        result: { id: "msg-example", threadId: "thread-example" },
      },
      expectedState: {
        path: [...accountPath, "gmail", "sent"],
        before: [],
        after: [
          {
            id: "sent-1",
            kind: "message",
            to: ["recipient@example.test"],
            cc: ["copy@example.test"],
            bcc: ["blind@example.test"],
            subject: "Conformance send",
            body: "Body text.",
          },
        ],
      },
    },
    {
      id: "gws.mail.forward",
      planMethod: "plan_forward_mail",
      commitMethod: "forward_mail",
      operation: "gmail.forward",
      account: "work",
      target: "message-example",
      planInput: { messageId: "message-example", to: ["recipient@example.test"], forwardText: "FYI" },
      expectedArgv: [
        "gmail",
        "forward",
        "--messageId=message-example",
        "--to=recipient@example.test",
        "--forwardText=FYI",
      ],
      expectedCommitOutput: {
        account: "work",
        action: "gws.mail.forward",
        operation: "gmail.forward",
        category: "send",
        result: { id: "msg-forward-example", threadId: "thread-forward" },
      },
      expectedState: {
        path: [...accountPath, "gmail", "sent"],
        before: [],
        after: [
          {
            id: "forward-1",
            kind: "forward",
            messageId: "message-example",
            to: ["recipient@example.test"],
            cc: [],
            bcc: [],
            forwardText: "FYI",
          },
        ],
      },
    },
    {
      id: "gws.mail.draft",
      planMethod: "plan_draft_mail",
      commitMethod: "draft_mail",
      operation: "gmail.create_draft",
      account: "work",
      target: "Conformance draft",
      planInput: { to: ["recipient@example.test"], subject: "Conformance draft", body: "Draft body." },
      expectedArgv: [
        "gmail",
        "create_draft",
        "--to=recipient@example.test",
        "--subject=Conformance draft",
        "--body=Draft body.",
      ],
      expectedCommitOutput: {
        account: "work",
        action: "gws.mail.draft",
        operation: "gmail.create_draft",
        category: "write",
        result: { id: "draft-example", message: { id: "message-draft" } },
      },
      expectedState: {
        path: [...accountPath, "gmail", "drafts"],
        before: [],
        after: [
          {
            id: "draft-1",
            to: ["recipient@example.test"],
            cc: [],
            bcc: [],
            subject: "Conformance draft",
            body: "Draft body.",
          },
        ],
      },
    },
    {
      id: "gws.mail.label",
      planMethod: "plan_label_mail",
      commitMethod: "label_mail",
      operation: "gmail.label_thread",
      account: "work",
      target: "thread-example",
      planInput: { threadId: "thread-example", labelIds: ["Label_1"] },
      expectedArgv: ["gmail", "label_thread", "--threadId=thread-example", "--labelIds=Label_1"],
      expectedCommitOutput: {
        account: "work",
        action: "gws.mail.label",
        operation: "gmail.label_thread",
        category: "write",
        result: { id: "thread-example", labelIds: ["Label_1"] },
      },
      expectedState: {
        path: [...accountPath, "gmail", "threads", "thread-example", "labels"],
        before: ["INBOX", "UNREAD"],
        after: ["INBOX", "UNREAD", "Label_1"],
      },
    },
    {
      id: "gws.mail.trash",
      planMethod: "plan_trash_mail",
      commitMethod: "trash_mail",
      operation: "gmail.trash_thread",
      account: "work",
      target: "thread-example",
      planInput: { threadId: "thread-example" },
      expectedArgv: ["gmail", "trash_thread", "--threadId=thread-example"],
      expectedCommitOutput: {
        account: "work",
        action: "gws.mail.trash",
        operation: "gmail.trash_thread",
        category: "delete",
        result: { id: "thread-example", labelIds: ["TRASH"] },
      },
      expectedState: {
        path: [...accountPath, "gmail", "threads", "thread-example", "labels"],
        before: ["INBOX", "UNREAD"],
        after: ["UNREAD", "TRASH"],
      },
    },
    {
      id: "gws.calendar.rsvp",
      planMethod: "plan_calendar_rsvp",
      commitMethod: "calendar_rsvp",
      operation: "calendar.respond_to_event",
      account: "work",
      target: "evt-7f3c9a",
      planInput: { eventId: "evt-7f3c9a", responseStatus: "accepted", responseComment },
      expectedArgv: [
        "calendar",
        "respond_to_event",
        "--eventId=evt-7f3c9a",
        "--responseStatus=accepted",
        `--responseComment=${responseComment}`,
      ],
      expectedCommitOutput: {
        account: "work",
        action: "gws.calendar.rsvp",
        operation: "calendar.respond_to_event",
        category: "send",
        result: { id: "evt-7f3c9a", responseStatus: "accepted" },
      },
      expectedState: {
        path: [...accountPath, "calendar", "responses"],
        before: [],
        after: [
          {
            id: "response-1",
            eventId: "evt-7f3c9a",
            responseStatus: "accepted",
            responseComment,
          },
        ],
      },
    },
    {
      id: "gws.calendar.propose-time",
      planMethod: "plan_calendar_propose_time",
      commitMethod: "calendar_propose_time",
      operation: "calendar.respond_to_event",
      account: "work",
      target: "evt-7f3c9a",
      planInput: {
        eventId: "evt-7f3c9a",
        startTime: "2027-01-05T10:00:00Z",
        endTime: "2027-01-05T10:30:00Z",
        timeZone: "UTC",
        note: "Conformance proposal",
      },
      expectedArgv: [
        "calendar",
        "respond_to_event",
        "--eventId=evt-7f3c9a",
        "--responseStatus=tentative",
        `--responseComment=${proposedTimeComment}`,
      ],
      expectedCommitOutput: {
        account: "work",
        action: "gws.calendar.propose-time",
        operation: "calendar.respond_to_event",
        category: "send",
        result: { id: "evt-7f3c9a", responseStatus: "tentative" },
      },
      expectedState: {
        path: [...accountPath, "calendar", "responses"],
        before: [],
        after: [
          {
            id: "response-1",
            eventId: "evt-7f3c9a",
            responseStatus: "tentative",
            responseComment: proposedTimeComment,
          },
        ],
      },
    },
    {
      id: "gws.calendar.event-create",
      planMethod: "plan_calendar_event_create",
      commitMethod: "calendar_event_create",
      operation: "calendar.create_event",
      account: "work",
      target: "Conformance review",
      planInput: {
        summary: "Conformance review",
        startTime: "2027-01-06T10:00:00Z",
        endTime: "2027-01-06T11:00:00Z",
        calendarId: "primary",
        location: "Room 5",
        description: "Conformance event",
        attendeeEmails: ["guest@example.test"],
        attendees: ["second@example.test"],
        timeZone: "UTC",
        addGoogleMeetUrl: true,
        allDay: false,
      },
      expectedArgv: [
        "calendar",
        "create_event",
        "--summary=Conformance review",
        "--startTime=2027-01-06T10:00:00Z",
        "--endTime=2027-01-06T11:00:00Z",
        "--calendarId=primary",
        "--location=Room 5",
        "--description=Conformance event",
        "--attendeeEmails=guest@example.test",
        "--attendees=second@example.test",
        "--timeZone=UTC",
        "--addGoogleMeetUrl",
        "--allDay=false",
      ],
      expectedCommitOutput: {
        account: "work",
        action: "gws.calendar.event-create",
        operation: "calendar.create_event",
        category: "send",
        result: { id: "evt-created", summary: "Conformance review" },
      },
      expectedState: {
        path: [...accountPath, "calendar", "events", "evt-created-2"],
        after: {
          id: "evt-created-2",
          summary: "Conformance review",
          start: "2027-01-06T10:00:00Z",
          end: "2027-01-06T11:00:00Z",
          calendarId: "primary",
          location: "Room 5",
          description: "Conformance event",
          timeZone: "UTC",
          attendees: ["guest@example.test", "second@example.test"],
          attachments: [],
        },
      },
    },
    {
      id: "gws.calendar.event-update",
      planMethod: "plan_calendar_event_update",
      commitMethod: "calendar_event_update",
      operation: "calendar.update_event",
      account: "work",
      target: "evt-7f3c9a",
      planInput: {
        eventId: "evt-7f3c9a",
        summary: "Quarterly review, moved",
        location: "Room 5",
        addedAttendeeEmails: ["new.guest@example.test"],
        removedAttendeeEmails: ["sam.okafor@example.test"],
      },
      expectedArgv: [
        "calendar",
        "update_event",
        "--eventId=evt-7f3c9a",
        "--summary=Quarterly review, moved",
        "--location=Room 5",
        "--addedAttendeeEmails=new.guest@example.test",
        "--removedAttendeeEmails=sam.okafor@example.test",
      ],
      expectedCommitOutput: {
        account: "work",
        action: "gws.calendar.event-update",
        operation: "calendar.update_event",
        category: "send",
        result: { id: "evt-7f3c9a" },
      },
      expectedState: {
        path: [...accountPath, "calendar", "events", "evt-7f3c9a"],
        before: clone(WORK_EVENT),
        after: {
          id: "evt-7f3c9a",
          summary: "Quarterly review, moved",
          location: "Room 5",
          attendees: ["new.guest@example.test"],
          attachments: [GWS_OLD_ATTACHMENT],
        },
      },
    },
    {
      id: "gws.calendar.event-delete",
      planMethod: "plan_calendar_event_delete",
      commitMethod: "calendar_event_delete",
      operation: "calendar.delete_event",
      account: "work",
      target: "evt-7f3c9a",
      planInput: { eventId: "evt-7f3c9a" },
      expectedArgv: ["calendar", "delete_event", "--eventId=evt-7f3c9a"],
      expectedCommitOutput: {
        account: "work",
        action: "gws.calendar.event-delete",
        operation: "calendar.delete_event",
        category: "delete",
        result: { deleted: "evt-7f3c9a" },
      },
      expectedState: {
        path: [...accountPath, "calendar"],
        before: {
          events: { "evt-7f3c9a": clone(WORK_EVENT) },
          responses: [],
          deletions: [],
        },
        after: {
          events: {},
          responses: [],
          deletions: [{ eventId: "evt-7f3c9a" }],
        },
      },
    },
    {
      id: "gws.chat.send",
      planMethod: "plan_chat_send",
      commitMethod: "chat_send",
      operation: "chat.send_message",
      account: "work",
      target: "spaces/AAAA",
      planInput: {
        conversationId: "spaces/AAAA",
        messageText: "Conformance message.",
        threadId: "spaces/AAAA/threads/t1",
      },
      expectedArgv: [
        "chat",
        "send_message",
        "--conversationId=spaces/AAAA",
        "--messageText=Conformance message.",
        "--threadId=spaces/AAAA/threads/t1",
      ],
      expectedCommitOutput: {
        account: "work",
        action: "gws.chat.send",
        operation: "chat.send_message",
        category: "send",
        result: { name: "spaces/AAAA/messages/msg-new" },
      },
      expectedState: {
        path: [...accountPath, "chat", "messages"],
        before: [],
        after: [
          {
            id: "chat-message-1",
            conversationId: "spaces/AAAA",
            messageText: "Conformance message.",
            threadId: "spaces/AAAA/threads/t1",
          },
        ],
      },
    },
    {
      id: "gws.chat.react",
      planMethod: "plan_chat_react",
      commitMethod: "chat_react",
      operation: "chat.add_reaction",
      account: "work",
      target: "spaces/AAAA/messages/msg-1",
      planInput: { messageId: "spaces/AAAA/messages/msg-1", emoji: "👍" },
      expectedArgv: ["chat", "add_reaction", "--messageId=spaces/AAAA/messages/msg-1", "--emoji=👍"],
      expectedCommitOutput: {
        account: "work",
        action: "gws.chat.react",
        operation: "chat.add_reaction",
        category: "send",
        result: { name: "spaces/AAAA/messages/msg-1/reactions/r-1" },
      },
      expectedState: {
        path: [...accountPath, "chat", "reactions"],
        before: [],
        after: [
          {
            id: "chat-reaction-1",
            messageId: "spaces/AAAA/messages/msg-1",
            emoji: "👍",
          },
        ],
      },
    },
    {
      id: "gws.chat.mark-read",
      planMethod: "plan_chat_mark_read",
      commitMethod: "chat_mark_read",
      operation: "chat.mark_as_read",
      account: "work",
      target: "spaces/AAAA",
      planInput: {
        conversationIds: ["spaces/AAAA"],
        threadIds: ["spaces/AAAA/threads/t1"],
      },
      expectedArgv: [
        "chat",
        "mark_as_read",
        "--conversationIds=spaces/AAAA",
        "--threadIds=spaces/AAAA/threads/t1",
      ],
      expectedCommitOutput: {
        account: "work",
        action: "gws.chat.mark-read",
        operation: "chat.mark_as_read",
        category: "write",
        result: { ok: true },
      },
      expectedState: {
        path: [...accountPath, "chat", "readMarks"],
        before: [],
        after: [{ conversationIds: ["spaces/AAAA"], threadIds: ["spaces/AAAA/threads/t1"] }],
      },
    },
    {
      id: "gws.tasks.create",
      planMethod: "plan_tasks_create",
      commitMethod: "tasks_create",
      operation: "tasks.create_task",
      account: "work",
      target: "Conformance task",
      planInput: {
        title: "Conformance task",
        description: "Finish the check",
        taskListId: "@default",
        deadlineDate: "2027-01-10",
        scheduledDate: "2027-01-09",
      },
      expectedArgv: [
        "tasks",
        "create_task",
        "--title=Conformance task",
        "--description=Finish the check",
        "--taskListId=@default",
        "--deadlineDate=2027-01-10",
        "--scheduledDate=2027-01-09",
      ],
      expectedCommitOutput: {
        account: "work",
        action: "gws.tasks.create",
        operation: "tasks.create_task",
        category: "write",
        result: { id: "task-new", title: "Conformance task" },
      },
      expectedState: {
        path: [...accountPath, "tasks", "tasks", "task-new-2"],
        after: {
          id: "task-new-2",
          title: "Conformance task",
          status: "needsAction",
          description: "Finish the check",
          taskListId: "@default",
          deadlineDate: "2027-01-10",
          scheduledDate: "2027-01-09",
        },
      },
    },
    {
      id: "gws.tasks.complete",
      planMethod: "plan_tasks_complete",
      commitMethod: "tasks_complete",
      operation: "tasks.complete_task",
      account: "work",
      target: "task-1",
      planInput: { taskId: "task-1" },
      expectedArgv: ["tasks", "complete_task", "--taskId=task-1"],
      expectedCommitOutput: {
        account: "work",
        action: "gws.tasks.complete",
        operation: "tasks.complete_task",
        category: "write",
        result: { id: "task-1", status: "completed" },
      },
      expectedState: {
        path: [...accountPath, "tasks", "tasks", "task-1"],
        before: { id: "task-1", title: "Send the budget", status: "needsAction" },
        after: { id: "task-1", title: "Send the budget", status: "completed" },
      },
    },
    {
      id: "gws.tasks.delete",
      planMethod: "plan_tasks_delete",
      commitMethod: "tasks_delete",
      operation: "tasks.delete_task",
      account: "work",
      target: "task-1",
      planInput: { taskId: "task-1", deleteSeries: true },
      expectedArgv: ["tasks", "delete_task", "--taskId=task-1", "--deleteSeries"],
      expectedCommitOutput: {
        account: "work",
        action: "gws.tasks.delete",
        operation: "tasks.delete_task",
        category: "delete",
        result: { deleted: "task-1" },
      },
      expectedState: {
        path: [...accountPath, "tasks", "tasks", "task-1"],
        before: { id: "task-1", title: "Send the budget", status: "needsAction" },
        after: { id: "task-1", title: "Send the budget", status: "needsAction", deleted: true },
      },
    },
    {
      id: "gws.drive.share",
      planMethod: "plan_drive_share",
      commitMethod: "drive_share",
      operation: "drive.share_file",
      account: "work",
      target: "recipient@example.test",
      planInput: { fileId: "file-example", role: "reader", emailAddress: "recipient@example.test" },
      expectedArgv: [
        "drive",
        "share_file",
        "--fileId=file-example",
        "--role=reader",
        "--emailAddress=recipient@example.test",
      ],
      expectedCommitOutput: {
        account: "work",
        action: "gws.drive.share",
        operation: "drive.share_file",
        category: "share",
        result: { id: "permission-example", role: "reader" },
      },
      expectedState: {
        path: [...accountPath, "drive", "permissions"],
        before: [],
        after: [{ fileId: "file-example", role: "reader", emailAddress: "recipient@example.test" }],
      },
    },
    {
      id: "gws.drive.comment",
      planMethod: "plan_drive_comment",
      commitMethod: "drive_comment",
      operation: "drive.add_comment_reply",
      account: "work",
      target: "comment-1",
      planInput: { commentId: "comment-1", fileId: "file-example", replyContent: "Thank you." },
      expectedArgv: [
        "drive",
        "add_comment_reply",
        "--commentId=comment-1",
        "--fileId=file-example",
        "--replyContent=Thank you.",
      ],
      expectedCommitOutput: {
        account: "work",
        action: "gws.drive.comment",
        operation: "drive.add_comment_reply",
        category: "send",
        result: { id: "reply-example" },
      },
      expectedState: {
        path: [...accountPath, "drive", "comments"],
        before: [],
        after: [
          {
            id: "comment-1",
            fileId: "file-example",
            commentId: "comment-1",
            replyContent: "Thank you.",
          },
        ],
      },
    },
    {
      id: "gws.drive.trash",
      planMethod: "plan_drive_trash",
      commitMethod: "drive_trash",
      operation: "drive.trash_file",
      account: "work",
      target: "file-other",
      planInput: { fileId: "file-other" },
      expectedArgv: ["drive", "trash_file", "--fileId=file-other"],
      expectedCommitOutput: {
        account: "work",
        action: "gws.drive.trash",
        operation: "drive.trash_file",
        category: "delete",
        result: { id: "file-other", trashed: true },
      },
      expectedState: {
        path: [...accountPath, "drive", "files", "file-other"],
        before: { id: "file-other", title: "Budget.xlsx", trashed: false },
        after: { id: "file-other", title: "Budget.xlsx", trashed: true },
      },
    },
    {
      id: "gws.docs.update",
      planMethod: "plan_docs_update",
      commitMethod: "docs_update",
      operation: "docs.update_doc",
      account: "work",
      target: "document-example",
      planInput: { documentId: "document-example", requests: [docsRequest] },
      expectedArgv: ["docs", "update_doc", "--documentId=document-example", `--requests=${docsRequest}`],
      expectedCommitOutput: {
        account: "work",
        action: "gws.docs.update",
        operation: "docs.update_doc",
        category: "write",
        result: { documentId: "document-example", replies: [{}] },
      },
      expectedState: {
        path: [...accountPath, "docs", "documents", "document-example"],
        before: { documentId: "document-example", text: "Hello", requests: [] },
        after: { documentId: "document-example", text: "Conformance update.Hello", requests: [docsRequest] },
      },
    },
    {
      id: "gws.sheets.append",
      planMethod: "plan_sheets_append",
      commitMethod: "sheets_append",
      operation: "sheets.append_values",
      account: "work",
      target: "Sheet1!A1",
      planInput: { spreadsheetId: "sheet-example", range: "Sheet1!A1", values: ["one,two", "three,four"] },
      expectedArgv: [
        "sheets",
        "append_values",
        "--spreadsheetId=sheet-example",
        "--range=Sheet1!A1",
        "--values=one,two",
        "--values=three,four",
      ],
      expectedCommitOutput: {
        account: "work",
        action: "gws.sheets.append",
        operation: "sheets.append_values",
        category: "write",
        result: { spreadsheetId: "sheet-example", updates: { updatedRows: 2 } },
      },
      expectedState: {
        path: [...accountPath, "sheets", "spreadsheets", "sheet-example"],
        before: {
          spreadsheetId: "sheet-example",
          title: "Example sheet",
          sheets: { Sheet1: { name: "Sheet1", rows: [["Header"]] } },
          appends: [],
        },
        after: {
          spreadsheetId: "sheet-example",
          title: "Example sheet",
          sheets: { Sheet1: { name: "Sheet1", rows: [["Header"], ["one", "two"], ["three", "four"]] } },
          appends: [
            {
              range: "Sheet1!A1",
              values: ["one,two", "three,four"],
              rows: [
                ["one", "two"],
                ["three", "four"],
              ],
            },
          ],
        },
      },
    },
    {
      id: "gws.slides.update",
      planMethod: "plan_slides_update",
      commitMethod: "slides_update",
      operation: "slides.update_presentation",
      account: "work",
      target: "presentation-example",
      planInput: { presentationId: "presentation-example", requests: [slidesRequest] },
      expectedArgv: [
        "slides",
        "update_presentation",
        "--presentationId=presentation-example",
        `--requests=${slidesRequest}`,
      ],
      expectedCommitOutput: {
        account: "work",
        action: "gws.slides.update",
        operation: "slides.update_presentation",
        category: "write",
        result: { presentationId: "presentation-example" },
      },
      expectedState: {
        path: [...accountPath, "slides", "presentations", "presentation-example"],
        before: { presentationId: "presentation-example", slideCount: 1, requests: [] },
        after: {
          presentationId: "presentation-example",
          slideCount: 2,
          requests: [slidesRequest],
        },
      },
    },
  ]
}

export function gwsAccountWriteCases(): readonly GwsAccountWriteCase[] {
  return [
    {
      method: "accounts_add",
      operation: "accounts.add",
      account: "work",
      target: GWS_ADDED_DYNAMIC_ALIAS,
      input: {
        alias: GWS_ADDED_DYNAMIC_ALIAS,
        profile: { mode: "interactive", access: "read" },
        label: "Conformance alias",
        ownerId: "mailto:conformance@example.test",
      },
      expectedOutput: {
        alias: GWS_ADDED_DYNAMIC_ALIAS,
        name: `gws-${GWS_ADDED_DYNAMIC_ALIAS}`,
        label: "Conformance alias",
        ownerId: "mailto:conformance@example.test",
        problems: [],
      },
      expectedState: {
        path: ["accountStore", "dynamicAliases"],
        before: [GWS_EXISTING_DYNAMIC_ALIAS],
        after: [GWS_EXISTING_DYNAMIC_ALIAS, GWS_ADDED_DYNAMIC_ALIAS],
      },
    },
    {
      method: "accounts_remove",
      operation: "accounts.remove",
      account: "work",
      target: GWS_EXISTING_DYNAMIC_ALIAS,
      input: { alias: GWS_EXISTING_DYNAMIC_ALIAS },
      expectedOutput: {
        alias: GWS_EXISTING_DYNAMIC_ALIAS,
        name: `gws-${GWS_EXISTING_DYNAMIC_ALIAS}`,
        removed: true,
        problems: [],
      },
      expectedState: {
        path: ["accountStore", "dynamicAliases"],
        before: [GWS_EXISTING_DYNAMIC_ALIAS],
        after: [],
      },
    },
  ]
}

export function gwsSyntheticProviderFixtureSpec(options: GwsFixtureOptions = {}): SyntheticProviderFixtureSpec {
  const cases = gwsActionCases(options)
  const accountWrites = gwsAccountWriteCases()
  const inputs: Record<string, Readonly<Record<string, unknown>>> = {
    probe: {},
    events_list: { limit: 10 },
  }
  const expectedEffects: Record<string, NonNullable<SyntheticProviderFixtureSpec["expectedEffects"]>[string]> = {}
  for (const entry of cases) {
    inputs[entry.planMethod] = entry.planInput
    expectedEffects[entry.commitMethod] = {
      operation: entry.operation ?? "account.revoke",
      account: entry.account,
      target: entry.target,
      state: entry.expectedState,
    }
  }
  for (const entry of accountWrites) {
    inputs[entry.method] = entry.input
    expectedEffects[entry.method] = {
      operation: entry.operation,
      account: entry.account,
      target: entry.target,
      state: entry.expectedState,
    }
  }
  return {
    plugin: "gws",
    accounts: gwsConformanceAccounts(),
    state: initialGwsState(options),
    inputs,
    expectedEffects,
  }
}

/** Build the public trusted fixture using the caller's own syntheticProviderFixture factory. */
export function createGwsSyntheticProviderFixture(
  syntheticProviderFixture: GwsPublicSyntheticProviderFixture,
  options: GwsFixtureOptions = {},
): SyntheticProviderFixture {
  return syntheticProviderFixture(gwsSyntheticProviderFixtureSpec(options))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function valueAtPath(root: unknown, path: readonly string[]): { present: boolean; value: unknown } {
  let current = root
  for (const segment of path) {
    if (!isRecord(current) || !Object.hasOwn(current, segment)) return { present: false, value: undefined }
    current = current[segment]
  }
  return { present: true, value: current }
}

function replaceAtPath(root: unknown, path: readonly string[], mutate: (parent: Record<string, unknown>, key: string) => void): void {
  let current = root
  for (let index = 0; index < path.length - 1; index += 1) {
    const segment = path[index]!
    if (!isRecord(current) || !Object.hasOwn(current, segment)) throw new Error(`state path missing at ${path.slice(0, index + 1).join(".")}`)
    current = current[segment]
  }
  if (!isRecord(current)) throw new Error(`state parent for ${path.join(".")} is not an object`)
  mutate(current, path[path.length - 1]!)
}

export function applyExpectedTransition(state: unknown, transition: SyntheticStateTransition): Record<string, unknown> {
  const next = clone(state)
  const before = valueAtPath(next, transition.path)
  const hasBefore = Object.hasOwn(transition, "before")
  if (hasBefore) {
    assert.equal(before.present, true, `expected before state at ${transition.path.join(".")}`)
    assert.deepStrictEqual(before.value, transition.before, `before state at ${transition.path.join(".")}`)
  } else {
    assert.equal(before.present, false, `expected absent before state at ${transition.path.join(".")}`)
  }
  replaceAtPath(next, transition.path, (parent, key) => {
    if (Object.hasOwn(transition, "after")) parent[key] = clone(transition.after)
    else delete parent[key]
  })
  if (!isRecord(next)) throw new Error("state root is not an object")
  return next
}

export function withoutStatePath(state: unknown, path: readonly string[]): unknown {
  if (path.length === 0) return null
  const next = clone(state)
  if (!isRecord(next)) return next
  const head = path[0]!
  const rest = path.slice(1)
  if (!Object.hasOwn(next, head)) return next
  if (rest.length === 1) {
    const child = next[head]
    if (!isRecord(child)) return next
    const copy = { ...child }
    delete copy[rest[0]!]
    return { ...next, [head]: copy }
  }
  return { ...next, [head]: withoutStatePath(next[head], rest) }
}

function flagMap(argv: readonly string[]): Record<string, string[]> {
  const map: Record<string, string[]> = {}
  for (const arg of argv.slice(2)) {
    if (!arg.startsWith("--")) throw new Error(`unexpected positional subprocess argument ${JSON.stringify(arg)}`)
    const at = arg.indexOf("=")
    const name = at === -1 ? arg.slice(2) : arg.slice(2, at)
    const value = at === -1 ? "true" : arg.slice(at + 1)
    map[name] = [...(map[name] ?? []), value]
  }
  return map
}

export function verifyActionRun(entry: GwsActionCase, observation: GwsActionObservation): void {
  assert.equal(observation.account, entry.account, `action ${entry.id} account`)
  const expectedAfter = applyExpectedTransition(observation.beforeState, entry.expectedState)
  assert.deepStrictEqual(observation.afterState, expectedAfter, `action ${entry.id} complete state readback`)
  const outsideBefore = withoutStatePath(observation.beforeState, entry.expectedState.path)
  const outsideAfter = withoutStatePath(observation.afterState, entry.expectedState.path)
  assert.deepStrictEqual(outsideAfter, outsideBefore, `action ${entry.id} changed state outside its declared path`)
  assert.equal(observation.answer.trust, "untrusted", `action ${entry.id} trust`)
  assert.deepStrictEqual(observation.answer.output, entry.expectedCommitOutput, `action ${entry.id} returned output`)

  if (entry.expectedArgv === null) {
    assert.equal(observation.calls.length, 0, `action ${entry.id} made unexpected subprocess calls`)
    return
  }
  assert.equal(observation.calls.length, 1, `action ${entry.id} subprocess dispatch count`)
  const call = observation.calls[0]!
  assert.deepStrictEqual(call.argv.slice(0, 2), entry.expectedArgv.slice(0, 2), `action ${entry.id} subprocess program`)
  assert.deepStrictEqual(flagMap(call.argv), flagMap(entry.expectedArgv), `action ${entry.id} exact subprocess flags`)
  assert.equal(call.tokenPresent, true, `action ${entry.id} token presence`)
  assert.equal(call.tokenInArgv, false, `action ${entry.id} token in argv`)
  assert.equal(call.telemetry, "0", `action ${entry.id} telemetry disabled`)
  const expectedTag = credentialTag(entry.account === "work" ? GWS_WORK_VALUE : GWS_PERSONAL_VALUE)
  assert.equal(call.tokenTag, expectedTag, `action ${entry.id} account token separation`)
}

export function verifyAccountWriteRun(entry: GwsAccountWriteCase, beforeState: unknown, afterState: unknown, output: unknown): void {
  const expectedAfter = applyExpectedTransition(beforeState, entry.expectedState)
  assert.deepStrictEqual(afterState, expectedAfter, `account write ${entry.method} complete state readback`)
  assert.equal(isRecord(output), true, `account write ${entry.method} output shape`)
  const record = output as Record<string, unknown>
  for (const [key, value] of Object.entries(entry.expectedOutput)) {
    assert.deepStrictEqual(record[key], value, `account write ${entry.method} output ${key}`)
  }
  if (entry.method === "accounts_add") {
    assert.equal(typeof record["addedAt"], "string", "accounts_add output addedAt")
    assert.match(String(record["addedAt"]), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u, "accounts_add output addedAt ISO")
  }
}

export function verifyNoEffect(beforeState: unknown, afterState: unknown, calls: readonly GwsCallRecord[]): void {
  assert.deepStrictEqual(afterState, beforeState, "refusal or replay changed complete synthetic state")
  assert.equal(calls.length, 0, "refusal or replay dispatched a provider subprocess")
}

export function verifyReplay(entry: GwsActionCase, answer: unknown, beforeState: unknown, afterState: unknown, calls: readonly GwsCallRecord[]): void {
  assert.deepStrictEqual(answer, {
    output: entry.expectedCommitOutput,
    trust: "untrusted",
  }, `action ${entry.id} replay answer`)
  verifyNoEffect(beforeState, afterState, calls)
}

export function verifyExportFile(path: string, content: string, bytes: number, sha256: string): void {
  const actual = content
  const actualBytes = Buffer.byteLength(actual)
  const actualSha = createHash("sha256").update(actual).digest("hex")
  assert.equal(actualBytes, bytes, `export bytes at ${path}`)
  assert.equal(actualSha, sha256, `export sha256 at ${path}`)
}

export function verifyCursorOverlap(
  walked: ReadonlyMap<string, Record<string, unknown>>,
  polled: readonly (Record<string, unknown> & { external_id: string })[],
  expected: { readonly oldId: string; readonly newId: string },
): void {
  const ids = polled.map((event) => event.external_id)
  assert.equal(new Set(ids).size, ids.length, "cursor poll repeated an event")
  const old = polled.find((event) => event.external_id === expected.oldId)
  assert.ok(old !== undefined, `cursor poll lost overlapping event ${expected.oldId}`)
  assert.deepStrictEqual(old, walked.get(expected.oldId), `cursor poll changed identity of overlapping event ${expected.oldId}`)
  assert.ok(polled.some((event) => event.external_id === expected.newId), `cursor poll lost new event ${expected.newId}`)
}
