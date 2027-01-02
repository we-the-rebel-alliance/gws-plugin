#!/usr/bin/env node
/**
 * Regenerate `fixtures/conformance.json` from synthetic data.
 *
 * The fixture is a recording of what the plugin's methods answer, so `plugin-kit check` can prove each source, action,
 * refusal, cursor and grant without a Google account. This script builds it from invented ids, events and addresses,
 * hashing each event with the contract's own `eventHash`, so a page's hashes always match its fields.
 *
 * Usage:
 *   node scripts/generate-fixture.mjs          write fixtures/conformance.json
 *   node scripts/generate-fixture.mjs --check  report drift only
 */
import { execFileSync } from "node:child_process"
import { createHash, createPrivateKey, createPublicKey, sign } from "node:crypto"
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { canonicalScope, encodeBoundCursor } from "@we-the-rebel-alliance/plugin-contract/cursor"
import { makeEvent } from "@we-the-rebel-alliance/plugin-contract/events"
import { digestInput } from "@we-the-rebel-alliance/plugin-contract/grant"

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..")
const FILE = join(ROOT, "fixtures", "conformance.json")
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"))
const version = pkg.version
const name = pkg.capabilities.plugin.name

const PLUGIN_PACKAGE = "@we-the-rebel-alliance/gws-plugin"
const AS_OF = "2026-11-20T09:00:00.000Z"

/** One source page's owner: the alias, never an address, so a fixture holds no personal data. */
function owner(account) {
  return { id: `gws:${account}`, label: `Google Workspace ${account}` }
}

/** A page, with the shape events_list answers and the contract's own cursor codec. */
function page({ source, account, scope, events, cursor, more = false }) {
  return {
    source,
    account,
    owner: owner(account),
    events,
    cursor,
    more,
    trust: "untrusted",
    plugin: PLUGIN_PACKAGE,
    asOf: AS_OF,
    ...(scope === undefined ? {} : { scope: canonicalScope(scope) }),
  }
}

/** A cursor for one binding and state, as the source's own encoder writes it. */
function cursor(source, account, state, scope) {
  return encodeBoundCursor({ plugin: name, source, account, ...(scope === undefined ? {} : { scope: canonicalScope(scope) }) }, state)
}

/* Gmail: one thread, one event. */
const gmailScope = { query: "in:inbox", order: "newest" }
const gmailEvent = makeEvent({
  source: "gmail",
  account: "work",
  external_id: "18f0a1b2c3d4e5f6",
  kind: "message",
  occurred_at: "2026-11-20T08:42:00.000Z",
  thread: "gmail-thread:18f0a1b2c3d4e5f6",
  actors: [
    { role: "from", id: "mailto:ana.silva@example.test" },
    { role: "to", id: "mailto:sam.okafor@example.test" },
  ],
  title: "Quarterly plan",
  text: "The quarterly plan is ready for review.",
  url: "https://mail.google.com/mail/u/0/#all/18f0a1b2c3d4e5f6",
  labels: ["inbox", "unread"],
  ids: { threadId: "18f0a1b2c3d4e5f6", messageId: "message-example" },
})

/* Calendar: one meeting, one event. */
const calendarScope = { calendars: ["primary"] }
const calendarEvent = makeEvent({
  source: "calendar",
  account: "work",
  external_id: "primary:evt-7f3c9a",
  kind: "event",
  occurred_at: "2026-11-20T10:00:00.000Z",
  thread: null,
  actors: [
    { role: "organizer", id: "mailto:ana.silva@example.test" },
    { role: "attendee", id: "mailto:sam.okafor@example.test" },
  ],
  title: "Quarterly review",
  text: "Review the plan and the budget.",
  url: "https://www.google.com/calendar/event?eid=evt-7f3c9a",
  labels: ["confirmed", "accepted"],
  ids: { calendarId: "primary", eventId: "evt-7f3c9a" },
})

/* Chat: one message, one event. */
const chatEvent = makeEvent({
  source: "chat",
  account: "work",
  external_id: "spaces/AAAA/messages/msg-1",
  kind: "message",
  occurred_at: "2026-11-20T08:55:00.000Z",
  thread: "chat-space:spaces/AAAA",
  actors: [{ role: "from", id: "mailto:sam.okafor@example.test" }],
  title: "",
  text: "The budget is on the shared drive.",
  url: null,
  labels: [],
  ids: { space: "spaces/AAAA", thread: "spaces/AAAA" },
})

