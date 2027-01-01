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

function trace(entry) {
  if (process.env.FAKE_GWSCLI_EVENT_LOG) appendFileSync(process.env.FAKE_GWSCLI_EVENT_LOG, `${JSON.stringify(entry)}\n`)
}

function logAnswer(raw) {
  if (process.env.FAKE_GWSCLI_ANSWER_LOG) {
    appendFileSync(process.env.FAKE_GWSCLI_ANSWER_LOG, `${JSON.stringify({ raw, at: Date.now(), pid: process.pid })}\n`)
  }
}

// Record every invocation before any version or argument validation, so malformed attempts stay visible to tests.
const callRecord = {
  argv: args,
  tokenPresent: TOKEN !== "",
  tokenTag: TOKEN_TAG,
  tokenInArgv: typeof process.env.GWSCLI_OAUTH_TOKEN === "string" && process.env.GWSCLI_OAUTH_TOKEN !== "" && args.some((arg) => arg.includes(process.env.GWSCLI_OAUTH_TOKEN)),
  telemetry: process.env.GWSCLI_TELEMETRY_ENABLED,
  home: process.env.HOME,
}
log(callRecord)
trace({ kind: "dispatch", ...callRecord })

/** Parse the argv flags of one synthetic call for synthetic destination-state mutations. */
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

function textFlag(flags, name) {
  const value = flags[name]
  return value === undefined || value === true ? undefined : String(Array.isArray(value) ? value[0] : value)
}

function boolFlag(flags, name) {
  const value = flags[name]
  if (value === undefined) return undefined
  const first = Array.isArray(value) ? value[0] : value
  return first === true || first === "true"
}

function listFlag(flags, name) {
  const value = flags[name]
  if (value === undefined || value === true) return []
  return Array.isArray(value) ? [...value] : [String(value)]
}

function emptyAccountState() {
  return {
    gmail: { threads: {}, drafts: [], sent: [], replies: [] },
    calendar: { events: {}, responses: [], deletions: [] },
    drive: { files: {}, permissions: [], comments: [], exports: [] },
    docs: { documents: {} },
    sheets: { spreadsheets: {} },
    slides: { presentations: {} },
    chat: { messages: [], reactions: [], readMarks: [] },
    tasks: { tasks: {} },
  }
}

function loadState() {
  const path = process.env.FAKE_GWSCLI_STATE
  if (!path) return undefined
  if (!existsSync(path)) return { version: 1, accounts: {} }
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"))
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      if (typeof parsed.accounts !== "object" || parsed.accounts === null || Array.isArray(parsed.accounts)) parsed.accounts = {}
      return parsed
    }
  } catch {
    // fall through to a fresh state
  }
  return { version: 1, accounts: {} }
}

function saveState(state) {
  const path = process.env.FAKE_GWSCLI_STATE
  if (!path || state === undefined) return
  writeFileSync(path, `${JSON.stringify(state, null, 2)}\n`)
}

function accountState(state) {
  const key = TOKEN_TAG ?? "anonymous"
  const current = state.accounts[key]
  const base = emptyAccountState()
  const merged = {
    ...base,
    ...(typeof current === "object" && current !== null && !Array.isArray(current) ? current : {}),
    gmail: { ...base.gmail, ...(current?.gmail ?? {}) },
    calendar: { ...base.calendar, ...(current?.calendar ?? {}) },
    drive: { ...base.drive, ...(current?.drive ?? {}) },
    docs: { documents: { ...(current?.docs?.documents ?? {}) } },
    sheets: { spreadsheets: { ...(current?.sheets?.spreadsheets ?? {}) } },
    slides: { presentations: { ...(current?.slides?.presentations ?? {}) } },
    chat: { ...base.chat, ...(current?.chat ?? {}) },
    tasks: { tasks: { ...(current?.tasks?.tasks ?? {}) } },
  }
  state.accounts[key] = merged
  return merged
}

function mutationAccount() {
  const state = loadState()
  return state === undefined ? undefined : accountState(state)
}

function numberedId(prefix, count) {
  return `${prefix}-${count + 1}`
}

function exampleSuffixedId(base, count) {
  return count === 0 ? base : `${base}-${count + 1}`
}

