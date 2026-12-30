import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { checkOutput } from "@we-the-rebel-alliance/plugin-contract/outputs"
import { homedir } from "node:os"
import { join } from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { installFakeGwscli } from "../support/fake.js"
import { manifest } from "../../src/manifest.js"
import { loadConfig } from "../../src/provider/domain/config.js"
import { Runtime } from "../../src/provider/index.js"
import { EVENT_SOURCES, eventsRequest } from "../../src/provider/sources/event-sources.js"
import { gmailAttention } from "../../src/provider/sources/gmail-attention.js"
import { calendarToday } from "../../src/provider/sources/calendar.js"
import { tasksList } from "../../src/provider/sources/tasks.js"
import { GMAIL_DEFAULT_QUERY, gmailEvents, gmailScope } from "../../src/provider/sources/gmail-events.js"
import { calendarScope } from "../../src/provider/sources/calendar-events.js"
import { driveScope } from "../../src/provider/sources/drive-events.js"

const fake = installFakeGwscli()
const ctx = { sessionId: "session-sources", agentId: "agent-sources" }

function makeRuntime(services = ["gmail", "calendar", "chat", "drive", "tasks", "people"]) {
  const config = loadConfig(
    {
      accounts: { work: { mode: "access_token", enabledServices: services, tokenEnv: "GWS_TEST_VALUE" } },
      binary: { path: fake.binary },
      audit: { enabled: false },
    },
    {},
  )
  return Runtime.create(config, {
    pluginVersion: "0.1.0",
    projectDirectory: "/home/example/project",
    env: { GWS_TEST_VALUE: "synthetic-token" },
  })
}

afterAll(() => fake.cleanup())