/* Drive: one file, one event. */
const driveScope = { query: "mimeType = 'application/pdf'" }
const driveEvent = makeEvent({
  source: "drive",
  account: "work",
  external_id: "file-example",
  kind: "file",
  occurred_at: "2026-11-19T15:30:00.000Z",
  thread: null,
  actors: [{ role: "owner", id: "mailto:ana.silva@example.test" }],
  title: "Quarterly plan.pdf",
  text: "The plan as a PDF.",
  url: "https://drive.google.com/file/d/file-example/view",
  labels: ["pdf"],
  ids: { fileId: "file-example" },
})

const gmailCursor = cursor("gmail", "work", { q: "0".repeat(16), a: Date.parse("2026-11-20T08:42:00.000Z") }, gmailScope)
const calendarCursor = cursor("calendar", "work", { c: "0".repeat(16), w: Date.parse("2026-11-14T00:00:00.000Z") }, calendarScope)
const chatCursor = cursor("chat", "work", { a: Date.parse("2026-11-20T08:55:00.000Z") })
const driveCursor = cursor("drive", "work", { q: "0".repeat(16), a: Date.parse("2026-11-19T15:30:00.000Z") }, driveScope)
const gmailUnscopedCursor = cursor("gmail", "work", { q: "1".repeat(16), a: Date.parse("2026-11-20T08:42:00.000Z") })
const calendarUnscopedCursor = cursor("calendar", "work", { c: "1".repeat(16), w: Date.parse("2026-11-14T00:00:00.000Z") })
const driveUnscopedCursor = cursor("drive", "work", { q: "1".repeat(16), a: Date.parse("2026-11-19T15:30:00.000Z") })