function applyDocsText(text, requests) {
  let result = text
  for (const raw of requests) {
    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch {
      continue
    }
    for (const request of Array.isArray(parsed) ? parsed : [parsed]) {
      if (request?.insertText?.text !== undefined) {
        const bodyIndex = request.insertText.location?.index
        // Google Docs body content begins at index 1, not the second character.
        const at = typeof bodyIndex === "number" ? Math.max(0, Math.min(result.length, bodyIndex - 1)) : result.length
        const textToInsert = String(request.insertText.text)
        result = result.slice(0, at) + textToInsert + result.slice(at)
      } else if (request?.replaceAllText?.containsText?.text !== undefined) {
        const find = String(request.replaceAllText.containsText.text)
        const replacement = typeof request.replaceAllText.replaceText === "string" ? request.replaceAllText.replaceText : ""
        result = result.split(find).join(replacement)
      } else if (request?.deleteContentRange?.range !== undefined) {
        const rawStart = Number(request.deleteContentRange.range.startIndex ?? 1)
        const rawEnd = Number(request.deleteContentRange.range.endIndex ?? rawStart)
        if (Number.isFinite(rawStart) && Number.isFinite(rawEnd) && rawStart >= 1 && rawEnd >= rawStart) {
          const start = Math.min(result.length, rawStart - 1)
          const end = Math.min(result.length, rawEnd - 1)
          result = result.slice(0, start) + result.slice(end)
        }
      }
    }
  }
  return result
}

