#!/usr/bin/env node
// Synthetic fake gwscli for tests only. It prints the pinned version, answers the service commands the plugin and its
// tests use across all nine services, and emulates Google's approval prompt on stderr/stdin. No real Workspace data or
// credential is used.
import { createHash } from "node:crypto"
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs"

const args = process.argv.slice(2)
const VERSION = "gwscli version 1.0.24.1047115588"
const TOKEN = process.env.GWSCLI_OAUTH_TOKEN ?? ""
const TOKEN_TAG = TOKEN === "" ? null : createHash("sha256").update(TOKEN).digest("hex").slice(0, 12)

function out(value) {
  process.stdout.write(`${typeof value === "string" ? value : JSON.stringify(value)}\n`)
}

function option(name) {
  const prefix = `--${name}=`
  const found = args.find((arg) => arg.startsWith(prefix))
  return found === undefined ? undefined : found.slice(prefix.length)
}

function options(name) {
  const prefix = `--${name}=`
  return args.filter((arg) => arg.startsWith(prefix)).map((arg) => arg.slice(prefix.length))
}

function log(entry) {
  if (process.env.FAKE_GWSCLI_LOG) appendFileSync(process.env.FAKE_GWSCLI_LOG, `${JSON.stringify(entry)}\n`)
}

/** Parse the argv flags of one synthetic call for destination-state assertions. */
function flagsOf() {
  const flags = {}
  for (const arg of args.slice(2)) {
    if (!arg.startsWith("--")) continue
    const at = arg.indexOf("=")
    const name = at === -1 ? arg.slice(2) : arg.slice(2, at)
    const value = at === -1 ? true : arg.slice(at + 1)
    if (Object.hasOwn(flags, name)) flags[name] = Array.isArray(flags[name]) ? [...flags[name], value] : [flags[name], value]
    else flags[name] = value
  }
  return flags
}

/** Record a synthetic destination effect outside the project, after any approval has been given. */
function recordEffect(key) {
  const path = process.env.FAKE_GWSCLI_STATE
  if (!path) return
  const [service, tool] = key.split(".")
  const flags = flagsOf()
  if (key === "drive.download_file_content" && flags.destinationPath === undefined) return
  appendFileSync(path, `${JSON.stringify({ operation: key, service, tool, tokenTag: TOKEN_TAG, flags, argv: args })}\n`)
}

/** Optional synthetic read responses keyed by operation, page token and account tag. */
function overrideResponse(key) {
  const path = process.env.FAKE_GWSCLI_RESPONSES
  if (!path || !existsSync(path)) return undefined
  let responses
  try {
    responses = JSON.parse(readFileSync(path, "utf8"))
  } catch {
    return undefined
  }
  if (typeof responses !== "object" || responses === null || Array.isArray(responses)) return undefined
  const page = option("pageToken")
  for (const candidate of [
    ...(TOKEN_TAG === null ? [] : [`${key}@${TOKEN_TAG}#${page ?? ""}`, `${key}@${TOKEN_TAG}`]),
    ...(page === undefined ? [] : [`${key}#${page}`]),
    key,
  ]) {
    if (Object.hasOwn(responses, candidate)) return responses[candidate]
  }
  return undefined
}

const MUTATION_KEYS = new Set([
  "gmail.create_draft",
  "gmail.label_thread",
  "gmail.unlabel_thread",
  "gmail.trash_thread",
  "gmail.send_message",
  "gmail.reply",
  "gmail.forward",
  "calendar.create_event",
  "calendar.update_event",
  "calendar.respond_to_event",
  "calendar.delete_event",
  "chat.send_message",
  "chat.add_reaction",
  "chat.mark_as_read",
  "drive.download_file_content",
  "drive.create_file",
  "drive.share_file",
  "drive.add_comment_reply",
  "drive.trash_file",
  "docs.update_doc",
  "sheets.append_values",
  "sheets.batch_clear_values",
  "slides.update_presentation",
  "tasks.create_task",
  "tasks.complete_task",
  "tasks.delete_task",
  "tasks.update_task",
])

/** A moment around "now", as the fixture mailbox uses it, so a `since` a test passes includes it. */
function recent(offsetMs = 0) {
  return new Date(Date.now() - offsetMs).toISOString()
}

if (args[0] === "version") {
  out(VERSION)
  process.exit(0)
}

const service = args[0]
const tool = args[1]
if (!service || !tool) {
  process.stderr.write("Error: service and tool required\n")
  process.exit(2)
}