const sourceFixture = {
  "gws.gmail": {
    cases: [
      { name: "unscoped inbox", input: { source: "gmail" }, expect: "page", answer: page({ source: "gmail", account: "work", events: [gmailEvent], cursor: gmailUnscopedCursor, more: true }) },
      { name: "newest in:inbox", input: { source: "gmail", scope: gmailScope }, expect: "page", answer: page({ source: "gmail", account: "work", scope: gmailScope, events: [gmailEvent], cursor: gmailCursor, more: true }) },
      { name: "the next page is empty", input: { source: "gmail", cursor: gmailCursor, scope: gmailScope }, expect: "empty", answer: page({ source: "gmail", account: "work", scope: gmailScope, events: [], cursor: gmailCursor, more: false }) },
    ],
    probe: { answer: { source: "gmail", account: "work", owner: owner("work"), scopes: ["https://www.googleapis.com/auth/gmail.readonly"], trust: "untrusted" } },
  },
  "gws.gmail.attention": {
    probe: { answer: { source: "gmail-attention", account: "work", owner: owner("work"), scopes: ["https://www.googleapis.com/auth/gmail.readonly"], trust: "untrusted" } },
    snapshot: {
      answer: {
        data: { unread: null, items: [{ id: "18f0a1b2c3d4e5f6", url: "https://mail.google.com/mail/u/0/#all/18f0a1b2c3d4e5f6", title: "Quarterly plan", from: "Ana Silva", at: "2026-11-20T08:42:00.000Z" }] },
        asOf: AS_OF,
        trust: "untrusted",
      },
    },
  },
  "gws.calendar": {
    cases: [
      { name: "unscoped primary", input: { source: "calendar" }, expect: "page", answer: page({ source: "calendar", account: "work", events: [calendarEvent], cursor: calendarUnscopedCursor, more: true }) },
      { name: "primary", input: { source: "calendar", scope: calendarScope }, expect: "page", answer: page({ source: "calendar", account: "work", scope: calendarScope, events: [calendarEvent], cursor: calendarCursor, more: true }) },
      { name: "the next page is empty", input: { source: "calendar", cursor: calendarCursor, scope: calendarScope }, expect: "empty", answer: page({ source: "calendar", account: "work", scope: calendarScope, events: [], cursor: calendarCursor, more: false }) },
    ],
    probe: { answer: { source: "calendar", account: "work", owner: owner("work"), scopes: ["https://www.googleapis.com/auth/calendar.readonly"], trust: "untrusted" } },
  },
  "gws.calendar.today": {
    probe: { answer: { source: "calendar-today", account: "work", owner: owner("work"), scopes: ["https://www.googleapis.com/auth/calendar.readonly"], trust: "untrusted" } },
    snapshot: {
      input: { source: "calendar-today", calendarId: "primary", scope: { calendar: "primary" } },
      answer: {
        data: {
          items: [
            { id: "evt-7f3c9a", title: "Quarterly review", start: "2026-11-20T10:00:00.000Z", end: "2026-11-20T11:00:00.000Z", calendar: "primary", location: "Room 4", joinUrl: "https://meet.google.com/abc-defg-hij" },
          ],
          rangeEnd: "2026-11-21T00:00:00.000Z",
        },
        asOf: AS_OF,
        trust: "untrusted",
      },
    },
  },
  "gws.image": {
    probe: { answer: { source: "image", account: "work", owner: owner("work"), scopes: ["https://www.googleapis.com/auth/drive.readonly"], trust: "untrusted" } },
    snapshot: {
      input: { source: "image", fileId: "file-example", scope: { file: "file-example" } },
      answer: {
        data: {
          dataUri: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lK3Q6wAAAABJRU5ErkJggg==",
          alt: "A one-pixel picture",
        },
        asOf: AS_OF,
        trust: "untrusted",
      },
    },
  },
  "gws.doc": {
    probe: { answer: { source: "doc", account: "work", owner: owner("work"), scopes: ["https://www.googleapis.com/auth/drive.readonly"], trust: "untrusted" } },
    snapshot: {
      input: { source: "doc", fileId: "doc-example", scope: { file: "doc-example" } },
      answer: {
        data: {
          markdown: "# Quarterly plan\n\nSummary for review.",
        },
        asOf: AS_OF,
        trust: "untrusted",
      },
    },
  },
  "gws.chat": {
    cases: [
      { name: "every conversation", input: { source: "chat" }, expect: "page", answer: page({ source: "chat", account: "work", events: [chatEvent], cursor: chatCursor, more: true }) },
      { name: "the next page is empty", input: { source: "chat", cursor: chatCursor }, expect: "empty", answer: page({ source: "chat", account: "work", events: [], cursor: chatCursor, more: false }) },
    ],
    probe: { answer: { source: "chat", account: "work", owner: owner("work"), scopes: ["https://www.googleapis.com/auth/chat.messages.readonly"], trust: "untrusted" } },
  },
  "gws.drive": {
    cases: [
      { name: "unscoped recent files", input: { source: "drive" }, expect: "page", answer: page({ source: "drive", account: "work", events: [driveEvent], cursor: driveUnscopedCursor, more: true }) },
      { name: "one query", input: { source: "drive", scope: driveScope }, expect: "page", answer: page({ source: "drive", account: "work", scope: driveScope, events: [driveEvent], cursor: driveCursor, more: true }) },
      { name: "the next page is empty", input: { source: "drive", cursor: driveCursor, scope: driveScope }, expect: "empty", answer: page({ source: "drive", account: "work", scope: driveScope, events: [], cursor: driveCursor, more: false }) },
    ],
    probe: { answer: { source: "drive", account: "work", owner: owner("work"), scopes: ["https://www.googleapis.com/auth/drive.readonly"], trust: "untrusted" } },
  },
  "gws.tasks": {
    probe: { answer: { source: "tasks", account: "work", owner: owner("work"), scopes: ["https://www.googleapis.com/auth/tasks.readonly"], trust: "untrusted" } },
    snapshot: {
      answer: {
        data: { items: [{ id: "task-1", text: "Send the budget", note: "To the finance team.", due: "2026-11-22" }], editable: true },
        asOf: AS_OF,
        trust: "untrusted",
      },
    },
  },
  "gws.people": {
    probe: { answer: { source: "people", account: "work", owner: owner("work"), scopes: ["https://www.googleapis.com/auth/contacts.readonly"], trust: "untrusted" } },
    snapshot: {
      answer: {
        data: {
          columns: [
            { key: "name", label: "Name" },
            { key: "email", label: "Email" },
            { key: "phone", label: "Phone" },
            { key: "organization", label: "Organization" },
          ],
          rows: [{ name: "Ana Silva", email: "ana.silva@example.test", phone: "+44 20 7946 0000", organization: "Example Ltd (Director)" }],
        },
        asOf: AS_OF,
        trust: "untrusted",
      },
    },
  },
}