/** Record a synthetic destination effect outside the project, after any approval has been given. */
function recordEffect(key, flags) {
  const state = loadState()
  if (state === undefined) return
  const account = accountState(state)
  if (key === "drive.download_file_content" && flags.destinationPath === undefined) return
  if (key === "gmail.create_draft") {
    const draft = {
      id: `draft-${account.gmail.drafts.length + 1}`,
      to: listFlag(flags, "to"),
      cc: listFlag(flags, "cc"),
      bcc: listFlag(flags, "bcc"),
      ...(textFlag(flags, "subject") === undefined ? {} : { subject: textFlag(flags, "subject") }),
      ...(textFlag(flags, "body") === undefined ? {} : { body: textFlag(flags, "body") }),
      ...(textFlag(flags, "replyToMessageId") === undefined ? {} : { replyToMessageId: textFlag(flags, "replyToMessageId") }),
    }
    account.gmail.drafts.push(draft)
  } else if (key === "gmail.send_message") {
    account.gmail.sent.push({
      id: exampleSuffixedId("msg-example", account.gmail.sent.length),
      kind: "message",
      to: listFlag(flags, "to"),
      cc: listFlag(flags, "cc"),
      bcc: listFlag(flags, "bcc"),
      ...(textFlag(flags, "subject") === undefined ? {} : { subject: textFlag(flags, "subject") }),
      ...(textFlag(flags, "body") === undefined ? {} : { body: textFlag(flags, "body") }),
      ...(textFlag(flags, "htmlBody") === undefined ? {} : { htmlBody: textFlag(flags, "htmlBody") }),
    })
  } else if (key === "gmail.forward") {
    account.gmail.sent.push({
      id: exampleSuffixedId("msg-forward-example", account.gmail.sent.length),
      kind: "forward",
      messageId: textFlag(flags, "messageId"),
      to: listFlag(flags, "to"),
      cc: listFlag(flags, "cc"),
      bcc: listFlag(flags, "bcc"),
      ...(textFlag(flags, "forwardText") === undefined ? {} : { forwardText: textFlag(flags, "forwardText") }),
    })
  } else if (key === "gmail.reply") {
    account.gmail.replies.push({
      id: `reply-${account.gmail.replies.length + 1}`,
      messageId: textFlag(flags, "messageId"),
      to: listFlag(flags, "to"),
      body: textFlag(flags, "body") ?? "",
    })
  } else if (key === "gmail.unlabel_thread" || key === "gmail.label_thread" || key === "gmail.trash_thread") {
    const threadId = textFlag(flags, "threadId") ?? ""
    const thread = account.gmail.threads[threadId] ?? { id: threadId, labels: ["INBOX", "UNREAD"] }
    const labels = [...thread.labels]
    if (key === "gmail.unlabel_thread") {
      const remove = new Set(listFlag(flags, "labelIds"))
      thread.labels = labels.filter((label) => !remove.has(label))
    } else if (key === "gmail.label_thread") {
      thread.labels = [...new Set([...labels, ...listFlag(flags, "labelIds")])]
    } else {
      thread.labels = [...new Set([...labels.filter((label) => label !== "INBOX"), "TRASH"])]
    }
    account.gmail.threads[threadId] = thread
  } else if (key === "calendar.create_event") {
    const id = `evt-created-${Object.keys(account.calendar.events).length + 1}`
    account.calendar.events[id] = {
      id,
      summary: textFlag(flags, "summary"),
      start: textFlag(flags, "startTime"),
      end: textFlag(flags, "endTime"),
      ...(textFlag(flags, "calendarId") === undefined ? {} : { calendarId: textFlag(flags, "calendarId") }),
      ...(textFlag(flags, "location") === undefined ? {} : { location: textFlag(flags, "location") }),
      ...(textFlag(flags, "description") === undefined ? {} : { description: textFlag(flags, "description") }),
      ...(textFlag(flags, "timeZone") === undefined ? {} : { timeZone: textFlag(flags, "timeZone") }),
      attendees: [...new Set([...listFlag(flags, "attendeeEmails"), ...listFlag(flags, "attendees")])],
      attachments: [...new Set(listFlag(flags, "attachments"))],
    }
  } else if (key === "calendar.update_event") {
    const id = textFlag(flags, "eventId") ?? "evt-unknown"
    const event = account.calendar.events[id] ?? { id, attendees: [], attachments: [] }
    event.attendees = [...(event.attendees ?? [])]
    event.attachments = [...(event.attachments ?? [])]
    for (const name of [
      "summary",
      "startTime",
      "endTime",
      "timeZone",
      "location",
      "description",
      "visibility",
      "colorId",
      "availability",
      "guestPermissions",
      "notificationLevel",
      "googleMeetUrl",
      "allDay",
      "useDefaultReminders",
      "addGoogleMeetUrl",
    ]) {
      if (flags[name] !== undefined) event[name] = flags[name] === true ? true : textFlag(flags, name) ?? flags[name]
    }
    const removedAttendees = new Set(listFlag(flags, "removedAttendeeEmails"))
    event.attendees = event.attendees.filter((email) => !removedAttendees.has(email))
    event.attendees = [...new Set([...event.attendees, ...listFlag(flags, "addedAttendeeEmails"), ...listFlag(flags, "addedAttendees")])]
    const removedAttachments = new Set(listFlag(flags, "removedAttachmentFileUrls"))
    event.attachments = event.attachments.filter((url) => !removedAttachments.has(url))
    event.attachments = [...new Set([...event.attachments, ...listFlag(flags, "addedAttachments")])]
    account.calendar.events[id] = event
  } else if (key === "calendar.respond_to_event") {
    account.calendar.responses.push({
      id: `response-${account.calendar.responses.length + 1}`,
      eventId: textFlag(flags, "eventId"),
      responseStatus: textFlag(flags, "responseStatus"),
      ...(textFlag(flags, "responseComment") === undefined ? {} : { responseComment: textFlag(flags, "responseComment") }),
      ...(textFlag(flags, "notificationLevel") === undefined ? {} : { notificationLevel: textFlag(flags, "notificationLevel") }),
    })
  } else if (key === "calendar.delete_event") {
    const eventId = textFlag(flags, "eventId") ?? ""
    account.calendar.deletions.push({ eventId })
    delete account.calendar.events[eventId]
  } else if (key === "drive.create_file") {
    const id = `file-created-${Object.keys(account.drive.files).length + 1}`
    account.drive.files[id] = {
      id,
      title: textFlag(flags, "title") ?? "Untitled",
      trashed: false,
      ...(textFlag(flags, "parentId") === undefined ? {} : { parentId: textFlag(flags, "parentId") }),
    }
  } else if (key === "drive.update_file") {
    const fileId = textFlag(flags, "fileId") ?? ""
    const file = account.drive.files[fileId] ?? {
      id: fileId,
      title: "Quarterly plan.pdf",
      parentId: "folder-root",
      writersCanShare: true,
      inheritedPermissionsDisabled: false,
    }
    if (textFlag(flags, "title") !== undefined) file.title = textFlag(flags, "title")
    if (textFlag(flags, "parentId") !== undefined) file.parentId = textFlag(flags, "parentId")
    const writersCanShare = boolFlag(flags, "writersCanShare")
    if (writersCanShare !== undefined) file.writersCanShare = writersCanShare
    const inheritedPermissionsDisabled = boolFlag(flags, "inheritedPermissionsDisabled")
    if (inheritedPermissionsDisabled !== undefined) file.inheritedPermissionsDisabled = inheritedPermissionsDisabled
    account.drive.files[fileId] = file
  } else if (key === "drive.share_file") {
    account.drive.permissions.push({
      fileId: textFlag(flags, "fileId") ?? "",
      role: textFlag(flags, "role") ?? "",
      ...(textFlag(flags, "emailAddress") === undefined ? {} : { emailAddress: textFlag(flags, "emailAddress") }),
      ...(textFlag(flags, "permissionId") === undefined ? {} : { permissionId: textFlag(flags, "permissionId") }),
      ...(textFlag(flags, "chatSpaceId") === undefined ? {} : { chatSpaceId: textFlag(flags, "chatSpaceId") }),
      ...(textFlag(flags, "expirationTime") === undefined ? {} : { expirationTime: textFlag(flags, "expirationTime") }),
    })
  } else if (key === "drive.add_comment_reply") {
    account.drive.comments.push({
      id: `comment-${account.drive.comments.length + 1}`,
      fileId: textFlag(flags, "fileId") ?? "",
      commentId: textFlag(flags, "commentId") ?? "",
      replyContent: textFlag(flags, "replyContent") ?? "",
    })
  } else if (key === "drive.trash_file") {
    const fileId = textFlag(flags, "fileId") ?? ""
    account.drive.files[fileId] = { ...(account.drive.files[fileId] ?? { id: fileId }), id: fileId, trashed: true }
  } else if (key === "drive.download_file_content") {
    const destinationPath = textFlag(flags, "destinationPath") ?? ""
    let bytes = 0
    try {
      bytes = readFileSync(destinationPath).length
    } catch {
      bytes = 0
    }
    account.drive.exports.push({
      id: `export-${account.drive.exports.length + 1}`,
      fileId: textFlag(flags, "fileId") ?? "",
      destinationPath,
      bytes,
    })
  } else if (key === "docs.update_doc") {
    const documentId = textFlag(flags, "documentId") ?? ""
    const requests = listFlag(flags, "requests")
    const existing = account.docs.documents[documentId] ?? { documentId, text: "Hello", requests: [] }
    const applied = [...existing.requests, ...requests]
    account.docs.documents[documentId] = {
      documentId,
      text: applyDocsText(existing.text, requests),
      requests: applied,
    }
  } else if (key === "sheets.append_values") {
    const spreadsheetId = textFlag(flags, "spreadsheetId") ?? ""
    const range = textFlag(flags, "range") ?? ""
    const values = listFlag(flags, "values")
    const rows = values.map((row) => row.split(","))
    const sheetName = range.includes("!") ? range.slice(0, range.indexOf("!")) : "Sheet1"
    const spreadsheet = account.sheets.spreadsheets[spreadsheetId] ?? {
      spreadsheetId,
      title: "Example sheet",
      sheets: {},
      appends: [],
    }
    const tab = spreadsheet.sheets[sheetName] ?? { name: sheetName, rows: [] }
    tab.rows = [...tab.rows, ...rows]
    spreadsheet.sheets[sheetName] = tab
    spreadsheet.appends = [...(spreadsheet.appends ?? []), { range, values, rows }]
    account.sheets.spreadsheets[spreadsheetId] = spreadsheet
  } else if (key === "sheets.batch_clear_values") {
    const spreadsheetId = textFlag(flags, "spreadsheetId") ?? ""
    const spreadsheet = account.sheets.spreadsheets[spreadsheetId]
    if (spreadsheet) {
      for (const tab of Object.values(spreadsheet.sheets)) tab.rows = []
    }
  } else if (key === "slides.update_presentation") {
    const presentationId = textFlag(flags, "presentationId") ?? ""
    const requests = listFlag(flags, "requests")
    const existing = account.slides.presentations[presentationId] ?? { presentationId, slideCount: 1, requests: [] }
    let slideCount = existing.slideCount
    for (const raw of requests) {
      try {
        const parsed = JSON.parse(raw)
        for (const request of Array.isArray(parsed) ? parsed : [parsed]) if (request?.createSlide !== undefined) slideCount += 1
      } catch {
        // leave the slide count for an unparsed request
      }
    }
    account.slides.presentations[presentationId] = {
      presentationId,
      slideCount,
      requests: [...existing.requests, ...requests],
    }
  } else if (key === "chat.send_message") {
    account.chat.messages.push({
      id: `chat-message-${account.chat.messages.length + 1}`,
      conversationId: textFlag(flags, "conversationId") ?? "",
      messageText: textFlag(flags, "messageText") ?? "",
      ...(textFlag(flags, "threadId") === undefined ? {} : { threadId: textFlag(flags, "threadId") }),
    })
  } else if (key === "chat.add_reaction") {
    account.chat.reactions.push({
      id: `chat-reaction-${account.chat.reactions.length + 1}`,
      messageId: textFlag(flags, "messageId") ?? "",
      emoji: textFlag(flags, "emoji") ?? "",
    })
  } else if (key === "chat.mark_as_read") {
    account.chat.readMarks.push({
      conversationIds: listFlag(flags, "conversationIds"),
      threadIds: listFlag(flags, "threadIds"),
    })
  } else if (key === "tasks.create_task") {
    const id = `task-new-${Object.keys(account.tasks.tasks).length + 1}`
    account.tasks.tasks[id] = {
      id,
      title: textFlag(flags, "title") ?? "",
      status: "needsAction",
      ...(textFlag(flags, "description") === undefined ? {} : { description: textFlag(flags, "description") }),
      ...(textFlag(flags, "taskListId") === undefined ? {} : { taskListId: textFlag(flags, "taskListId") }),
      ...(textFlag(flags, "deadlineDate") === undefined ? {} : { deadlineDate: textFlag(flags, "deadlineDate") }),
      ...(textFlag(flags, "scheduledDate") === undefined ? {} : { scheduledDate: textFlag(flags, "scheduledDate") }),
    }
  } else if (key === "tasks.complete_task") {
    const taskId = textFlag(flags, "taskId") ?? ""
    account.tasks.tasks[taskId] = { ...(account.tasks.tasks[taskId] ?? { id: taskId }), id: taskId, status: "completed" }
  } else if (key === "tasks.delete_task") {
    const taskId = textFlag(flags, "taskId") ?? ""
    account.tasks.tasks[taskId] = { ...(account.tasks.tasks[taskId] ?? { id: taskId }), id: taskId, deleted: true }
  } else if (key === "tasks.update_task") {
    const taskId = textFlag(flags, "taskId") ?? ""
    account.tasks.tasks[taskId] = { ...(account.tasks.tasks[taskId] ?? { id: taskId }), id: taskId, ...(textFlag(flags, "title") === undefined ? {} : { title: textFlag(flags, "title") }) }
  }
  saveState(state)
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
  "drive.update_file",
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
    process.stdin.on("end", () => resolve(buffer))
  })
  const decision = String(line)
  logAnswer(decision)
  if (decision === "ALLOW_ONCE" || decision === "ALLOW_TOOL_ALWAYS") {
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
        internalDate: process.env.FAKE_GWSCLI_FIXED_TIME ?? String(Date.now() - 3_600_000),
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
    const id = option("threadId") ?? "thread-example"
    const thread = gmailThread(id)
    if (process.env.FAKE_GWSCLI_STATEFUL_READS === "1") {
      const state = loadState()
      const account = state === undefined ? undefined : accountState(state)
      const persisted = account?.gmail.threads[id]
      if (persisted !== undefined && persisted !== null && typeof persisted === "object" && Array.isArray(persisted.labels)) {
        thread.messages[0].labelIds = [...persisted.labels]
      }
    }
    return thread
  },
  "gmail.get_message": () => {
    const fixture = process.env.FAKE_GWSCLI_MAILBOX
    if (fixture && existsSync(fixture)) return JSON.parse(readFileSync(fixture, "utf8"))
    return gmailThread("thread-example").messages[0]
  },
  "gmail.search_threads": () => gmailSearch(option("query") ?? "", option("pageToken")),
  "gmail.list_labels": () => ({ labels: [{ id: "INBOX", name: "Inbox" }, { id: "Label_1", name: "Work" }] }),
  "gmail.create_draft": () => {
    const account = mutationAccount()
    const id = numberedId("draft", account?.gmail.drafts.length ?? 0)
    return { id, message: { id: `message-${id}` } }
  },
  "gmail.label_thread": () => ({ id: option("threadId") ?? "thread-example", labelIds: options("labelIds") }),
  "gmail.unlabel_thread": () => ({ id: option("threadId") ?? "thread-example", labelIds: [] }),
  "gmail.trash_thread": () => ({ id: option("threadId") ?? "thread-example", labelIds: ["TRASH"] }),
  "gmail.send_message": () => {
    const account = mutationAccount()
    return { id: exampleSuffixedId("msg-example", account?.gmail.sent.length ?? 0), threadId: "thread-example" }
  },
  "gmail.reply": () => {
    const account = mutationAccount()
    return { id: numberedId("reply", account?.gmail.replies.length ?? 0), threadId: "thread-example" }
  },
  "gmail.forward": () => {
    const account = mutationAccount()
    return { id: exampleSuffixedId("msg-forward-example", account?.gmail.sent.length ?? 0), threadId: "thread-forward" }
  },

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
  "calendar.create_event": () => {
    const account = mutationAccount()
    const id = numberedId("evt-created", Object.keys(account?.calendar.events ?? {}).length)
    return { id, summary: option("summary") ?? "New event" }
  },
  "calendar.update_event": () => ({ id: option("eventId") ?? "evt-7f3c9a" }),
  "calendar.respond_to_event": () => {
    const account = mutationAccount()
    return { id: numberedId("response", account?.calendar.responses.length ?? 0), responseStatus: option("responseStatus") }
  },
  "calendar.delete_event": () => ({ deleted: option("eventId") ?? "evt-7f3c9a" }),

  "chat.search_conversations": () => ({ spaces: [{ name: "spaces/AAAA", displayName: "Team" }] }),
  "chat.list_messages": () => ({
    messages: [
      { id: "spaces/AAAA/messages/msg-1", text: "The budget is on the shared drive.", createTime: recent(600_000), sender: { email: "sam.okafor@example.test", displayName: "Sam Okafor" } },
    ],
  }),
  "chat.send_message": () => {
    const account = mutationAccount()
    const conversationId = option("conversationId") ?? "spaces/AAAA"
    return { name: `${conversationId}/messages/${numberedId("chat-message", account?.chat.messages.length ?? 0)}` }
  },
  "chat.add_reaction": () => {
    const account = mutationAccount()
    const messageId = option("messageId") ?? "spaces/AAAA/messages/msg-1"
    return { name: `${messageId}/reactions/${numberedId("chat-reaction", account?.chat.reactions.length ?? 0)}` }
  },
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
  "drive.get_file_metadata": () => {
    const fileId = option("fileId") ?? "file-example"
    const state = loadState()
    const file = state === undefined ? undefined : accountState(state).drive.files[fileId]
    if (file !== undefined) {
      return {
        ...file,
        id: fileId,
        name: file.title ?? file.name ?? "Quarterly plan.pdf",
        mimeType: file.mimeType ?? "application/pdf",
      }
    }
    return { id: fileId, name: "Picture.png", mimeType: "image/png", size: "70" }
  },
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
  "drive.create_file": () => {
    const account = mutationAccount()
    const id = numberedId("file-created", Object.keys(account?.drive.files ?? {}).length)
    return { id, title: option("title") ?? "Untitled" }
  },
  "drive.update_file": () => ({ id: option("fileId") ?? "file-example", updated: true }),
  "drive.share_file": () => ({ id: "permission-example", role: option("role") }),
  "drive.add_comment_reply": () => {
    const account = mutationAccount()
    return { id: numberedId("comment", account?.drive.comments.length ?? 0) }
  },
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
  "tasks.create_task": () => {
    const account = mutationAccount()
    return { id: numberedId("task-new", Object.keys(account?.tasks.tasks ?? {}).length), title: option("title") ?? "New task" }
  },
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
  if (MUTATION_KEYS.has(key) && override === undefined) recordEffect(key, flagsOf())
  if (process.env.FAKE_GWSCLI_LOSE_RESPONSE_OPERATION === key) {
    process.stderr.write("Error: synthetic response lost after applied write\n")
    process.exit(1)
  }
  return value
}

if (key === "gmail.send_message" || key === "gmail.reply" || key === "gmail.forward") {
  await approvalThen(invoke)
} else {
  out(invoke())
}
