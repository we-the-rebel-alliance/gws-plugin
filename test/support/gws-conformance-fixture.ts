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
 * with the controlled fake gwscli. `test/conformance/synthetic-fixture.ts` exports the public `createFixture` factory
 * that builds the trusted fixture through the caller's own `syntheticProviderFixture` factory.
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
export const GWS_ADDED_AT = "2027-01-02T12:34:56.789Z"
export const GWS_PAGE_PLUGIN = "@we-the-rebel-alliance/gws-plugin"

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
  readonly expectedPreviewReads?: readonly (readonly string[])[]
  readonly expectedPreview: GwsExpectedPreview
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
  readonly answer: unknown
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

export function initialGwsConnections(): Record<string, { readonly status: "ready"; readonly email: string }> {
  return {
    personal: { status: "ready", email: "personal@example.test" },
    work: { status: "ready", email: "work@example.test" },
  }
}

export function initialGwsState(
  options: GwsFixtureOptions = {},
  connections: Readonly<Record<string, { readonly status: "ready" | "needs_auth"; readonly email: string }>> = initialGwsConnections(),
): Record<string, unknown> {
  void options
  return {
    accounts: {
      work: initialGwsAccount("work"),
      personal: initialGwsAccount("personal"),
    },
    accountStore: { records: [gwsInitialDynamicRecord()] },
    connections: clone(connections),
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

export function gwsAddedDynamicRecord(): Record<string, unknown> {
  return {
    alias: GWS_ADDED_DYNAMIC_ALIAS,
    addedAt: GWS_ADDED_AT,
    label: "Conformance alias",
    ownerId: "mailto:conformance@example.test",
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

export interface GwsExpectedPreview {
  readonly output: Readonly<Record<string, unknown>>
  readonly changes: readonly string[]
  readonly reaches?: readonly { readonly id: string; readonly label?: string }[]
  readonly cost: string
}

const GWS_PREVIEW_TEMPLATE: Readonly<Record<string, GwsExpectedPreview>> = {
  "gws.write": {
  "output": {
    "operation": "drive.create_file",
    "service": "drive",
    "category": "write",
    "preview": {
      "command": "gwscli drive create_file",
      "args": [
        "gwscli",
        "drive",
        "create_file",
        "--title=[redacted]"
      ]
    }
  },
  "changes": [
    "write drive.create_file on work"
  ],
  "cost": "Counts against your Google Cloud project's Google Workspace quotas; gwscli itself has no separate tool charge."
},
  "gws.send": {
  "output": {
    "operation": "calendar.update_event",
    "service": "calendar",
    "category": "send",
    "preview": {
      "command": "gwscli calendar update_event",
      "args": [
        "gwscli",
        "calendar",
        "update_event",
        "--eventId=evt-7f3c9a",
        "--summary=[redacted]",
        "--addedAttachments=__ATTACHMENT__",
        "--removedAttachmentFileUrls=https://drive.google.com/file/d/example-old/view",
        "--addedAttendeeEmails=new.guest@example.test"
      ],
      "reaches": [
        "new.guest@example.test"
      ]
    }
  },
  "changes": [
    "send calendar.update_event on work",
    "Change the event evt-7f3c9a.",
    "Set the event title to \"Conformance review\".",
    "Invite attendee(s) new.guest@example.test to the event.",
    "Add attachment(s) __ATTACHMENT__ to the event.",
    "Remove attachment(s) https://drive.google.com/file/d/example-old/view from the event.",
    "Google's default mails all event guests (notificationLevel ALL).",
    "Read 1 local file"
  ],
  "cost": "Counts against your Google Cloud project's Google Workspace quotas; gwscli itself has no separate tool charge.",
  "reaches": [
    {
      "id": "new.guest@example.test"
    }
  ]
},
  "gws.share": {
  "output": {
    "operation": "drive.share_file",
    "service": "drive",
    "category": "share",
    "preview": {
      "command": "gwscli drive share_file",
      "args": [
        "gwscli",
        "drive",
        "share_file",
        "--fileId=file-example",
        "--role=reader",
        "--emailAddress=recipient@example.test"
      ],
      "reaches": [
        "recipient@example.test"
      ]
    }
  },
  "changes": [
    "Share the Drive file file-example with recipient@example.test as reader."
  ],
  "cost": "Counts against your Google Cloud project's Google Workspace quotas; gwscli itself has no separate tool charge.",
  "reaches": [
    {
      "id": "recipient@example.test"
    }
  ]
},
  "gws.delete": {
  "output": {
    "operation": "drive.trash_file",
    "service": "drive",
    "category": "delete",
    "preview": {
      "command": "gwscli drive trash_file",
      "args": [
        "gwscli",
        "drive",
        "trash_file",
        "--fileId=file-other"
      ]
    }
  },
  "changes": [
    "delete drive.trash_file on work"
  ],
  "cost": "Counts against your Google Cloud project's Google Workspace quotas; gwscli itself has no separate tool charge."
},
  "gws.export": {
  "output": {
    "operation": "drive.download_file_content",
    "service": "drive",
    "category": "export",
    "preview": {
      "command": "gwscli drive download_file_content",
      "args": [
        "gwscli",
        "drive",
        "download_file_content",
        "--fileId=file-example",
        "--destinationPath=__EXPORT__"
      ],
      "destinationPath": "__EXPORT__"
    }
  },
  "changes": [
    "export drive.download_file_content on work",
    "Write __EXPORT__"
  ],
  "cost": "Counts against your Google Cloud project's Google Workspace quotas; gwscli itself has no separate tool charge."
},
  "gws.revoke": {
  "output": {
    "account": "work",
    "revoked": true
  },
  "changes": [
    "Revoke the Google Workspace sign-in state and delete local audit metadata for account \"work\" only."
  ],
  "cost": "Revoking local sign-in state is free."
},
  "gws.mail.reply": {
  "output": {
    "threadId": "thread-example",
    "subject": "Re: Quarterly plan",
    "to": [
      "ana.silva@example.test"
    ],
    "body": "Thank you."
  },
  "changes": [
    "Send a reply to 1 person in the thread \"Re: Quarterly plan\".",
    "send gmail.reply on work",
    "To: ana.silva@example.test",
    "Body (10 chars): Thank you."
  ],
  "cost": "Counts against your Google Cloud project's Google Workspace quotas; gwscli itself has no separate tool charge.",
  "reaches": [
    {
      "id": "ana.silva@example.test"
    }
  ]
},
  "gws.mail.archive": {
  "output": {
    "threadId": "thread-example",
    "subject": "Quarterly plan",
    "from": "Ana Silva",
    "url": "https://mail.google.com/mail/u/0/#all/thread-example"
  },
  "changes": [
    "Remove the thread \"Quarterly plan\" from the inbox.",
    "write gmail.unlabel_thread on work"
  ],
  "cost": "Counts against your Google Cloud project's Google Workspace quotas; gwscli itself has no separate tool charge."
},
  "gws.mail.send": {
  "output": {
    "account": "work",
    "action": "gws.mail.send",
    "operation": "gmail.send_message",
    "category": "send",
    "subject": "Conformance send",
    "to": [
      "recipient@example.test"
    ],
    "cc": [
      "copy@example.test"
    ],
    "bcc": [
      "blind@example.test"
    ],
    "body": "Body text."
  },
  "changes": [
    "Send \"Conformance send\" to 1 recipient(s).",
    "To: recipient@example.test",
    "Cc: copy@example.test",
    "Bcc: blind@example.test",
    "Body (10 chars): Body text.",
    "send gmail.send_message on work"
  ],
  "cost": "Counts against your Google Cloud project's Google Workspace quotas; gwscli itself has no separate tool charge.",
  "reaches": [
    {
      "id": "recipient@example.test"
    },
    {
      "id": "copy@example.test",
      "label": "cc"
    },
    {
      "id": "blind@example.test",
      "label": "bcc"
    }
  ]
},
  "gws.mail.forward": {
  "output": {
    "account": "work",
    "action": "gws.mail.forward",
    "operation": "gmail.forward",
    "category": "send",
    "messageId": "message-example",
    "to": [
      "recipient@example.test"
    ],
    "forwardText": "FYI"
  },
  "changes": [
    "Forward the message message-example to 1 recipient(s).",
    "To: recipient@example.test",
    "Forward note (3 chars): FYI",
    "send gmail.forward on work"
  ],
  "cost": "Counts against your Google Cloud project's Google Workspace quotas; gwscli itself has no separate tool charge.",
  "reaches": [
    {
      "id": "recipient@example.test"
    }
  ]
},
  "gws.mail.draft": {
  "output": {
    "account": "work",
    "action": "gws.mail.draft",
    "operation": "gmail.create_draft",
    "category": "write"
  },
  "changes": [
    "Save a draft titled \"Conformance draft\".",
    "write gmail.create_draft on work"
  ],
  "cost": "Counts against your Google Cloud project's Google Workspace quotas; gwscli itself has no separate tool charge.",
  "reaches": [
    {
      "id": "recipient@example.test"
    }
  ]
},
  "gws.mail.label": {
  "output": {
    "account": "work",
    "action": "gws.mail.label",
    "operation": "gmail.label_thread",
    "category": "write"
  },
  "changes": [
    "Label the thread thread-example with 1 label(s).",
    "write gmail.label_thread on work"
  ],
  "cost": "Counts against your Google Cloud project's Google Workspace quotas; gwscli itself has no separate tool charge."
},
  "gws.mail.trash": {
  "output": {
    "account": "work",
    "action": "gws.mail.trash",
    "operation": "gmail.trash_thread",
    "category": "delete"
  },
  "changes": [
    "Move the thread thread-example to the trash.",
    "delete gmail.trash_thread on work"
  ],
  "cost": "Counts against your Google Cloud project's Google Workspace quotas; gwscli itself has no separate tool charge."
},
  "gws.calendar.rsvp": {
  "output": {
    "account": "work",
    "action": "gws.calendar.rsvp",
    "operation": "calendar.respond_to_event",
    "category": "send",
    "responseComment": "I will attend."
  },
  "changes": [
    "Answer the invitation evt-7f3c9a with \"accepted\".",
    "Comment (14 chars): I will attend.",
    "Google will notify the organiser (ana.silva@example.test).",
    "send calendar.respond_to_event on work"
  ],
  "cost": "Counts against your Google Cloud project's Google Workspace quotas; gwscli itself has no separate tool charge.",
  "reaches": [
    {
      "id": "ana.silva@example.test",
      "label": "organiser"
    }
  ]
},
  "gws.calendar.propose-time": {
  "output": {
    "account": "work",
    "action": "gws.calendar.propose-time",
    "operation": "calendar.respond_to_event",
    "category": "send",
    "responseStatus": "tentative",
    "responseComment": "Proposed new time: 2027-01-05T10:00:00Z to 2027-01-05T10:30:00Z (UTC). Conformance proposal"
  },
  "changes": [
    "Propose another time for invitation evt-7f3c9a by answering \"tentative\" with a comment (this does not move the event).",
    "Comment (91 chars): Proposed new time: 2027-01-05T10:00:00Z to 2027-01-05T10:30:00Z (UTC). Conformance proposal",
    "Google will notify the organiser (ana.silva@example.test).",
    "send calendar.respond_to_event on work"
  ],
  "cost": "Counts against your Google Cloud project's Google Workspace quotas; gwscli itself has no separate tool charge.",
  "reaches": [
    {
      "id": "ana.silva@example.test",
      "label": "organiser"
    }
  ]
},
  "gws.calendar.event-create": {
  "output": {
    "account": "work",
    "action": "gws.calendar.event-create",
    "operation": "calendar.create_event",
    "category": "send"
  },
  "changes": [
    "Create the event \"Conformance review\" from 2027-01-06T10:00:00Z to 2027-01-06T11:00:00Z.",
    "send calendar.create_event on work"
  ],
  "cost": "Counts against your Google Cloud project's Google Workspace quotas; gwscli itself has no separate tool charge.",
  "reaches": [
    {
      "id": "guest@example.test"
    },
    {
      "id": "second@example.test"
    }
  ]
},
  "gws.calendar.event-update": {
  "output": {
    "account": "work",
    "action": "gws.calendar.event-update",
    "operation": "calendar.update_event",
    "category": "send"
  },
  "changes": [
    "Change the event evt-7f3c9a. Set the event title to \"Quarterly review, moved\". Set the event location to \"Room 5\". Invite attendee(s) new.guest@example.test to the event. Remove attendee(s) sam.okafor@example.test from the event; they will be removed from its guest list.",
    "Google will mail 1 existing guest(s) (notificationLevel ALL).",
    "send calendar.update_event on work",
    "Change the event evt-7f3c9a.",
    "Set the event title to \"Quarterly review, moved\".",
    "Set the event location to \"Room 5\".",
    "Invite attendee(s) new.guest@example.test to the event.",
    "Remove attendee(s) sam.okafor@example.test from the event; they will be removed from its guest list."
  ],
  "cost": "Counts against your Google Cloud project's Google Workspace quotas; gwscli itself has no separate tool charge.",
  "reaches": [
    {
      "id": "new.guest@example.test"
    },
    {
      "id": "sam.okafor@example.test",
      "label": "guest"
    }
  ]
},
  "gws.calendar.event-delete": {
  "output": {
    "account": "work",
    "action": "gws.calendar.event-delete",
    "operation": "calendar.delete_event",
    "category": "delete"
  },
  "changes": [
    "Delete the event evt-7f3c9a.",
    "Google will mail 1 guest(s) (notificationLevel ALL).",
    "delete calendar.delete_event on work"
  ],
  "cost": "Counts against your Google Cloud project's Google Workspace quotas; gwscli itself has no separate tool charge.",
  "reaches": [
    {
      "id": "sam.okafor@example.test",
      "label": "guest"
    }
  ]
},
  "gws.chat.send": {
  "output": {
    "account": "work",
    "action": "gws.chat.send",
    "operation": "chat.send_message",
    "category": "send"
  },
  "changes": [
    "Send the Chat message \"Conformance message.\" to the Chat conversation spaces/AAAA in thread spaces/AAAA/threads/t1.",
    "send chat.send_message on work",
    "Recipients unknown: Chat recipients are a conversation or message id, not an email address"
  ],
  "cost": "Counts against your Google Cloud project's Google Workspace quotas; gwscli itself has no separate tool charge.",
  "reaches": [
    {
      "id": "spaces/AAAA"
    }
  ]
},
  "gws.chat.react": {
  "output": {
    "account": "work",
    "action": "gws.chat.react",
    "operation": "chat.add_reaction",
    "category": "send"
  },
  "changes": [
    "React to the Chat message spaces/AAAA/messages/msg-1 with 👍.",
    "send chat.add_reaction on work",
    "Recipients unknown: Chat recipients are a conversation or message id, not an email address"
  ],
  "cost": "Counts against your Google Cloud project's Google Workspace quotas; gwscli itself has no separate tool charge.",
  "reaches": [
    {
      "id": "spaces/AAAA/messages/msg-1"
    }
  ]
},
  "gws.chat.mark-read": {
  "output": {
    "account": "work",
    "action": "gws.chat.mark-read",
    "operation": "chat.mark_as_read",
    "category": "write"
  },
  "changes": [
    "Mark 1 Chat conversation(s) read.",
    "write chat.mark_as_read on work"
  ],
  "cost": "Counts against your Google Cloud project's Google Workspace quotas; gwscli itself has no separate tool charge."
},
  "gws.tasks.create": {
  "output": {
    "account": "work",
    "action": "gws.tasks.create",
    "operation": "tasks.create_task",
    "category": "write"
  },
  "changes": [
    "Add the task \"Conformance task\".",
    "write tasks.create_task on work"
  ],
  "cost": "Counts against your Google Cloud project's Google Workspace quotas; gwscli itself has no separate tool charge."
},
  "gws.tasks.complete": {
  "output": {
    "account": "work",
    "action": "gws.tasks.complete",
    "operation": "tasks.complete_task",
    "category": "write"
  },
  "changes": [
    "Complete the task task-1.",
    "write tasks.complete_task on work"
  ],
  "cost": "Counts against your Google Cloud project's Google Workspace quotas; gwscli itself has no separate tool charge."
},
  "gws.tasks.delete": {
  "output": {
    "account": "work",
    "action": "gws.tasks.delete",
    "operation": "tasks.delete_task",
    "category": "delete"
  },
  "changes": [
    "Delete the task task-1 and the whole recurring series (Google cannot restore a deleted series).",
    "delete tasks.delete_task on work",
    "Google cannot restore a deleted recurring series."
  ],
  "cost": "Counts against your Google Cloud project's Google Workspace quotas; gwscli itself has no separate tool charge."
},
  "gws.drive.share": {
  "output": {
    "account": "work",
    "action": "gws.drive.share",
    "operation": "drive.share_file",
    "category": "share"
  },
  "changes": [
    "Share the Drive file file-example with recipient@example.test as reader."
  ],
  "cost": "Counts against your Google Cloud project's Google Workspace quotas; gwscli itself has no separate tool charge.",
  "reaches": [
    {
      "id": "recipient@example.test"
    }
  ]
},
  "gws.drive.comment": {
  "output": {
    "account": "work",
    "action": "gws.drive.comment",
    "operation": "drive.add_comment_reply",
    "category": "send",
    "commentId": "comment-1",
    "fileId": "file-example",
    "replyContent": "Thank you."
  },
  "changes": [
    "Reply to the comment comment-1 on the Drive file file-example.",
    "Comment (10 chars): Thank you.",
    "send drive.add_comment_reply on work",
    "Recipients unknown: the comment's audience is not named in the input"
  ],
  "cost": "Counts against your Google Cloud project's Google Workspace quotas; gwscli itself has no separate tool charge.",
  "reaches": [
    {
      "id": "the comment's audience"
    }
  ]
},
  "gws.drive.trash": {
  "output": {
    "account": "work",
    "action": "gws.drive.trash",
    "operation": "drive.trash_file",
    "category": "delete"
  },
  "changes": [
    "Move the Drive file file-other to the trash.",
    "delete drive.trash_file on work"
  ],
  "cost": "Counts against your Google Cloud project's Google Workspace quotas; gwscli itself has no separate tool charge."
},
  "gws.docs.update": {
  "output": {
    "account": "work",
    "action": "gws.docs.update",
    "operation": "docs.update_doc",
    "category": "write"
  },
  "changes": [
    "Apply 1 change(s) to the Google Doc document-example.",
    "Change 1: insertText \"Conformance update.\" (19 chars) at index 1",
    "write docs.update_doc on work"
  ],
  "cost": "Counts against your Google Cloud project's Google Workspace quotas; gwscli itself has no separate tool charge."
},
  "gws.sheets.append": {
  "output": {
    "account": "work",
    "action": "gws.sheets.append",
    "operation": "sheets.append_values",
    "category": "write"
  },
  "changes": [
    "Append 2 row(s) to sheet-example at Sheet1!A1: [\"one,two\",\"three,four\"].",
    "write sheets.append_values on work"
  ],
  "cost": "Counts against your Google Cloud project's Google Workspace quotas; gwscli itself has no separate tool charge."
},
  "gws.slides.update": {
  "output": {
    "account": "work",
    "action": "gws.slides.update",
    "operation": "slides.update_presentation",
    "category": "write"
  },
  "changes": [
    "Apply 1 change(s) to the Google Slides presentation presentation-example.",
    "Change 1: createSlide: {\"createSlide\":{}}",
    "write slides.update_presentation on work"
  ],
  "cost": "Counts against your Google Cloud project's Google Workspace quotas; gwscli itself has no separate tool charge."
},
}

function replacePreviewTokens(value: unknown, tokens: Readonly<Record<string, string>>): unknown {
  if (typeof value === "string") {
    let next = value
    for (const [token, replacement] of Object.entries(tokens)) next = next.replaceAll(token, replacement)
    return next
  }
  if (Array.isArray(value)) return value.map((item) => replacePreviewTokens(item, tokens))
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, replacePreviewTokens(item, tokens)]))
  }
  return value
}