/** The generic class actions' previews and commits, one each, with the fields contract §8 defines. */
function classAction(action, operation, category, extra = {}) {
  return {
    id: `gws.${action}`,
    preview: {
      answer: {
        output: {
          operation,
          category,
          ...(extra.preview === undefined ? {} : { preview: extra.preview }),
        },
        ...(extra.changes === undefined ? {} : { changes: extra.changes }),
        ...(extra.reaches === undefined ? {} : { reaches: extra.reaches }),
        trust: "untrusted",
      },
    },
    commit: { answer: { output: { operation, category, result: { ok: true } }, trust: "untrusted" } },
  }
}

/** A typed action's preview and commit, with the output the action declares. */
function typedAction(id, output) {
  const { result, ...fields } = output
  const preview = fields.action === undefined ? fields : { account: "work", ...fields }
  return {
    id,
    preview: { answer: { output: preview, changes: [`Preview ${id}.`], trust: "untrusted" } },
    commit: { answer: { output: result === undefined ? preview : { ...preview, result }, trust: "untrusted" } },
  }
}

const mailReplyOutput = { threadId: "18f0a1b2c3d4e5f6", subject: "Re: Quarterly plan", to: ["ana.silva@example.test"], body: "Thank you, I will look today." }
const mailArchiveOutput = { threadId: "18f0a1b2c3d4e5f6", subject: "Quarterly plan", from: "Ana Silva", url: "https://mail.google.com/mail/u/0/#all/18f0a1b2c3d4e5f6" }

const actionFixture = [
  classAction("write", "drive.create_file", "write", { changes: ["write drive.create_file on work"] }),
  classAction("send", "chat.send_message", "send", { changes: ["send chat.send_message on work"], reaches: [{ id: "the Chat conversation" }] }),
  classAction("share", "drive.share_file", "share", { changes: ["share drive.share_file on work"], reaches: [{ id: "ana.silva@example.test" }] }),
  classAction("delete", "drive.trash_file", "delete", { changes: ["delete drive.trash_file on work"] }),
  classAction("export", "drive.download_file_content", "export", { changes: ["export drive.download_file_content on work"] }),
  typedAction("gws.revoke", { account: "work", revoked: true }),
  typedAction("gws.mail.reply", mailReplyOutput),
  typedAction("gws.mail.archive", mailArchiveOutput),
  typedAction("gws.mail.send", { action: "gws.mail.send", operation: "gmail.send_message", category: "send", result: { ok: true } }),
  typedAction("gws.mail.forward", { action: "gws.mail.forward", operation: "gmail.forward", category: "send", result: { ok: true } }),
  typedAction("gws.mail.draft", { action: "gws.mail.draft", operation: "gmail.create_draft", category: "write", result: { ok: true } }),
  typedAction("gws.mail.label", { action: "gws.mail.label", operation: "gmail.label_thread", category: "write", result: { ok: true } }),
  typedAction("gws.mail.trash", { action: "gws.mail.trash", operation: "gmail.trash_thread", category: "delete", result: { ok: true } }),
  typedAction("gws.calendar.rsvp", { action: "gws.calendar.rsvp", operation: "calendar.respond_to_event", category: "send", result: { ok: true } }),
  typedAction("gws.calendar.propose-time", { action: "gws.calendar.propose-time", operation: "calendar.respond_to_event", category: "send", result: { ok: true } }),
  typedAction("gws.calendar.event-create", { action: "gws.calendar.event-create", operation: "calendar.create_event", category: "send", result: { ok: true } }),
  typedAction("gws.calendar.event-update", { action: "gws.calendar.event-update", operation: "calendar.update_event", category: "send", result: { ok: true } }),
  typedAction("gws.calendar.event-delete", { action: "gws.calendar.event-delete", operation: "calendar.delete_event", category: "delete", result: { ok: true } }),
  typedAction("gws.chat.send", { action: "gws.chat.send", operation: "chat.send_message", category: "send", result: { ok: true } }),
  typedAction("gws.chat.react", { action: "gws.chat.react", operation: "chat.add_reaction", category: "send", result: { ok: true } }),
  typedAction("gws.chat.mark-read", { action: "gws.chat.mark-read", operation: "chat.mark_as_read", category: "write", result: { ok: true } }),
  typedAction("gws.tasks.create", { action: "gws.tasks.create", operation: "tasks.create_task", category: "write", result: { ok: true } }),
  typedAction("gws.tasks.complete", { action: "gws.tasks.complete", operation: "tasks.complete_task", category: "write", result: { ok: true } }),
  typedAction("gws.tasks.delete", { action: "gws.tasks.delete", operation: "tasks.delete_task", category: "delete", result: { ok: true } }),
  typedAction("gws.drive.share", { action: "gws.drive.share", operation: "drive.share_file", category: "share", result: { ok: true } }),
  typedAction("gws.drive.comment", { action: "gws.drive.comment", operation: "drive.add_comment_reply", category: "send", result: { ok: true } }),
  typedAction("gws.drive.trash", { action: "gws.drive.trash", operation: "drive.trash_file", category: "delete", result: { ok: true } }),
  typedAction("gws.docs.update", { action: "gws.docs.update", operation: "docs.update_doc", category: "write", result: { ok: true } }),
  typedAction("gws.sheets.append", { action: "gws.sheets.append", operation: "sheets.append_values", category: "write", result: { ok: true } }),
  typedAction("gws.slides.update", { action: "gws.slides.update", operation: "slides.update_presentation", category: "write", result: { ok: true } }),
]

