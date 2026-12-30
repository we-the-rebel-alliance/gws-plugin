#!/usr/bin/env node
/**
 * Regenerate the manifest's method, source and action declarations from the code that serves them.
 *
 * `package.json#capabilities` names every method, source and action; the handler table, the source modules and the
 * action modules are the truth about what each one takes and answers. This script reads both and writes the
 * declarations back, so a handler's input, its class and its operations cannot drift from the manifest.
 *
 * Usage:
 *   node scripts/generate-capabilities.mjs          write package.json
 *   node scripts/generate-capabilities.mjs --check  report drift only
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { build } from "esbuild"

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..")
const PACKAGE = join(ROOT, "package.json")

/* The plugin's own modules are TypeScript, so they are bundled once into a temporary file this script imports. */
const staging = mkdtempSync(join(tmpdir(), "gws-capabilities-"))
const entry = join(staging, "entry.ts")
writeFileSync(
  entry,
  [
    `export * as schemas from "${join(ROOT, "src/handlers/schemas.ts")}"`,
  ].join("\n"),
)
const bundled = join(staging, "entry.mjs")
await build({ entryPoints: [entry], outfile: bundled, bundle: true, format: "esm", platform: "node", logLevel: "silent" })
const { schemas } = await import(pathToFileURL(bundled).href)
rmSync(staging, { recursive: true, force: true })

/* The command catalogue, read the way the plugin reads it. */
const catalogue = JSON.parse(readFileSync(join(ROOT, "manifest", "generated.json"), "utf8"))

/** The commands a method of one class may name: the plugin's own rule, a persistent download being its own class. */
function operationsFor(category) {
  return catalogue.commands
    .filter((entry) => (category === "export" ? entry.id === "drive.download_file_content" : entry.category === category && entry.id !== "drive.download_file_content"))
    .map((entry) => entry.id)
    .concat(category === "read" || category === "export" ? ["drive.download_file_content"] : category === "share" ? ["drive.update_file"] : [])
    .filter((id, index, all) => all.indexOf(id) === index)
    .sort()
}

/** Every class action: its plan and commit names, its class, its effect and its one description. */
const CLASS_ACTIONS = [
  { class: "write", effects: ["local"], title: "Write Workspace content", preview: "plan_write", commit: "commit_write", description: "Plan and commit one Workspace change the plugin owns: a document, a sheet, a file, a calendar event or a service setting." },
  { class: "send", effects: ["notify"], title: "Send with Workspace", preview: "plan_send", commit: "commit_send", description: "Plan and commit one Workspace act that reaches someone: a Chat message, a reaction or a calendar event that notifies its guests." },
  { class: "share", effects: ["notify"], title: "Change access", preview: "plan_share", commit: "commit_share", description: "Plan and commit one access change: a Drive permission, a calendar's access rule, a Chat membership or a mail delegation." },
  { class: "delete", effects: ["irreversible"], title: "Delete Workspace content", preview: "plan_delete", commit: "commit_delete", description: "Plan and commit one deletion, such as a file, a calendar event, a label or a draft." },
  { class: "export", effects: ["local"], title: "Export a file", preview: "plan_export", commit: "commit_export", description: "Plan and commit one export: write the bytes of a Drive file or another account resource to a local path." },
  { class: "revoke", effects: ["local"], title: "Revoke sign-in", preview: "plan_revoke", commit: "commit_revoke", description: "Preview and commit revoking one account alias's local sign-in state and deleting its local audit metadata." },
]