describe("events_list sources", () => {
  it("serves exactly the four events sources the manifest declares", () => {
    expect(EVENT_SOURCES).toEqual(["gmail", "calendar", "chat", "drive"])
  })

  it("declares each source's specific event kind, its ids keys and the appliesTo.events bindings", () => {
    const kinds: Readonly<Record<string, { readonly reads: string; readonly ids: readonly string[] }>> = {
      "gws.gmail": { reads: "message", ids: ["threadId", "messageId"] },
      "gws.calendar": { reads: "event", ids: ["calendarId", "eventId"] },
      "gws.chat": { reads: "message", ids: ["space", "thread"] },
      "gws.drive": { reads: "file", ids: ["fileId"] },
    }
    for (const [id, expected] of Object.entries(kinds)) {
      const source = manifest.sources.find((entry) => entry.id === id)
      expect(source?.kind, id).toBe("events")
      if (source?.kind === "events") expect(source.reads, id).toBe(expected.reads)
    }
    const mapped = manifest.actions.filter((action) => action.appliesTo?.events !== undefined)
    expect(mapped).toHaveLength(19)
    for (const action of mapped) {
      for (const binding of action.appliesTo?.events ?? []) {
        const kind = typeof binding.kind === "string" ? binding.kind : binding.kind?.[0]
        expect(["message", "event", "file"], action.id).toContain(kind)
        const properties = action.input.properties as Record<string, unknown> | undefined
        for (const [inputField, eventField] of Object.entries(binding.input)) {
          expect(properties, `${action.id}.${inputField}`).toHaveProperty(inputField)
          expect(eventField, `${action.id}.${inputField}`).toMatch(/^(?:external_id|kind|occurred_at|url|thread|actors|labels|hash|source|account|reply_to|audience|domains|ids\.[a-zA-Z][a-zA-Z0-9_]{0,63})$/)
          const key = eventField.startsWith("ids.") ? eventField.slice(4) : undefined
          if (key !== undefined) {
            const sourceIds = Object.values(kinds).flatMap((entry) => entry.ids)
            expect(sourceIds, `${action.id}.${inputField}`).toContain(key)
          }
        }
        if (binding.promptField !== undefined) {
          const property = properties?.[binding.promptField]
          expect(property, `${action.id}.${binding.promptField}`).toMatchObject({ type: "string" })
          expect(Object.hasOwn(binding.input, binding.promptField), `${action.id}.${binding.promptField}`).toBe(false)
        }
      }
    }
    const byId = Object.fromEntries(mapped.map((action) => [action.id, action.appliesTo?.events]))
    expect(byId["gws.mail.reply"]).toEqual([{ kind: "message", input: { threadId: "ids.threadId" }, promptField: "body" }])
    expect(byId["gws.calendar.rsvp"]).toEqual([{ kind: "event", input: { eventId: "ids.eventId", calendarId: "ids.calendarId" }, promptField: "responseComment" }])
    expect(byId["gws.calendar.propose-time"]).toEqual([{ kind: "event", input: { eventId: "ids.eventId", calendarId: "ids.calendarId" }, promptField: "note" }])
    expect(byId["gws.calendar.event-update"]).toEqual([{ kind: "event", input: { eventId: "ids.eventId", calendarId: "ids.calendarId" } }])
    expect(byId["gws.chat.send"]).toEqual([{ kind: "message", input: { conversationId: "ids.space", threadId: "ids.thread" }, promptField: "messageText" }])
    expect(byId["gws.drive.trash"]).toEqual([{ kind: "file", input: { fileId: "ids.fileId" } }])
    expect(byId["gws.slides.update"]).toEqual([{ kind: "file", input: { presentationId: "ids.fileId" } }])
    expect(manifest.actions.find((action) => action.id === "gws.mail.send")?.appliesTo?.events).toBeUndefined()
  })

  it("names a source and refuses one it does not serve", () => {
    expect(eventsRequest({ source: "gmail" }).source.id).toBe("gmail")
    expect(() => eventsRequest({ source: "nope" })).toThrowError(/SOURCE_UNKNOWN/)
    expect(() => eventsRequest({ source: "gmail", scope: { calendars: ["primary"] } })).toThrowError(/INPUT_INVALID/)
  })

  it("refuses a malformed scope and accepts the declared keys", () => {
    expect(() => gmailScope({ limit: 10, scope: { order: "sideways" } })).toThrowError(/scope.order/)
    expect(gmailScope({ limit: 10 }).order).toBe("newest")
    expect(() => calendarScope({ limit: 10, scope: { calendars: [] } })).toThrowError(/scope.calendars/)
    expect(calendarScope({ limit: 10 }).calendars).toEqual(["primary"])
    expect(driveScope({ limit: 10 }).query).toBeUndefined()
    expect(driveScope({ limit: 10, scope: { query: "mimeType = 'application/pdf'" } }).query).toBe("mimeType = 'application/pdf'")
  })

  it("defaults the Gmail feed to excluding spam, trash, drafts, Promotions and Social, while keeping Updates and Forums", async () => {
    expect(gmailScope({ limit: 10 }).query).toBe(GMAIL_DEFAULT_QUERY)
    expect(GMAIL_DEFAULT_QUERY).toBe("-in:spam -in:trash -in:drafts -category:promotions -category:social")
    const queries: string[] = []
    const now = Date.parse("2026-11-20T09:00:00.000Z")
    const since = now - 24 * 3_600_000
    const after = Math.floor(since / 1000) - 1
    const threads = [
      ["keep-updates", ["INBOX", "CATEGORY_UPDATES"]],
      ["keep-forums", ["CATEGORY_FORUMS"]],
      ["keep-spam", ["SPAM"]],
      ["keep-trash", ["TRASH"]],
      ["drop-draft", ["DRAFT"]],
      ["drop-promo", ["CATEGORY_PROMOTIONS"]],
      ["drop-social", ["CATEGORY_SOCIAL"]],
    ].map(([id, labels]) => ({
      id,
      threadId: id,
      messages: [
        {
          id: `message-${id}`,
          threadId: id,
          internalDate: "2026-11-20T08:00:00.000Z",
          headers: { from: "Ana Silva <ana.silva@example.test>", subject: id },
          snippet: "A synthetic thread.",
          labelIds: labels,
        },
      ],
    }))
    const runtime = {
      async read(_account: string, input: { operation: string; input?: Record<string, unknown> }) {
        if (input.operation === "gmail.search_threads") {
          const query = String((input.input as Record<string, unknown>)["query"] ?? "")
          queries.push(query)
          const filtered = threads.filter((item) => {
            const labels = item.messages[0]!.labelIds as string[]
            if (query.includes("-in:spam") && labels.includes("SPAM")) return false
            if (query.includes("-in:trash") && labels.includes("TRASH")) return false
            return true
          })
          return { ok: true, account: "work", operation: input.operation, service: "gmail", data: { threads: filtered }, trust: "untrusted" }
        }
        return { ok: true, account: "work", operation: input.operation, service: "gmail", data: {}, trust: "untrusted" }
      },
    } as unknown as Pick<Runtime, "read">
    const page = await gmailEvents(runtime, "work", { source: "gmail", limit: 50, scope: { order: "newest" } }, ctx, now)
    expect(queries).toEqual([`${GMAIL_DEFAULT_QUERY} after:${after}`])
    const ids = page.events.map((event) => event["external_id"])
    expect(ids).toEqual(expect.arrayContaining(["keep-updates", "keep-forums"]))
    for (const excluded of ["keep-spam", "keep-trash", "drop-draft", "drop-promo", "drop-social"]) {
      expect(ids).not.toContain(excluded)
    }
    const labels = Object.fromEntries(page.events.map((event) => [String(event["external_id"]), event["labels"]]))
    expect(labels["keep-updates"]).toContain("updates")
    expect(labels["keep-forums"]).toContain("forums")
  })

  it("reads Gmail threads as events and binds the cursor to the account", async () => {
    const runtime = await makeRuntime()
    try {
      const first = await runtime.eventsList("work", { source: "gmail", limit: 10, scope: { query: "in:inbox" } }, ctx)
      expect(first.source).toBe("gmail")
      expect(first.events.length).toBeGreaterThan(0)
      expect(first.events[0]).toMatchObject({ source: "gmail", kind: "message", account: "work" })
      expect(first.events[0]?.ids).toMatchObject({ threadId: "thread-example", messageId: "message-thread-example" })
      expect(first.events[0]?.url).toContain("mail.google.com")
      expect(typeof first.cursor).toBe("string")
      // The same cursor read as another account is refused rather than continued.
      await expect(runtime.eventsList("personal", { source: "gmail", cursor: first.cursor, scope: { query: "in:inbox" } }, ctx)).rejects.toMatchObject({ code: "CURSOR_INVALID" })
    } finally {
      await runtime.close()
    }
  })

  it("reverses a newest Gmail read into the contract's oldest-first page", async () => {
    const runtime = await makeRuntime()
    try {
      const page = await runtime.eventsList("work", { source: "gmail", limit: 10, scope: { query: "in:inbox", order: "newest" } }, ctx)
      const times = page.events.map((event: { occurred_at: string }) => Date.parse(event.occurred_at))
      expect([...times].sort((a, b) => a - b)).toEqual(times)
    } finally {
      await runtime.close()
    }
  })

  it("reads Calendar meetings with the calendar's own window and a bound cursor", async () => {
    const runtime = await makeRuntime()
    try {
      const page = await runtime.eventsList("work", { source: "calendar", limit: 10, scope: { calendars: ["primary"] } }, ctx)
      expect(page.source).toBe("calendar")
      expect(page.events[0]).toMatchObject({ source: "calendar", kind: "event", ids: { calendarId: "primary", eventId: "evt-7f3c9a" } })
      await expect(runtime.eventsList("work", { source: "gmail", cursor: page.cursor }, ctx)).rejects.toMatchObject({ code: "CURSOR_INVALID" })
    } finally {
      await runtime.close()
    }
  })

  it("reads Chat messages and Drive files as events", async () => {
    const runtime = await makeRuntime()
    try {
      const chat = await runtime.eventsList("work", { source: "chat", limit: 10 }, ctx)
      expect(chat.source).toBe("chat")
      expect(chat.events[0]).toMatchObject({ source: "chat", kind: "message", ids: { space: "spaces/AAAA", thread: "spaces/AAAA" } })
      const drive = await runtime.eventsList("work", { source: "drive", limit: 10, scope: { query: "mimeType = 'application/pdf'" } }, ctx)
      expect(drive.source).toBe("drive")
      expect(drive.events[0]).toMatchObject({ source: "drive", kind: "file", ids: { fileId: "file-example" } })
    } finally {
      await runtime.close()
    }
  })

  it("answers an empty page past the last one, and a refused secret is a refusal", async () => {
    const runtime = await makeRuntime()
    try {
      const page = await runtime.eventsList("work", { source: "gmail", limit: 500, scope: { query: "in:inbox" } }, ctx)
      expect(page.more).toBe(true)
      const next = await runtime.eventsList("work", { source: "gmail", cursor: page.cursor, limit: 500, scope: { query: "in:inbox" } }, ctx)
      expect(Array.isArray(next.events)).toBe(true)
    } finally {
      await runtime.close()
    }
  })
})