/** The refusals the fixture records: one scope shortfall per account, so a host can say what each lacks. */
const refusals = [
  { method: "read", account: "work", code: "SCOPE_MISSING", shortfall: { what: "Gmail: read your mail", fix: "sign_in", signIn: { access: "read" } } },
  { method: "read", account: "personal", code: "SCOPE_MISSING", shortfall: { what: "Google Calendar: change your events", fix: "settings" } },
]

/** The status answer: two aliases that need a sign-in, which is true of a fixture's accounts. */
const status = {
  name,
  version,
  host: { version: "2.6.7", range: "2.6.7", tested: [] },
  state: "needs_sign_in",
  accounts: [
    { alias: "work", state: "needs_sign_in", integrationID: "gws-work", reason: "To sign in, run /connect and choose Google Workspace (work)." },
    { alias: "personal", state: "needs_sign_in", integrationID: "gws-personal", reason: "To sign in, run /connect and choose Google Workspace (personal)." },
  ],
  unguardedAgents: [],
}

/** The RPC inputs the kit replays: one per plan and typed commit, each a valid call. */
const rpcInputs = {
  plan_write: { operation: "drive.create_file", input: { title: "Example report" } },
  plan_send: { operation: "gmail.send_message", input: { to: ["ana.silva@example.test"], subject: "Example subject", body: "Example body." } },
  plan_share: { operation: "drive.share_file", input: { fileId: "file-example", role: "reader", emailAddress: "ana.silva@example.test" } },
  plan_delete: { operation: "drive.trash_file", input: { fileId: "file-example" } },
  plan_export: { operation: "drive.download_file_content", input: { fileId: "file-example", destinationPath: "/tmp/example-export" } },
  plan_revoke: {},
  plan_reply_mail: { threadId: "18f0a1b2c3d4e5f6", body: "Thank you, I will look today." },
  plan_archive_mail: { threadId: "18f0a1b2c3d4e5f6" },
  plan_send_mail: { to: ["ana.silva@example.test"], subject: "Example subject", body: "Example body." },
  plan_forward_mail: { messageId: "message-example", to: ["ana.silva@example.test"] },
  plan_draft_mail: { to: ["ana.silva@example.test"], subject: "Example subject", body: "Example body." },
  plan_label_mail: { threadId: "18f0a1b2c3d4e5f6", labelIds: ["Label_1"] },
  plan_trash_mail: { threadId: "18f0a1b2c3d4e5f6" },
  plan_calendar_rsvp: { eventId: "evt-7f3c9a", responseStatus: "accepted" },
  plan_calendar_propose_time: { eventId: "evt-7f3c9a", startTime: "2026-12-29T10:00:00Z", endTime: "2026-12-29T10:30:00Z" },
  plan_calendar_event_create: { summary: "Quarterly review", startTime: "2026-11-20T10:00:00Z", endTime: "2026-11-20T11:00:00Z" },
  plan_calendar_event_update: { eventId: "evt-7f3c9a", summary: "Quarterly review, moved" },
  plan_calendar_event_delete: { eventId: "evt-7f3c9a" },
  plan_chat_send: { conversationId: "spaces/AAAA", messageText: "Running five minutes late." },
  plan_chat_react: { messageId: "spaces/AAAA/messages/msg-1", emoji: "👍" },
  plan_chat_mark_read: { conversationIds: ["spaces/AAAA"] },
  plan_tasks_create: { title: "Send the budget" },
  plan_tasks_complete: { taskId: "task-1" },
  plan_tasks_delete: { taskId: "task-1" },
  plan_drive_share: { fileId: "file-example", role: "reader", emailAddress: "ana.silva@example.test" },
  plan_drive_comment: { commentId: "comment-1", fileId: "file-example", replyContent: "Thank you." },
  plan_drive_trash: { fileId: "file-example" },
  plan_docs_update: { documentId: "document-example", requests: ["[{\"insertText\":{\"text\":\"Hi\"}}]"] },
  plan_sheets_append: { spreadsheetId: "sheet-example", range: "Sheet1!A1", values: ["one,two"] },
  plan_slides_update: { presentationId: "presentation-example", requests: ["[{\"createSlide\":{}}]"] },
}