/** The six generic classes the catalogue serves, each with its plan and commit methods. */
const methodTable = () => {
  const methods = {
    status: { class: "read", accounts: "none" },
    accounts_list: { class: "read", accounts: "none" },
    accounts_add: { class: "admin", effect: "ask", accounts: "none" },
    accounts_remove: { class: "admin", effect: "ask", accounts: "none" },
    catalog: { class: "read", accounts: "optional" },
    schema: { class: "read", accounts: "optional" },
    read: { class: "read", accounts: "optional", operations: operationsFor("read") },
    probe: { class: "read", accounts: "optional", operations: ["people.get_user_profile"] },
    events_list: {
      class: "read",
      accounts: "optional",
      operations: [
        "chat.list_messages",
        "chat.search_conversations",
        "calendar.list_calendars",
        "calendar.list_events",
        "drive.search_files",
        "gmail.get_thread",
        "gmail.search_threads",
      ],
    },
    gmail_attention: { class: "read", accounts: "optional", operations: ["gmail.get_thread", "gmail.search_threads"] },
    calendar_today: { class: "read", accounts: "optional", operations: ["calendar.list_calendars", "calendar.list_events"] },
    images_read: { class: "read", accounts: "optional", operations: ["drive.download_file_content", "drive.get_file_metadata"] },
    doc_read: { class: "read", accounts: "optional", operations: ["drive.read_file_content"] },
    tasks_list: { class: "read", accounts: "optional", operations: ["tasks.list_tasks"] },
    people_list: { class: "read", accounts: "optional", operations: ["people.search_contacts"] },
  }
  const ASK_COMMITS = new Set(["send", "share", "delete", "export"])
  for (const category of ["write", "send", "share", "delete", "export"]) {
    methods[`plan_${category}`] = { class: "read", accounts: "optional", plans: true, operations: operationsFor(category) }
    methods[`commit_${category}`] = {
      class: category,
      accounts: "none",
      commits: `plan_${category}`,
      ...(ASK_COMMITS.has(category) ? { effect: "ask" } : {}),
      operations: operationsFor(category),
    }
  }
  methods.plan_revoke = { class: "read", accounts: "optional", plans: true }
  methods.commit_revoke = { class: "write", accounts: "none", commits: "plan_revoke" }
  for (const [preview, commit, action] of TYPED) {
    const category = TYPED_CLASS[action]
    const effects = TYPED_EFFECTS[action]
    methods[preview] = { class: "read", accounts: "optional", plans: true, operations: [TYPED_OPERATION[action]] }
    methods[commit] = {
      class: category,
      accounts: "none",
      commits: preview,
      ...(effects.some((effect) => effect !== "local") ? { effect: "ask" } : {}),
      operations: [TYPED_OPERATION[action]],
    }
  }
  return methods
}

/** The typed actions: their preview and commit method names, and the action id the manifest declares. */
const TYPED = [
  ["plan_reply_mail", "reply_mail", "gws.mail.reply"],
  ["plan_archive_mail", "archive_mail", "gws.mail.archive"],
  ["plan_send_mail", "send_mail", "gws.mail.send"],
  ["plan_forward_mail", "forward_mail", "gws.mail.forward"],
  ["plan_draft_mail", "draft_mail", "gws.mail.draft"],
  ["plan_label_mail", "label_mail", "gws.mail.label"],
  ["plan_trash_mail", "trash_mail", "gws.mail.trash"],
  ["plan_calendar_rsvp", "calendar_rsvp", "gws.calendar.rsvp"],
  ["plan_calendar_propose_time", "calendar_propose_time", "gws.calendar.propose-time"],
  ["plan_calendar_event_create", "calendar_event_create", "gws.calendar.event-create"],
  ["plan_calendar_event_update", "calendar_event_update", "gws.calendar.event-update"],
  ["plan_calendar_event_delete", "calendar_event_delete", "gws.calendar.event-delete"],
  ["plan_chat_send", "chat_send", "gws.chat.send"],
  ["plan_chat_react", "chat_react", "gws.chat.react"],
  ["plan_chat_mark_read", "chat_mark_read", "gws.chat.mark-read"],
  ["plan_tasks_create", "tasks_create", "gws.tasks.create"],
  ["plan_tasks_complete", "tasks_complete", "gws.tasks.complete"],
  ["plan_tasks_delete", "tasks_delete", "gws.tasks.delete"],
  ["plan_drive_share", "drive_share", "gws.drive.share"],
  ["plan_drive_comment", "drive_comment", "gws.drive.comment"],
  ["plan_drive_trash", "drive_trash", "gws.drive.trash"],
  ["plan_docs_update", "docs_update", "gws.docs.update"],
  ["plan_sheets_append", "sheets_append", "gws.sheets.append"],
  ["plan_slides_update", "slides_update", "gws.slides.update"],
]