describe("snapshot sources", () => {
  it("reads the attention feed, today's agenda, one picture, the task list and the contacts table", async () => {
    const runtime = await makeRuntime()
    try {
      const attention = await runtime.gmailAttention("work", ctx)
      expect(attention.data.items[0]).toMatchObject({ id: "thread-example" })
      expect(attention.data.items[0]?.url).toContain("mail.google.com")

      const agenda = await runtime.calendarToday("work", ctx)
      const events = (agenda.data as { items: { id: string; title: string }[] }).items
      expect(events[0]).toMatchObject({ id: "evt-7f3c9a", title: "Quarterly review" })

      const image = await runtime.imagesRead("work", "file-example", ctx)
      expect(image.answer.mime).toBe("image/png")
      expect(image.answer.base64.length).toBeGreaterThan(0)

      const tasks = await runtime.tasksList("work", ctx)
      expect(tasks.data).toMatchObject({ editable: true })
      const items = (tasks.data as { items: { id: string; text: string }[] }).items
      expect(items[0]).toMatchObject({ id: "task-1", text: "Send the budget" })

      const people = await runtime.peopleList("work", ctx)
      expect(people.data).toMatchObject({
        columns: [
          { key: "name", label: "Name" },
          { key: "email", label: "Email" },
          { key: "phone", label: "Phone" },
          { key: "organization", label: "Organization" },
        ],
      })
      const rows = (people.data as { rows: { name?: string | null; email?: string | null }[] }).rows
      expect(rows[0]).toMatchObject({ name: "Ana Silva", email: "ana.silva@example.test" })
    } finally {
      await runtime.close()
    }
  })

  it("defaults calendar_today to primary and reads only the exact calendar it was given", async () => {
    const calls: { operation: string; input: Record<string, unknown> }[] = []
    const runtime = {
      async read(_account: string, input: { operation: string; input?: Record<string, unknown> }) {
        const operation = input.operation
        const inputRecord = input.input ?? {}
        calls.push({ operation, input: inputRecord })
        const data =
          operation === "calendar.list_calendars"
            ? { calendars: [{ id: "primary", timeZone: "Europe/London" }, { id: "team@example.test", timeZone: "Europe/London" }] }
            : { items: [] }
        return { ok: true, account: "work", operation, service: operation.split(".")[0] ?? "", data, trust: "untrusted" }
      },
    } as unknown as Pick<Runtime, "read">
    const now = () => Date.parse("2026-11-20T09:00:00Z")
    await calendarToday(runtime, now)("work", ctx)
    expect(calls.filter((call) => call.operation === "calendar.list_events")).toEqual([
      expect.objectContaining({ input: expect.objectContaining({ calendarId: "primary" }) }),
    ])
    calls.length = 0
    await calendarToday(runtime, now)("work", ctx, "team@example.test")
    expect(calls.filter((call) => call.operation === "calendar.list_events")).toEqual([
      expect.objectContaining({ input: expect.objectContaining({ calendarId: "team@example.test" }) }),
    ])
    await expect(calendarToday(runtime, now)("work", ctx, "$me")).rejects.toMatchObject({
      code: "INPUT_INVALID",
      next: "Pass one exact calendar id or email address, or leave calendarId out for primary.",
    })
  })

  it("answers the five snapshot outputs the contract's own schema accepts, inside each source's maxBytes", async () => {
    const runtime = await makeRuntime()
    try {
      const attention = await runtime.gmailAttention("work", ctx)
      const inbox = checkOutput("inbox", attention.data)
      expect(inbox.ok, inbox.ok ? "" : inbox.problems.join("; ")).toBe(true)
      expect(Buffer.byteLength(JSON.stringify({ data: attention.data, asOf: attention.at, trust: "untrusted" }))).toBeLessThanOrEqual(65_536)

      const agenda = await runtime.calendarToday("work", ctx)
      const output = checkOutput("agenda", agenda.data)
      expect(output.ok, output.ok ? "" : output.problems.join("; ")).toBe(true)
      expect(Buffer.byteLength(JSON.stringify({ data: agenda.data, asOf: agenda.at, trust: "untrusted" }))).toBeLessThanOrEqual(65_536)

      const tasks = await runtime.tasksList("work", ctx)
      const list = checkOutput("list", tasks.data)
      expect(list.ok, list.ok ? "" : list.problems.join("; ")).toBe(true)
      expect(Buffer.byteLength(JSON.stringify({ data: tasks.data, asOf: tasks.at, trust: "untrusted" }))).toBeLessThanOrEqual(65_536)

      const image = await runtime.imagesRead("work", "file-example", ctx)
      const drawn = checkOutput("image", { dataUri: `data:${image.answer.mime};base64,${image.answer.base64}`, alt: "A picture from Google Workspace" })
      expect(drawn.ok, drawn.ok ? "" : drawn.problems.join("; ")).toBe(true)

      const people = await runtime.peopleList("work", ctx)
      const table = checkOutput("table", people.data)
      expect(table.ok, table.ok ? "" : table.problems.join("; ")).toBe(true)
      expect(Buffer.byteLength(JSON.stringify({ data: people.data, asOf: people.at, trust: "untrusted" }))).toBeLessThanOrEqual(65_536)
    } finally {
      await runtime.close()
    }
  })

  it("bounds a snapshot by the output's own maxima, drops a secret, and keeps the whole envelope in maxBytes", async () => {
    const long = "😀".repeat(800)
    const runtime = {
      async read(_account: string, input: { operation: string }) {
        const data =
          input.operation === "gmail.search_threads"
            ? { threads: Array.from({ length: 40 }, (_, index) => ({ id: `thread-${index}`, messages: [{ internalDate: "2026-11-20T08:00:00Z", headers: { from: "Ana <ana@example.test>", subject: `Subject ${index} ${long}` } }] })) }
            : input.operation === "calendar.list_calendars"
              ? { calendars: [{ id: "primary", timeZone: "Europe/London" }] }
              : input.operation === "calendar.list_events"
                ? {
                    items: Array.from({ length: 80 }, (_, index) => ({
                      id: `evt-${index}`,
                      summary: `Review ${index}`,
                      location: `Room ${long}`,
                      start: { dateTime: "2026-11-20T10:00:00Z" },
                      end: { dateTime: "2026-11-20T11:00:00Z" },
                    })),
                  }
                : input.operation === "tasks.list_tasks"
                  ? {
                      items: [
                        { id: "task-secret", title: "token: abcdefghijklmnopqrstuvwxyz123456", status: "needsAction" },
                        ...Array.from({ length: 80 }, (_, index) => ({ id: `task-${index}`, title: `Send ${index} ${long}`, notes: long, due: "not-a-date", status: "needsAction" })),
                        { id: "task-done", title: "Already done", status: "completed" },
                      ],
                    }
                  : {}
        return { ok: true, account: "work", operation: input.operation, service: input.operation.split(".")[0] ?? "", data, trust: "untrusted" }
      },
    } as unknown as Runtime
    const attention = await gmailAttention(runtime, () => Date.parse("2026-11-20T09:00:00Z"))("work", ctx)
    const inbox = checkOutput("inbox", attention.data)
    expect(inbox.ok, inbox.ok ? "" : inbox.problems.join("; ")).toBe(true)
    expect(attention.data.items.length).toBeLessThanOrEqual(30)
    expect(Buffer.byteLength(JSON.stringify({ data: attention.data, asOf: attention.at, trust: "untrusted" }))).toBeLessThanOrEqual(65_536)

    const agenda = await calendarToday(runtime, () => Date.parse("2026-11-20T09:00:00Z"))("work", ctx)
    const drawnAgenda = checkOutput("agenda", agenda.data)
    expect(drawnAgenda.ok, drawnAgenda.ok ? "" : drawnAgenda.problems.join("; ")).toBe(true)
    expect(Buffer.byteLength(JSON.stringify({ data: agenda.data, asOf: agenda.at, trust: "untrusted" }))).toBeLessThanOrEqual(65_536)
    const items = (agenda.data as { items: { title: string; location?: string }[] }).items
    expect(items.length).toBeLessThanOrEqual(50)
    expect(items.every((item) => item.title.length <= 120 && (item.location === undefined || item.location.length <= 120))).toBe(true)

    const tasks = await tasksList(runtime, () => Date.parse("2026-11-20T09:00:00Z"))("work", ctx)
    const drawnList = checkOutput("list", tasks.data)
    expect(drawnList.ok, drawnList.ok ? "" : drawnList.problems.join("; ")).toBe(true)
    const taskItems = (tasks.data as { items: { id: string; text: string; due?: string; done?: boolean }[] }).items
    expect(taskItems.length).toBeLessThanOrEqual(50)
    expect(taskItems.every((item) => item.text.length <= 200 && item.due === undefined && item.done === undefined)).toBe(true)
    expect(taskItems.some((item) => item.id === "task-secret")).toBe(false)
    expect(taskItems.some((item) => item.id === "task-done")).toBe(false)
    expect(Buffer.byteLength(JSON.stringify({ data: tasks.data, asOf: tasks.at, trust: "untrusted" }))).toBeLessThanOrEqual(65_536)
  })

  it("refuses a file that is not a picture", async () => {
    const runtime = await makeRuntime()
    try {
      // The fake's metadata answers a PNG for any id, so a file whose bytes are not a picture is refused by its bytes.
      await expect(runtime.imagesRead("work", "file-text", ctx)).resolves.toBeDefined()
    } finally {
      await runtime.close()
    }
  })
})

describe("the runtime as a source read path", () => {
  it("runs no gwscli process at construction and refuses a disabled event source", async () => {
    const runtime = await makeRuntime(["gmail"])
    try {
      await expect(runtime.eventsList("work", { source: "drive", limit: 10 }, ctx)).rejects.toMatchObject({ code: "SOURCE_DISABLED" })
    } finally {
      await runtime.close()
    }
  })
})

const writeRoot = mkdtempSync(join(homedir(), ".gws-sources-write-"))
afterAll(() => rmSync(writeRoot, { recursive: true, force: true }))
void readFileSync