const fixture = {
  $comment:
    "Synthetic fixture for the official gwscli plugin. Two aliases, one recorded page per events source, one probe and snapshot per source, every action's preview and commit, and a cursor bound to its account. Every person, id, file and token is invented; no Workspace data or credential is recorded.",
  plugin: PLUGIN_PACKAGE,
  namespace: pkg.capabilities.plugin.summary,
  accounts: {
    real: false,
    aliases: ["work", "personal"],
    required: { method: "events_list", code: "ACCOUNT_REQUIRED" },
    unknown: { method: "events_list", account: "nobodyhere", code: "ACCOUNT_UNKNOWN" },
    cursors: [{ method: "events_list", account: "work", other: "personal", code: "CURSOR_INVALID" }],
    isolation: {
      method: "events_list",
      first: "work",
      second: "personal",
      isolated: true,
    },
    ownerSwap: {
      method: "events_list",
      account: "work",
      previousOwner: "mailto:owner-prev",
      nextOwner: "mailto:owner-next",
      code: "CURSOR_INVALID",
    },
  },
  sources: sourceFixture,
  events: { emitted: ["changed"], status },
  actions: actionFixture,
  refusals,
  rpc: {
    inputs: rpcInputs,
    calls: [
      { method: "archive_mail", ask: "denied", expect: { code: "PERMISSION_DENIED" } },
      { method: "commit_export", ask: "denied", expect: { code: "PERMISSION_DENIED" } },
      { method: "reply_mail", ask: "denied", expect: { code: "PERMISSION_DENIED" } },
      { method: "archive_mail", ask: "none", grant: "host-signed", expect: { ok: true } },
      { method: "commit_export", ask: "none", grant: "host-signed", expect: { ok: true } },
      { method: "reply_mail", ask: "none", grant: "host-signed", expect: { ok: true } },
    ],
  },
  grants: grantFixture(),
}

/**
 * The grant cases the kit's four negative codes require, and one that verifies, signed under a synthetic Ed25519 host
 * key. Only the public key is written: the private key lives in this function and is discarded, so a fixture can never
 * forge a grant for a real host. The cases are one valid grant and the four refusals #40 names.
 */