/** The class each typed action's commit runs: the method's own class and the effect it declares. */
const TYPED_CLASS = {
  "gws.mail.reply": "send",
  "gws.mail.archive": "write",
  "gws.mail.send": "send",
  "gws.mail.forward": "send",
  "gws.mail.draft": "write",
  "gws.mail.label": "write",
  "gws.mail.trash": "delete",
  "gws.calendar.rsvp": "send",
  "gws.calendar.propose-time": "send",
  "gws.calendar.event-create": "send",
  "gws.calendar.event-update": "send",
  "gws.calendar.event-delete": "delete",
  "gws.chat.send": "send",
  "gws.chat.react": "send",
  "gws.chat.mark-read": "write",
  "gws.tasks.create": "write",
  "gws.tasks.complete": "write",
  "gws.tasks.delete": "delete",
  "gws.drive.share": "share",
  "gws.drive.comment": "send",
  "gws.drive.trash": "delete",
  "gws.docs.update": "write",
  "gws.sheets.append": "write",
  "gws.slides.update": "write",
}

/** The effects each typed action declares: a non-local consequence requires explicit confirmation. */
const TYPED_EFFECTS = {
  "gws.mail.reply": ["notify"],
  "gws.mail.archive": ["local"],
  "gws.mail.send": ["notify"],
  "gws.mail.forward": ["notify"],
  "gws.mail.draft": ["local"],
  "gws.mail.label": ["local"],
  "gws.mail.trash": ["irreversible"],
  "gws.calendar.rsvp": ["notify"],
  "gws.calendar.propose-time": ["notify"],
  "gws.calendar.event-create": ["notify"],
  "gws.calendar.event-update": ["notify"],
  "gws.calendar.event-delete": ["irreversible"],
  "gws.chat.send": ["notify"],
  "gws.chat.react": ["notify"],
  "gws.chat.mark-read": ["local"],
  "gws.tasks.create": ["local"],
  "gws.tasks.complete": ["local"],
  "gws.tasks.delete": ["irreversible"],
  "gws.drive.share": ["notify"],
  "gws.drive.comment": ["notify"],
  "gws.drive.trash": ["irreversible"],
  "gws.docs.update": ["local"],
  "gws.sheets.append": ["local"],
  "gws.slides.update": ["local"],
}

/** The gwscli operation each typed action's commit asserts. */
const TYPED_OPERATION = {
  "gws.mail.reply": "gmail.reply",
  "gws.mail.archive": "gmail.unlabel_thread",
  "gws.mail.send": "gmail.send_message",
  "gws.mail.forward": "gmail.forward",
  "gws.mail.draft": "gmail.create_draft",
  "gws.mail.label": "gmail.label_thread",
  "gws.mail.trash": "gmail.trash_thread",
  "gws.calendar.rsvp": "calendar.respond_to_event",
  "gws.calendar.propose-time": "calendar.respond_to_event",
  "gws.calendar.event-create": "calendar.create_event",
  "gws.calendar.event-update": "calendar.update_event",
  "gws.calendar.event-delete": "calendar.delete_event",
  "gws.chat.send": "chat.send_message",
  "gws.chat.react": "chat.add_reaction",
  "gws.chat.mark-read": "chat.mark_as_read",
  "gws.tasks.create": "tasks.create_task",
  "gws.tasks.complete": "tasks.complete_task",
  "gws.tasks.delete": "tasks.delete_task",
  "gws.drive.share": "drive.share_file",
  "gws.drive.comment": "drive.add_comment_reply",
  "gws.drive.trash": "drive.trash_file",
  "gws.docs.update": "docs.update_doc",
  "gws.sheets.append": "sheets.append_values",
  "gws.slides.update": "slides.update_presentation",
}