log({
  argv: args,
  tokenPresent: TOKEN !== "",
  tokenTag: TOKEN_TAG,
  tokenInArgv: typeof process.env.GWSCLI_OAUTH_TOKEN === "string" && process.env.GWSCLI_OAUTH_TOKEN !== "" && args.some((arg) => arg.includes(process.env.GWSCLI_OAUTH_TOKEN)),
  telemetry: process.env.GWSCLI_TELEMETRY_ENABLED,
  home: process.env.HOME,
})

// A synthetic uncertain outcome: the provider operation was dispatched and its response was lost or failed.
if (process.env.FAKE_GWSCLI_FAIL_OPERATION === `${service}.${tool}`) {
  process.stderr.write("Error: synthetic failure after dispatch\n")
  process.exit(1)
}

if (args.includes("--help")) {
  out(
    [
      `Synthetic help for gwscli ${service} ${tool}.`,
      "",
      "Usage:",
      `  gwscli ${service} ${tool} [flags]`,
      "",
      "Flags:",
      "      --query string   Optional. A query.",
      "      --pageSize int   Optional. Page size.",
      "      --fileId string   Required. The file id.",
      "      --destinationPath string   Optional. Destination path.",
      "      --to stringArray   Optional. Recipients.",
      "",
      "Recommended Minimal Scopes:",
      "  - https://www.googleapis.com/auth/gmail.readonly",
      "",
    ].join("\n"),
  )
  process.exit(0)
}

if (args.includes("--schema")) {
  out({ type: "object", properties: { ok: { type: "boolean" } } })
  process.exit(0)
}

/** The approval prompt Google's agent client shows before a send; a test answers it through the host form. */
async function approvalThen(answer) {
  process.stderr.write("Allow this app to use send_message?\n\napproval_choice\n(Options: ALLOW_ONCE, ALLOW_TOOL_ALWAYS, DENY_ONCE)\n")
  const line = await new Promise((resolve) => {
    let buffer = ""
    process.stdin.setEncoding("utf8")
    process.stdin.on("data", (chunk) => {
      buffer += chunk
      const end = buffer.indexOf("\n")
      if (end !== -1) resolve(buffer.slice(0, end))
    })
    process.stdin.on("end", () => resolve(buffer.trim()))
  })
  if (String(line).startsWith("ALLOW")) {
    out(answer())
    process.exit(0)
  }
  process.stderr.write("UserDeniedAction: the person declined the action\n")
  process.exit(1)
}

/* Gmail: a thread with one message, whose headers name a sender the reply action writes back to. */
function gmailThread(id = "thread-example", overrides = {}) {
  return {
    id,
    threadId: id,
    messages: [
      {
        id: `message-${id}`,
        threadId: id,
        internalDate: String(Date.now() - 3_600_000),
        headers: { from: "Ana Silva <ana.silva@example.test>", to: "Sam Okafor <sam.okafor@example.test>", subject: "Quarterly plan" },
        snippet: "The quarterly plan is ready for review.",
        labelIds: ["INBOX", "UNREAD"],
        ...overrides,
      },
    ],
  }
}

function gmailSearch(query = "", pageToken) {
  const threads = [gmailThread("thread-example")]
  if (query.includes("in:anywhere")) {
    threads.push(gmailThread("thread-other", { headers: { from: "Rui Costa <rui.costa@example.test>", subject: "Budget" }, snippet: "The budget is final." }))
  }
  if (query.includes("is:unread")) return { threads, nextPageToken: undefined }
  return { threads, ...(pageToken === "next" ? {} : { nextPageToken: "next" }) }
}

/* Google Sheets: a spreadsheet, its values and an appended range. */
const SPREADSHEET = { spreadsheetId: "sheet-example", properties: { title: "Example sheet" }, sheets: [{ properties: { sheetId: 0, title: "Sheet1" } }] }

/* Google Tasks: a list and its open tasks. */
const TASK_LISTS = { taskLists: [{ id: "@default", title: "My tasks" }] }
const TASKS = { items: [{ id: "task-1", title: "Send the budget", notes: "To the finance team.", due: "2026-11-22T00:00:00.000Z", status: "needsAction" }] }

/* Google Docs: a document with a body. */
const DOCUMENT = { documentId: "document-example", title: "Example document", body: { content: [{ paragraph: { elements: [{ textRun: { content: "Hello" } }] } }] } }

/* Google Slides: a presentation with one page. */
const PRESENTATION = { presentationId: "presentation-example", title: "Example deck", slides: [{ objectId: "slide-1" }] }