function grantFixture() {
  const audience = `@we-the-rebel-alliance/${name}-plugin`
  const manifest = `sha256:${"a".repeat(64)}`
  // A fixed seed, so a regeneration writes byte-identical tokens and `--check` can prove the fixture is current. The key
  // is a synthetic test key: a real host never uses it, and only its public half is written.
  const seed = createHash("sha256").update("gws fixture host key").digest()
  const privateKey = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]), format: "der", type: "pkcs8" })
  const publicPem = createPublicKey(privateKey).export({ type: "spki", format: "pem" }).toString()
  const kid = "host_2026_12"
  const minted = (claims) => {
    const header = Buffer.from(JSON.stringify({ alg: "Ed25519", kid, typ: "plugin-contract-act+jwt" })).toString("base64url")
    const payload = Buffer.from(JSON.stringify(claims)).toString("base64url")
    const signature = sign(null, Buffer.from(`${header}.${payload}`, "ascii"), privateKey).toString("base64url")
    return `${header}.${payload}.${signature}`
  }
  const request = {
    act: "gws.mail.reply",
    actions: { "gws.mail.reply": "required" },
    audience,
    consumer: "consumer:inbox",
    capability: "gws.reply_mail",
    account: "work",
    scope: {},
    manifest,
    now: 1_800_000_000,
  }
  const input = { planId: "plan_fixture_1" }
  const base = {
    aud: audience,
    consumer: "consumer:inbox",
    capability: "gws.reply_mail",
    account: "work",
    scope: {},
    act: "gws.mail.reply",
    digest: digestInput(input),
    manifest,
    iat: 1_799_999_995,
    exp: 1_800_000_055,
    jti: "gws_fixture_valid_1",
    cfm: true,
  }
  const cases = [
    { name: "valid", token: minted({ ...base }), input, request, store: { used: [] }, expect: { ok: true } },
    { name: "wrong-audience", token: minted({ ...base, aud: "@we-the-rebel-alliance/other-plugin", jti: "gws_fixture_wrong_aud_1" }), input, request, store: { used: [] }, expect: { ok: false, code: "GRANT_AUDIENCE_MISMATCH" } },
    { name: "digest-mismatch", token: minted({ ...base, jti: "gws_fixture_digest_1" }), input: { planId: "plan_fixture_2" }, request, store: { used: [] }, expect: { ok: false, code: "GRANT_DIGEST_MISMATCH" } },
    { name: "expired", token: minted({ ...base, iat: 1_799_999_880, exp: 1_799_999_940, jti: "gws_fixture_expired_1" }), input, request, store: { used: [] }, expect: { ok: false, code: "GRANT_EXPIRED" } },
    { name: "replayed", token: minted({ ...base, jti: "gws_fixture_replayed_1" }), input, request, store: { used: ["gws_fixture_replayed_1"] }, expect: { ok: false, code: "GRANT_REPLAYED" } },
  ]
  return { publicKey: publicPem, cases }
}

/**
 * Run the kit's own `record`, so the fixture on disk is exactly what a recording and its redaction produce: every
 * address becomes `<redacted:email>`, every event's hash is recomputed over its redacted fields, and a verified grant
 * token is kept so the kit can still verify it. `dir` is the package whose fixture is redacted.
 */
function record(dir) {
  const home = mkdtempSync(join(tmpdir(), "gws-fixture-record-"))
  try {
    const kit = join(ROOT, "node_modules", "@we-the-rebel-alliance", "plugin-contract", "bin", "plugin-kit.js")
    execFileSync(process.execPath, [kit, "record", "--dir", dir], { cwd: dir, env: { ...process.env, XDG_DATA_HOME: join(home, "data") }, stdio: "pipe" })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

if (process.argv.includes("--check")) {
  // Compare the committed fixture with what a fresh generation and redaction produce, byte for byte.
  const staging = mkdtempSync(join(tmpdir(), "gws-fixture-check-"))
  try {
    // The kit records against a whole package, so the check copies what loading the plugin reads, then records there.
    for (const entry of ["package.json", "dist", "manifest", "skills", "assets", "presentation.v1.json", "telemetry", "licenses", "README.md", "LICENSE", "NOTICE"]) {
      cpSync(join(ROOT, entry), join(staging, entry), { recursive: true })
    }
    mkdirSync(join(staging, "fixtures"), { recursive: true })
    writeFileSync(join(staging, "fixtures", "conformance.json"), `${JSON.stringify(fixture, null, 2)}\n`)
    symlinkSync(join(ROOT, "node_modules"), join(staging, "node_modules"))
    record(staging)
    const fresh = readFileSync(join(staging, "fixtures", "conformance.json"), "utf8")
    if (readFileSync(FILE, "utf8") !== fresh) {
      console.error("generate-fixture: fixtures/conformance.json has drifted; run node scripts/generate-fixture.mjs")
      process.exit(1)
    }
    console.log("generate-fixture: current")
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
} else {
  writeFileSync(FILE, `${JSON.stringify(fixture, null, 2)}\n`)
  record(ROOT)
  const events = [gmailEvent, calendarEvent, chatEvent, driveEvent]
  console.log(`generate-fixture: wrote ${Object.keys(sourceFixture).length} sources, ${actionFixture.length} actions, ${events.length} recorded events`)
}