/** How each typed action binds a source event item to its input, when a person can take it on one. */
const TYPED_EVENTS = {
  "gws.mail.reply": { kind: "message", input: { threadId: "ids.threadId" }, promptField: "body" },
  "gws.mail.archive": { kind: "message", input: { threadId: "ids.threadId" } },
  "gws.mail.forward": { kind: "message", input: { messageId: "ids.messageId" }, promptField: "forwardText" },
  "gws.mail.draft": { kind: "message", input: { replyToMessageId: "ids.messageId" }, promptField: "body" },
  "gws.mail.label": { kind: "message", input: { threadId: "ids.threadId" } },
  "gws.mail.trash": { kind: "message", input: { threadId: "ids.threadId" } },
  "gws.calendar.rsvp": { kind: "event", input: { eventId: "ids.eventId", calendarId: "ids.calendarId" }, promptField: "responseComment" },
  "gws.calendar.propose-time": { kind: "event", input: { eventId: "ids.eventId", calendarId: "ids.calendarId" }, promptField: "note" },
  "gws.calendar.event-update": { kind: "event", input: { eventId: "ids.eventId", calendarId: "ids.calendarId" } },
  "gws.calendar.event-delete": { kind: "event", input: { eventId: "ids.eventId", calendarId: "ids.calendarId" } },
  "gws.chat.send": { kind: "message", input: { conversationId: "ids.space", threadId: "ids.thread" }, promptField: "messageText" },
  "gws.chat.react": { kind: "message", input: { messageId: "external_id" }, promptField: "emoji" },
  "gws.chat.mark-read": { kind: "message", input: { conversationIds: "ids.space", threadIds: "ids.thread" } },
  "gws.drive.share": { kind: "file", input: { fileId: "ids.fileId" } },
  "gws.drive.comment": { kind: "file", input: { fileId: "ids.fileId" }, promptField: "replyContent" },
  "gws.drive.trash": { kind: "file", input: { fileId: "ids.fileId" } },
  "gws.docs.update": { kind: "file", input: { documentId: "ids.fileId" } },
  "gws.sheets.append": { kind: "file", input: { spreadsheetId: "ids.fileId" } },
  "gws.slides.update": { kind: "file", input: { presentationId: "ids.fileId" } },
}

/** The source prefixes each typed action applies to. */
const TYPED_SOURCES = {
  "gws.mail.reply": ["gws.gmail"],
  "gws.mail.archive": ["gws.gmail"],
  "gws.mail.send": ["gws.gmail"],
  "gws.mail.forward": ["gws.gmail"],
  "gws.mail.draft": ["gws.gmail"],
  "gws.mail.label": ["gws.gmail"],
  "gws.mail.trash": ["gws.gmail"],
  "gws.calendar.rsvp": ["gws.calendar"],
  "gws.calendar.propose-time": ["gws.calendar"],
  "gws.calendar.event-create": ["gws.calendar"],
  "gws.calendar.event-update": ["gws.calendar"],
  "gws.calendar.event-delete": ["gws.calendar"],
  "gws.chat.send": ["gws.chat"],
  "gws.chat.react": ["gws.chat"],
  "gws.chat.mark-read": ["gws.chat"],
  "gws.tasks.create": ["gws.tasks"],
  "gws.tasks.complete": ["gws.tasks"],
  "gws.tasks.delete": ["gws.tasks"],
  "gws.drive.share": ["gws.drive"],
  "gws.drive.comment": ["gws.drive"],
  "gws.drive.trash": ["gws.drive"],
  "gws.docs.update": ["gws.drive"],
  "gws.sheets.append": ["gws.drive"],
  "gws.slides.update": ["gws.drive"],
}

/** One typed action's person-facing title. */
const TYPED_TITLE = {
  "gws.mail.reply": "Reply",
  "gws.mail.archive": "Archive",
  "gws.mail.send": "Send mail",
  "gws.mail.forward": "Forward",
  "gws.mail.draft": "Save a draft",
  "gws.mail.label": "Label",
  "gws.mail.trash": "Move to trash",
  "gws.calendar.rsvp": "Answer an invitation",
  "gws.calendar.propose-time": "Propose another time",
  "gws.calendar.event-create": "Create an event",
  "gws.calendar.event-update": "Change an event",
  "gws.calendar.event-delete": "Delete an event",
  "gws.chat.send": "Send a message",
  "gws.chat.react": "React",
  "gws.chat.mark-read": "Mark read",
  "gws.tasks.create": "Add a task",
  "gws.tasks.complete": "Complete a task",
  "gws.tasks.delete": "Delete a task",
  "gws.drive.share": "Share a file",
  "gws.drive.comment": "Reply to a comment",
  "gws.drive.trash": "Trash a file",
  "gws.docs.update": "Change a document",
  "gws.sheets.append": "Append rows",
  "gws.slides.update": "Change a presentation",
}