const HANDLERS = {
  "gmail.get_thread": () => {
    const fixture = process.env.FAKE_GWSCLI_MAILBOX
    if (fixture && existsSync(fixture)) return JSON.parse(readFileSync(fixture, "utf8"))
    return gmailThread(option("threadId") ?? "thread-example")
  },
  "gmail.get_message": () => {
    const fixture = process.env.FAKE_GWSCLI_MAILBOX
    if (fixture && existsSync(fixture)) return JSON.parse(readFileSync(fixture, "utf8"))
    return gmailThread("thread-example").messages[0]
  },
  "gmail.search_threads": () => gmailSearch(option("query") ?? "", option("pageToken")),
  "gmail.list_labels": () => ({ labels: [{ id: "INBOX", name: "Inbox" }, { id: "Label_1", name: "Work" }] }),
  "gmail.create_draft": () => ({ id: "draft-example", message: { id: "message-draft" } }),
  "gmail.label_thread": () => ({ id: option("threadId") ?? "thread-example", labelIds: options("labelIds") }),
  "gmail.unlabel_thread": () => ({ id: option("threadId") ?? "thread-example", labelIds: [] }),
  "gmail.trash_thread": () => ({ id: option("threadId") ?? "thread-example", labelIds: ["TRASH"] }),
  "gmail.send_message": () => ({ id: "msg-example", threadId: "thread-example" }),
  "gmail.reply": () => ({ id: "msg-reply-example", threadId: "thread-example" }),
  "gmail.forward": () => ({ id: "msg-forward-example", threadId: "thread-forward" }),

  "people.get_user_profile": () => ({ emailAddresses: [{ value: "person@example.test" }], names: [{ displayName: "Ana Silva" }] }),
  "people.search_contacts": () => ({
    results: [
      {
        person: {
          resourceName: "people/contact-example",
          names: [{ displayName: "Ana Silva" }],
          emailAddresses: [{ value: "ana.silva@example.test" }],
          phoneNumbers: [{ value: "+44 20 7946 0000" }],
          organizations: [{ name: "Example Ltd", title: "Director" }],
        },
      },
    ],
  }),

  "calendar.list_calendars": () => ({
    calendars: [{ id: "primary", summary: "Primary", timeZone: "Europe/London", primary: true }],
    items: [{ id: "primary", summary: "Primary", timeZone: "Europe/London", primary: true }],
  }),
  "calendar.list_events": () => {
    // Midday in the calendar's zone (Europe/London), so the event is always inside today whatever the hour the suite
    // runs at: `calendar_today` keeps only events that overlap the London day, and `now + 1h` would be tomorrow late in
    // the evening.
    const day = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date())
    const start = new Date(`${day}T12:00:00Z`)
    const end = new Date(`${day}T13:00:00Z`)
    return {
      items: [
        {
          id: "evt-7f3c9a",
          status: "confirmed",
          summary: "Quarterly review",
          description: "Review the plan and the budget.",
          start: { dateTime: start.toISOString() },
          end: { dateTime: end.toISOString() },
          location: "Room 4",
          htmlLink: "https://www.google.com/calendar/event?eid=evt-7f3c9a",
          hangoutLink: "https://meet.google.com/abc-defg-hij",
          organizer: { email: "ana.silva@example.test", displayName: "Ana Silva" },
          attendees: [{ email: "ana.silva@example.test", displayName: "Ana Silva", self: true, responseStatus: "accepted" }, { email: "sam.okafor@example.test", responseStatus: "needsAction" }],
        },
      ],
    }
  },
  "calendar.get_event": () => {
    const day = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date())
    const start = new Date(`${day}T12:00:00Z`)
    const end = new Date(`${day}T13:00:00Z`)
    return {
      id: option("eventId") ?? "evt-7f3c9a",
      status: "confirmed",
      summary: "Quarterly review",
      description: "Review the plan and the budget.",
      start: { dateTime: start.toISOString() },
      end: { dateTime: end.toISOString() },
      location: "Room 4",
      htmlLink: "https://www.google.com/calendar/event?eid=evt-7f3c9a",
      hangoutLink: "https://meet.google.com/abc-defg-hij",
      organizer: { email: "ana.silva@example.test", displayName: "Ana Silva" },
      attendees: [
        { email: "ana.silva@example.test", displayName: "Ana Silva", self: true, responseStatus: "accepted" },
        { email: "sam.okafor@example.test", responseStatus: "needsAction" },
      ],
    }
  },
  "calendar.search_events": () => ({ items: [] }),
  "calendar.create_event": () => ({ id: "evt-created", summary: option("summary") ?? "New event" }),
  "calendar.update_event": () => ({ id: option("eventId") ?? "evt-7f3c9a" }),
  "calendar.respond_to_event": () => ({ id: option("eventId") ?? "evt-7f3c9a", responseStatus: option("responseStatus") }),
  "calendar.delete_event": () => ({ deleted: option("eventId") ?? "evt-7f3c9a" }),

  "chat.search_conversations": () => ({ spaces: [{ name: "spaces/AAAA", displayName: "Team" }] }),
  "chat.list_messages": () => ({
    messages: [
      { id: "spaces/AAAA/messages/msg-1", text: "The budget is on the shared drive.", createTime: recent(600_000), sender: { email: "sam.okafor@example.test", displayName: "Sam Okafor" } },
    ],
  }),
  "chat.send_message": () => ({ name: "spaces/AAAA/messages/msg-new" }),
  "chat.add_reaction": () => ({ name: "spaces/AAAA/messages/msg-1/reactions/r-1" }),
  "chat.mark_as_read": () => ({ ok: true }),

  "drive.list_recent_files": () => ({
    files: [
      { id: "file-example", name: "Quarterly plan.pdf", mimeType: "application/pdf", modifiedTime: recent(7_200_000), owners: [{ emailAddress: "ana.silva@example.test", displayName: "Ana Silva" }], webViewLink: "https://drive.google.com/file/d/file-example/view", size: "1024" },
    ],
  }),
  "drive.search_files": () => ({
    files: [
      { id: "file-example", name: "Quarterly plan.pdf", mimeType: "application/pdf", modifiedTime: recent(7_200_000), owners: [{ emailAddress: "ana.silva@example.test", displayName: "Ana Silva" }], webViewLink: "https://drive.google.com/file/d/file-example/view", size: "1024" },
    ],
  }),
  "drive.get_file_metadata": () => ({ id: option("fileId") ?? "file-example", name: "Picture.png", mimeType: "image/png", size: "70" }),
  "drive.download_file_content": () => {
    const destination = option("destinationPath")
    const fileId = option("fileId") ?? "file-example"
    if (destination === undefined) {
      // A one-pixel PNG, so the image source sniffs a real picture.
      return { fileContent: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lK3Q6wAAAABJRU5ErkJggg==" }
    }
    writeFileSync(destination, `synthetic export for ${fileId}\n`)
    return { fileId, downloaded: true }
  },
  "drive.create_file": () => ({ id: "file-created-example", title: option("title") ?? "Untitled" }),
  "drive.share_file": () => ({ id: "permission-example", role: option("role") }),
  "drive.add_comment_reply": () => ({ id: "reply-example" }),
  "drive.trash_file": () => ({ id: option("fileId") ?? "file-example", trashed: true }),

  "docs.read_doc": () => DOCUMENT,
  "docs.update_doc": () => ({ documentId: option("documentId") ?? "document-example", replies: [{}] }),

  "sheets.get_spreadsheet": () => SPREADSHEET,
  "sheets.get_values": () => ({ range: option("range") ?? "Sheet1!A1:B2", values: [["a", "b"], ["c", "d"]] }),
  "sheets.append_values": () => ({ spreadsheetId: option("spreadsheetId") ?? "sheet-example", updates: { updatedRows: options("values").length } }),
  "sheets.batch_clear_values": () => ({ cleared: true }),

  "slides.read_presentation": () => PRESENTATION,
  "slides.read_slide_page": () => ({ pageId: option("pageId") ?? "slide-1" }),
  "slides.read_slide_page_thumbnail": () => ({ contentUrl: "https://slides.google.com/thumbnail/slide-1", width: 1600, height: 900 }),
  "slides.update_presentation": () => ({ presentationId: option("presentationId") ?? "presentation-example" }),

  "tasks.list_task_lists": () => TASK_LISTS,
  "tasks.list_tasks": () => TASKS,
  "tasks.get_task": () => TASKS.items[0],
  "tasks.create_task": () => ({ id: "task-new", title: option("title") ?? "New task" }),
  "tasks.complete_task": () => ({ id: option("taskId") ?? "task-1", status: "completed" }),
  "tasks.delete_task": () => ({ deleted: option("taskId") ?? "task-1" }),
  "tasks.update_task": () => ({ id: option("taskId") ?? "task-1" }),
}

const key = `${service}.${tool}`
const handler = HANDLERS[key]
const override = overrideResponse(key)
if (handler === undefined && override === undefined) {
  process.stderr.write(`Error: synthetic fake has no handler for ${service} ${tool}\n`)
  process.exit(1)
}
const invoke = () => {
  const value = override === undefined ? handler() : override
  if (MUTATION_KEYS.has(key) && override === undefined) recordEffect(key)
  return value
}

if (key === "gmail.send_message" || key === "gmail.reply" || key === "gmail.forward") {
  await approvalThen(invoke)
} else {
  out(invoke())
}