export function gwsPreviewExpectations(options: GwsFixtureOptions = {}): Readonly<Record<string, GwsExpectedPreview>> {
  const tokens = {
    __ATTACHMENT__: options.attachmentPath ?? GWS_DEFAULT_ATTACHMENT_PATH,
    __EXPORT__: options.exportPath ?? GWS_DEFAULT_EXPORT_PATH,
  }
  return replacePreviewTokens(GWS_PREVIEW_TEMPLATE, tokens) as Readonly<Record<string, GwsExpectedPreview>>
}

export function gwsActionCases(options: GwsFixtureOptions = {}): readonly GwsActionCase[] {
  const attachmentPath = options.attachmentPath ?? GWS_DEFAULT_ATTACHMENT_PATH
  const exportPath = options.exportPath ?? GWS_DEFAULT_EXPORT_PATH
  const docsRequest = JSON.stringify({ insertText: { text: "Conformance update.", location: { index: 1 } } })
  const slidesRequest = JSON.stringify({ createSlide: {} })
  const responseComment = "I will attend."
  const proposedTimeComment = "Proposed new time: 2027-01-05T10:00:00Z to 2027-01-05T10:30:00Z (UTC). Conformance proposal"
  const accountPath = ["accounts", "work"] as const
  const previews = gwsPreviewExpectations({ attachmentPath, exportPath })
  const cases: Omit<GwsActionCase, "expectedPreview">[] = [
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
        result: { id: "file-created-3", title: "Conformance report" },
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
        `--addedAttachments=${attachmentPath}`,
        "--addedAttendeeEmails=new.guest@example.test",
        "--eventId=evt-7f3c9a",
        `--removedAttachmentFileUrls=${GWS_OLD_ATTACHMENT}`,
        "--summary=Conformance review",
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
        "--emailAddress=recipient@example.test",
        "--fileId=file-example",
        "--role=reader",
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
      expectedArgv: [
        "drive",
        "download_file_content",
        `--destinationPath=${exportPath}`,
        "--fileId=file-example",
      ],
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
        path: ["connections", "work", "status"],
        before: "ready",
        after: "needs_auth",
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
      expectedPreviewReads: [["gmail", "get_thread", "--threadId=thread-example", "--messageFormat=metadata"]],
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
      expectedArgv: [
        "gmail",
        "unlabel_thread",
        "--threadId=thread-example",
        "--labelIds=INBOX",
      ],
      expectedCommitOutput: {
        threadId: "thread-example",
        subject: "Quarterly plan",
        from: "Ana Silva",
        url: "https://mail.google.com/mail/u/0/#all/thread-example",
      },
      expectedPreviewReads: [["gmail", "get_thread", "--threadId=thread-example", "--messageFormat=metadata"]],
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
        "--bcc=blind@example.test",
        "--body=Body text.",
        "--cc=copy@example.test",
        "--subject=Conformance send",
        "--to=recipient@example.test",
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
            id: "msg-example",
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
        "--forwardText=FYI",
        "--messageId=message-example",
        "--to=recipient@example.test",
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
            id: "msg-forward-example",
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
        "--body=Draft body.",
        "--subject=Conformance draft",
        "--to=recipient@example.test",
      ],
      expectedCommitOutput: {
        account: "work",
        action: "gws.mail.draft",
        operation: "gmail.create_draft",
        category: "write",
        result: { id: "draft-1", message: { id: "message-draft-1" } },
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
      expectedArgv: [
        "gmail",
        "label_thread",
        "--labelIds=Label_1",
        "--threadId=thread-example",
      ],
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
        `--responseComment=${responseComment}`,
        "--responseStatus=accepted",
      ],
      expectedCommitOutput: {
        account: "work",
        action: "gws.calendar.rsvp",
        operation: "calendar.respond_to_event",
        category: "send",
        result: { id: "response-1", responseStatus: "accepted" },
      },
      expectedPreviewReads: [["calendar", "get_event", "--eventId=evt-7f3c9a"]],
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
        `--responseComment=${proposedTimeComment}`,
        "--responseStatus=tentative",
      ],
      expectedCommitOutput: {
        account: "work",
        action: "gws.calendar.propose-time",
        operation: "calendar.respond_to_event",
        category: "send",
        result: { id: "response-1", responseStatus: "tentative" },
      },
      expectedPreviewReads: [["calendar", "get_event", "--eventId=evt-7f3c9a"]],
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
        "--addGoogleMeetUrl",
        "--allDay=false",
        "--attendeeEmails=guest@example.test",
        "--attendees=second@example.test",
        "--calendarId=primary",
        "--description=Conformance event",
        "--endTime=2027-01-06T11:00:00Z",
        "--location=Room 5",
        "--startTime=2027-01-06T10:00:00Z",
        "--summary=Conformance review",
        "--timeZone=UTC",
      ],
      expectedCommitOutput: {
        account: "work",
        action: "gws.calendar.event-create",
        operation: "calendar.create_event",
        category: "send",
        result: { id: "evt-created-2", summary: "Conformance review" },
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
        "--addedAttendeeEmails=new.guest@example.test",
        "--eventId=evt-7f3c9a",
        "--location=Room 5",
        "--removedAttendeeEmails=sam.okafor@example.test",
        "--summary=Quarterly review, moved",
      ],
      expectedCommitOutput: {
        account: "work",
        action: "gws.calendar.event-update",
        operation: "calendar.update_event",
        category: "send",
        result: { id: "evt-7f3c9a" },
      },
      expectedPreviewReads: [["calendar", "get_event", "--eventId=evt-7f3c9a"]],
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
      expectedPreviewReads: [["calendar", "get_event", "--eventId=evt-7f3c9a"]],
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
        result: { name: "spaces/AAAA/messages/chat-message-1" },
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
      expectedArgv: [
        "chat",
        "add_reaction",
        "--emoji=👍",
        "--messageId=spaces/AAAA/messages/msg-1",
      ],
      expectedCommitOutput: {
        account: "work",
        action: "gws.chat.react",
        operation: "chat.add_reaction",
        category: "send",
        result: { name: "spaces/AAAA/messages/msg-1/reactions/chat-reaction-1" },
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
        "--deadlineDate=2027-01-10",
        "--description=Finish the check",
        "--scheduledDate=2027-01-09",
        "--taskListId=@default",
        "--title=Conformance task",
      ],
      expectedCommitOutput: {
        account: "work",
        action: "gws.tasks.create",
        operation: "tasks.create_task",
        category: "write",
        result: { id: "task-new-2", title: "Conformance task" },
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
      expectedArgv: [
        "tasks",
        "delete_task",
        "--deleteSeries",
        "--taskId=task-1",
      ],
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
        "--emailAddress=recipient@example.test",
        "--fileId=file-example",
        "--role=reader",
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
        result: { id: "comment-1" },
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
      expectedArgv: [
        "docs",
        "update_doc",
        "--documentId=document-example",
        `--requests=${docsRequest}`,
      ],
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
        "--range=Sheet1!A1",
        "--spreadsheetId=sheet-example",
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
  return cases.map((entry) => ({ ...entry, expectedPreview: previews[entry.id]! }))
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
        addedAt: GWS_ADDED_AT,
        label: "Conformance alias",
        ownerId: "mailto:conformance@example.test",
        problems: [],
      },
      expectedState: {
        path: ["accountStore", "records"],
        before: [gwsInitialDynamicRecord()],
        after: [gwsInitialDynamicRecord(), gwsAddedDynamicRecord()],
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
        path: ["accountStore", "records"],
        before: [gwsInitialDynamicRecord()],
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

export function verifyPreviewAnswer(entry: GwsActionCase, answer: unknown): void {
  assert.equal(isRecord(answer), true, `preview ${entry.id} is an object`)
  const preview = answer as Record<string, unknown>
  const expected = entry.expectedPreview
  const keys = ["changes", "cost", "method", "output", "planId", "trust", ...(expected.reaches === undefined ? [] : ["reaches"])].sort()
  assert.deepStrictEqual(Object.keys(preview).sort(), keys, `preview ${entry.id} has exact keys`)
  assert.equal(isNonEmptyString(preview["planId"]), true, `preview ${entry.id} planId is nonempty`)
  assert.equal(preview["method"], entry.commitMethod, `preview ${entry.id} method`)
  assert.equal(preview["trust"], "untrusted", `preview ${entry.id} trust`)
  assert.deepStrictEqual(preview["output"], expected.output, `preview ${entry.id} exact output`)
  assert.deepStrictEqual(preview["changes"], expected.changes, `preview ${entry.id} exact changes`)
  assert.equal(preview["cost"], expected.cost, `preview ${entry.id} exact cost`)
  if (expected.reaches === undefined) assert.equal(Object.hasOwn(preview, "reaches"), false, `preview ${entry.id} has no reaches`)
  else assert.deepStrictEqual(preview["reaches"], expected.reaches, `preview ${entry.id} exact reaches`)
}

export function verifyActionRun(entry: GwsActionCase, observation: GwsActionObservation): void {
  assert.equal(observation.account, entry.account, `action ${entry.id} account`)
  const expectedAfter = applyExpectedTransition(observation.beforeState, entry.expectedState)
  assert.deepStrictEqual(observation.afterState, expectedAfter, `action ${entry.id} complete state readback`)
  const outsideBefore = withoutStatePath(observation.beforeState, entry.expectedState.path)
  const outsideAfter = withoutStatePath(observation.afterState, entry.expectedState.path)
  assert.deepStrictEqual(outsideAfter, outsideBefore, `action ${entry.id} changed state outside its declared path`)
  assert.deepStrictEqual(
    observation.answer,
    { output: entry.expectedCommitOutput, trust: "untrusted" },
    `action ${entry.id} complete commit answer`,
  )

  if (entry.expectedArgv === null) {
    assert.equal(observation.calls.length, 0, `action ${entry.id} made unexpected subprocess calls`)
    return
  }
  assert.equal(observation.calls.length, 1, `action ${entry.id} subprocess dispatch count`)
  const call = observation.calls[0]!
  assert.deepStrictEqual(call.argv, entry.expectedArgv, `action ${entry.id} exact subprocess argv`)
  assert.equal(call.tokenPresent, true, `action ${entry.id} token presence`)
  assert.equal(call.tokenInArgv, false, `action ${entry.id} token in argv`)
  assert.equal(call.telemetry, "0", `action ${entry.id} telemetry disabled`)
  const expectedTag = credentialTag(entry.account === "work" ? GWS_WORK_VALUE : GWS_PERSONAL_VALUE)
  assert.equal(call.tokenTag, expectedTag, `action ${entry.id} account token separation`)
}

export function verifyAccountWriteRun(entry: GwsAccountWriteCase, beforeState: unknown, afterState: unknown, output: unknown): void {
  const expectedAfter = applyExpectedTransition(beforeState, entry.expectedState)
  assert.deepStrictEqual(afterState, expectedAfter, `account write ${entry.method} complete state readback`)
  assert.deepStrictEqual(output, entry.expectedOutput, `account write ${entry.method} exact output`)
}

export interface GwsExpectedAttempt {
  readonly argv: readonly string[]
  readonly account?: "work" | "personal"
}

export function verifySubprocessAttempts(label: string, calls: readonly GwsCallRecord[], expected: readonly GwsExpectedAttempt[]): void {
  assert.equal(calls.length, expected.length, `${label} left ${calls.length} subprocess attempts, expected ${expected.length}`)
  for (const [index, call] of calls.entries()) {
    const wanted = expected[index]!
    assert.deepStrictEqual(call.argv, wanted.argv, `${label} attempt ${index + 1} exact argv`)
    assert.equal(call.telemetry, "0", `${label} attempt ${index + 1} telemetry disabled`)
    assert.equal(call.tokenInArgv, false, `${label} attempt ${index + 1} token in argv`)
    if (wanted.account === undefined) {
      assert.equal(call.tokenPresent, false, `${label} attempt ${index + 1} probe token absence`)
      assert.equal(call.tokenTag, null, `${label} attempt ${index + 1} probe token tag`)
    } else {
      assert.equal(call.tokenPresent, true, `${label} attempt ${index + 1} token presence`)
      assert.equal(
        call.tokenTag,
        credentialTag(wanted.account === "work" ? GWS_WORK_VALUE : GWS_PERSONAL_VALUE),
        `${label} attempt ${index + 1} account token separation`,
      )
    }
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

export interface GwsCursorPageExpectation {
  readonly source: "gmail" | "drive" | "calendar" | "chat"
  readonly account: "work" | "personal"
  readonly owner: { readonly id: string; readonly label: string }
  readonly events: readonly Record<string, unknown>[]
  readonly more: boolean
  readonly asOf: string
  readonly scope?: Readonly<Record<string, string | readonly string[]>>
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== ""
}

/** Check one complete events page, with typed nonempty fields, exact events, owner, account, source and no extras. */
export function verifyCursorPage(actual: unknown, expected: GwsCursorPageExpectation): void {
  assert.equal(isRecord(actual), true, "cursor page is an object")
  const page = actual as Record<string, unknown>
  const expectedKeys = ["account", "asOf", "cursor", "events", "more", "owner", "plugin", "source", "trust", ...(expected.scope === undefined ? [] : ["scope"])].sort()
  assert.deepStrictEqual(Object.keys(page).sort(), expectedKeys, "cursor page has no unexpected keys")
  assert.equal(page["source"], expected.source, "cursor page source")
  assert.equal(page["account"], expected.account, "cursor page account")
  assert.equal(page["trust"], "untrusted", "cursor page trust")
  assert.equal(page["plugin"], GWS_PAGE_PLUGIN, "cursor page plugin")
  assert.equal(page["more"], expected.more, "cursor page more flag")
  assert.equal(isNonEmptyString(page["cursor"]), true, "cursor page cursor is typed nonempty")
  assert.equal(typeof page["asOf"], "string", "cursor page asOf is a string")
  const asOf = page["asOf"] as string
  assert.match(asOf, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u, "cursor page asOf is UTC ISO")
  assert.equal(Number.isFinite(Date.parse(asOf)) && new Date(asOf).toISOString() === asOf, true, "cursor page asOf is a valid timestamp")
  assert.equal(asOf, expected.asOf, "cursor page asOf equals the independent expected timestamp")
  if (expected.scope !== undefined) assert.deepStrictEqual(page["scope"], expected.scope, "cursor page canonical scope")
  assert.equal(isRecord(page["owner"]), true, "cursor page owner shape")
  const owner = page["owner"] as Record<string, unknown>
  assert.deepStrictEqual(Object.keys(owner).sort(), ["id", "label"], "cursor page owner keys")
  assert.equal(isNonEmptyString(owner["id"]), true, "cursor page owner id")
  assert.equal(isNonEmptyString(owner["label"]), true, "cursor page owner label")
  assert.deepStrictEqual(owner, expected.owner, "cursor page owner")
  assert.equal(Array.isArray(page["events"]), true, "cursor page events array")
  const events = page["events"] as unknown[]
  assert.ok(events.length > 0, "cursor page events are nonempty")
  assert.equal(expected.events.length, events.length, "cursor page event count")
  const ids: string[] = []
  let previousTime = Number.NEGATIVE_INFINITY
  for (const [index, rawEvent] of events.entries()) {
    assert.equal(isRecord(rawEvent), true, `cursor event ${index} shape`)
    const event = rawEvent as Record<string, unknown>
    assert.equal(event["source"], expected.source, `cursor event ${index} source`)
    assert.equal(event["account"], expected.account, `cursor event ${index} account`)
    assert.equal(isNonEmptyString(event["external_id"]), true, `cursor event ${index} external_id`)
    assert.equal(isNonEmptyString(event["kind"]), true, `cursor event ${index} kind`)
    assert.equal(isNonEmptyString(event["hash"]), true, `cursor event ${index} hash`)
    assert.match(String(event["hash"]), /^sha256:[0-9a-f]{64}$/u, `cursor event ${index} hash shape`)
    assert.equal(typeof event["title"], "string", `cursor event ${index} title type`)
    assert.equal(typeof event["text"], "string", `cursor event ${index} text type`)
    assert.equal(Array.isArray(event["actors"]), true, `cursor event ${index} actors`)
    assert.equal(Array.isArray(event["labels"]), true, `cursor event ${index} labels`)
    const time = Date.parse(String(event["occurred_at"]))
    assert.equal(Number.isFinite(time), true, `cursor event ${index} occurred_at`)
    assert.ok(time >= previousTime, `cursor event ${index} order`)
    previousTime = time
    ids.push(String(event["external_id"]))
    assert.deepStrictEqual(event, expected.events[index], `cursor event ${index} complete identity`)
  }
  assert.equal(new Set(ids).size, ids.length, "cursor page has no duplicate event id")
}

/** Check the complete ordered walk, with every expected id present once and no dropped or extra event. */
export function verifyCursorWalk(
  walked: ReadonlyMap<string, Record<string, unknown>>,
  pages: readonly Record<string, unknown>[],
): void {
  const ordered = pages.flatMap((page) => (page["events"] as Record<string, unknown>[]).map((event) => String(event["external_id"])))
  assert.deepStrictEqual([...walked.keys()], ordered, "cursor walk preserves ordered complete event ids")
  assert.equal(new Set(ordered).size, ordered.length, "cursor walk drops no duplicate or repeated id")
  for (const page of pages) {
    for (const event of page["events"] as Record<string, unknown>[]) {
      assert.deepStrictEqual(event, walked.get(String(event["external_id"])), "cursor walk event identity")
    }
  }
}