/** One typed action's person-facing description. */
const TYPED_DESCRIPTION = {
  "gws.mail.reply": "Send a reply to one Gmail thread.",
  "gws.mail.archive": "Remove one Gmail thread from the inbox.",
  "gws.mail.send": "Send a new Gmail message.",
  "gws.mail.forward": "Forward one Gmail message to new recipients.",
  "gws.mail.draft": "Save a Gmail draft without sending it.",
  "gws.mail.label": "Apply a Gmail label to a thread.",
  "gws.mail.trash": "Move a Gmail thread to the trash.",
  "gws.calendar.rsvp": "Answer a Calendar invitation, which notifies the organiser.",
  "gws.calendar.propose-time": "Answer a Calendar invitation tentatively or declined with a proposed-time comment for the organiser; does not move the event.",
  "gws.calendar.event-create": "Create a Calendar event, which notifies its guests.",
  "gws.calendar.event-update": "Change a Calendar event, which notifies its guests.",
  "gws.calendar.event-delete": "Delete a Calendar event, which notifies its guests.",
  "gws.chat.send": "Send a Google Chat message to a conversation.",
  "gws.chat.react": "Add a reaction to a Google Chat message.",
  "gws.chat.mark-read": "Mark Google Chat conversations or threads read.",
  "gws.tasks.create": "Add a Google Task.",
  "gws.tasks.complete": "Complete a Google Task.",
  "gws.tasks.delete": "Delete a Google Task.",
  "gws.drive.share": "Share a Drive file, which notifies the person it reaches.",
  "gws.drive.comment": "Reply to a comment on a Drive file, which notifies its audience.",
  "gws.drive.trash": "Move a Drive file to the trash.",
  "gws.docs.update": "Apply a batch of changes to a Google Doc.",
  "gws.sheets.append": "Append rows to a Google Sheet.",
  "gws.slides.update": "Apply a batch of changes to a Google Slides presentation.",
}

/** The action inputs and outputs: the mail pair keeps its own schemas, every other typed action its input and result. */
function actionShape(action) {
  if (action === "gws.mail.reply") {
    return { input: schemas.MAIL_REPLY_INPUT, output: schemas.MAIL_REPLY_OUTPUT }
  }
  if (action === "gws.mail.archive") {
    return { input: schemas.MAIL_ARCHIVE_INPUT, output: schemas.MAIL_ARCHIVE_OUTPUT }
  }
  return { input: schemas.typedActionInput(action), output: schemas.typedActionOutput(action) }
}

/** The source declarations: ten sources across nine services. */
function sources() {
  return [
    {
      id: "gws.gmail",
      kind: "events",
      category: "email",
      reads: "message",
      method: "events_list",
      input: { source: "gmail" },
      service: { id: "gws.gmail", label: "Gmail" },
      operations: ["gmail.get_thread", "gmail.search_threads"],
      scope: {
        keys: [
          {
            key: "query",
            kind: "opaque",
            describe: "One exact Gmail search query, such as \"in:inbox\" or \"label:work\"; omitting the scope excludes spam, trash, drafts, Promotions and Social; Updates and Forums remain listed with their labels.",
          },
          {
            key: "order",
            kind: "scalar",
            describe: "The exact read order: \"newest\" for the newest matches (the default) or \"oldest\" for the feed.",
          },
        ],
        describe: "Which threads to read: one exact Gmail search such as \"in:inbox\" or \"label:work\", and the order, \"newest\" for the newest matches or \"oldest\" for the feed.",
      },
      cadence: { providerMinMinutes: 1, suggestMinutes: 2 },
      signals: ["bus"],
      private: true,
      cost: { class: "free" },
      maxBytes: 262_144,
      urlHosts: ["mail.google.com"],
    },
    {
      id: "gws.gmail.attention",
      kind: "snapshot",
      category: "email",
      output: "inbox",
      method: "gmail_attention",
      input: { source: "gmail-attention" },
      service: { id: "gws.gmail", label: "Gmail" },
      operations: ["gmail.get_thread", "gmail.search_threads"],
      signals: ["bus"],
      private: true,
      cost: { class: "free" },
      maxBytes: 65_536,
      urlHosts: ["mail.google.com"],
    },
    {
      id: "gws.calendar",
      kind: "events",
      category: "calendar",
      reads: "event",
      method: "events_list",
      input: { source: "calendar" },
      service: { id: "gws.calendar", label: "Calendar" },
      operations: ["calendar.list_calendars", "calendar.list_events"],
      scope: {
        keys: [
          {
            key: "calendars",
            kind: "set",
            cardinality: { min: 1, max: 64 },
            describe: "Calendar ids or \"primary\" (matched as the granted list on host-authorised contractRead). Omit scope to read owned, non-hidden calendars (max 64, else \"primary\").",
          },
        ],
        describe: "Calendar ids or \"primary\"; omit scope to read all owned, non-hidden calendars (up to 64, falling back to \"primary\").",
      },
      cadence: { providerMinMinutes: 1, suggestMinutes: 10 },
      signals: ["bus"],
      private: true,
      cost: { class: "free" },
      maxBytes: 262_144,
      urlHosts: ["www.google.com"],
    },
    {
      id: "gws.calendar.today",
      kind: "snapshot",
      category: "calendar",
      output: "agenda",
      method: "calendar_today",
      input: { source: "calendar-today" },
      service: { id: "gws.calendar", label: "Calendar" },
      operations: ["calendar.list_calendars", "calendar.list_events"],
      signals: ["bus"],
      private: true,
      cost: { class: "free" },
      maxBytes: 65_536,
      urlHosts: ["www.google.com"],
      scope: {
        keys: [
          {
            key: "calendar",
            kind: "scalar",
            describe: "One exact calendar selector: \"primary\" or one calendar id or email address.",
          },
        ],
        describe: "Which calendar to read: one exact calendar selector, \"primary\" for the account's primary calendar or a calendar id or email address.",
      },
      params: {
        calendarId: {
          type: "string",
          minLength: 1,
          maxLength: 200,
          pattern: "^[^\\s]+$",
          default: "primary",
          describe: "The calendar to read: \"primary\" (the default), or one exact calendar id or email address. On a host-authorised contractRead, the grant must name it; ordinary direct calls check only the input.",
          binding: { kind: "scope", key: "calendar" },
        },
      },
    },
    {
      id: "gws.image",
      kind: "snapshot",
      category: "file",
      output: "image",
      method: "images_read",
      input: { source: "image" },
      service: { id: "gws.drive", label: "Drive" },
      operations: ["drive.download_file_content", "drive.get_file_metadata"],
      private: true,
      cost: { class: "free" },
      maxBytes: 1_048_576,
      urlHosts: ["drive.google.com", "lh3.googleusercontent.com", "lh4.googleusercontent.com", "lh5.googleusercontent.com", "lh6.googleusercontent.com", "lh7.googleusercontent.com", "lh7-rt.googleusercontent.com", "lh7-us.googleusercontent.com"],
      scope: {
        keys: [
          {
            key: "file",
            kind: "scalar",
            describe: "One exact Drive file id.",
          },
        ],
        describe: "Which picture to read: one exact Drive file id.",
      },
      params: {
        fileId: {
          type: "string",
          minLength: 1,
          maxLength: 200,
          pattern: "^[^\\s]+$",
          required: true,
          describe: "The Drive file id of the picture to read. On a host-authorised contractRead, the grant must name this exact file; ordinary direct calls check only the input.",
          binding: { kind: "scope", key: "file" },
        },
      },
    },
    {
      id: "gws.doc",
      kind: "snapshot",
      category: "document",
      output: "note",
      method: "doc_read",
      input: { source: "doc" },
      service: { id: "gws.docs", label: "Docs" },
      operations: ["drive.read_file_content"],
      private: true,
      cost: { class: "free" },
      maxBytes: 65_536,
      urlHosts: ["docs.google.com", "drive.google.com"],
      scope: {
        keys: [
          {
            key: "file",
            kind: "scalar",
            describe: "One exact Drive file id.",
          },
        ],
        describe: "Which document to read: one exact Drive file id.",
      },
      params: {
        fileId: {
          type: "string",
          minLength: 1,
          maxLength: 200,
          pattern: "^[^\\s]+$",
          required: true,
          describe: "The Drive file id of the document (via drive.read_file_content). On a host-authorised contractRead, the grant must name this exact file.",
          binding: { kind: "scope", key: "file" },
        },
      },
    },
    {
      id: "gws.chat",
      kind: "events",
      category: "chat",
      reads: "message",
      method: "events_list",
      input: { source: "chat" },
      service: { id: "gws.chat", label: "Chat" },
      operations: ["chat.list_messages", "chat.search_conversations"],
      cadence: { providerMinMinutes: 1, suggestMinutes: 5 },
      signals: ["bus"],
      private: true,
      cost: { class: "free" },
      maxBytes: 262_144,
      urlHosts: ["mail.google.com"],
    },
    {
      id: "gws.drive",
      kind: "events",
      category: "file",
      reads: "file",
      method: "events_list",
      input: { source: "drive" },
      service: { id: "gws.drive", label: "Drive" },
      operations: ["drive.search_files"],
      scope: {
        keys: [
          {
            key: "query",
            kind: "opaque",
            describe: "One exact Drive query, such as mimeType = 'application/pdf'; on a host-authorised contractRead, the grant must name it exactly.",
          },
        ],
        describe: "Which files to read: one Drive query such as mimeType = 'application/pdf', or nothing for the most recently changed files.",
      },
      cadence: { providerMinMinutes: 1, suggestMinutes: 15 },
      signals: ["bus"],
      private: true,
      cost: { class: "free" },
      maxBytes: 262_144,
      urlHosts: ["drive.google.com", "docs.google.com", "sheets.google.com", "slides.google.com"],
    },
    {
      id: "gws.tasks",
      kind: "snapshot",
      category: "work",
      output: "list",
      method: "tasks_list",
      input: { source: "tasks" },
      service: { id: "gws.tasks", label: "Tasks" },
      operations: ["tasks.list_tasks"],
      signals: ["bus"],
      private: true,
      cost: { class: "free" },
      maxBytes: 65_536,
    },
    {
      id: "gws.people",
      kind: "snapshot",
      category: "work",
      output: "table",
      method: "people_list",
      input: { source: "people" },
      service: { id: "gws.people", label: "Contacts" },
      operations: ["people.search_contacts"],
      private: true,
      cost: { class: "free" },
      maxBytes: 65_536,
    },
  ]
}

/** Every action declaration: the six class actions, then the typed actions. */
function actions() {
  const entries = []
  for (const action of CLASS_ACTIONS) {
    entries.push({
      id: `gws.${action.class === "revoke" ? "revoke" : action.class}`,
      title: action.title,
      description: action.description,
      reversible: false,
      effects: action.effects,
      preview: action.preview,
      commit: action.commit,
      input: action.class === "revoke" ? { type: "object", properties: {}, additionalProperties: false } : schemas.ACTION_INPUT,
      output: action.class === "revoke" ? schemas.REVOKE_OUTPUT : schemas.ACTION_OUTPUT,
    })
  }
  for (const [preview, commit, id] of TYPED) {
    const shape = actionShape(id)
    entries.push({
      id,
      title: TYPED_TITLE[id],
      description: TYPED_DESCRIPTION[id],
      reversible: false,
      appliesTo: { sources: TYPED_SOURCES[id], ...(TYPED_EVENTS[id] === undefined ? {} : { events: [TYPED_EVENTS[id]] }) },
      effects: TYPED_EFFECTS[id],
      preview,
      commit,
      input: shape.input,
      output: shape.output,
    })
  }
  return entries
}

const manifest = JSON.parse(readFileSync(PACKAGE, "utf8"))
const next = { ...manifest, capabilities: { ...manifest.capabilities, methods: methodTable(), sources: sources(), actions: actions() } }
const text = `${JSON.stringify(next, null, 2)}\n`
if (process.argv.includes("--check")) {
  const current = `${JSON.stringify(manifest, null, 2)}\n`
  if (current !== text) {
    console.error("generate-capabilities: package.json capabilities has drifted; run node scripts/generate-capabilities.mjs")
    process.exit(1)
  }
  console.log("generate-capabilities: current")
} else {
  writeFileSync(PACKAGE, text)
  console.log(`generate-capabilities: wrote ${Object.keys(next.capabilities.methods).length} methods, ${next.capabilities.sources.length} sources, ${next.capabilities.actions.length} actions`)
}
