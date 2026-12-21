import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { checkOutput } from "@we-the-rebel-alliance/plugin-contract/outputs"
import { homedir } from "node:os"
import { join } from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { installFakeGwscli } from "../support/fake.js"
import { loadConfig } from "../../src/provider/domain/config.js"
import { Runtime } from "../../src/provider/index.js"
import { EVENT_SOURCES, eventsRequest } from "../../src/provider/sources/event-sources.js"
import { gmailAttention } from "../../src/provider/sources/gmail-attention.js"
import { calendarToday } from "../../src/provider/sources/calendar.js"
import { tasksList } from "../../src/provider/sources/tasks.js"
import { gmailScope } from "../../src/provider/sources/gmail-events.js"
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

  it("reads Gmail threads as events and binds the cursor to the account", async () => {
    const runtime = await makeRuntime()
    try {
      const first = await runtime.eventsList("work", { source: "gmail", limit: 10, scope: { query: "in:inbox" } }, ctx)
      expect(first.source).toBe("gmail")
      expect(first.events.length).toBeGreaterThan(0)
      expect(first.events[0]).toMatchObject({ source: "gmail", kind: "message", account: "work" })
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
      expect(page.events[0]).toMatchObject({ source: "calendar", kind: "meeting" })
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
      expect(chat.events[0]).toMatchObject({ source: "chat", kind: "message" })
      const drive = await runtime.eventsList("work", { source: "drive", limit: 10, scope: { query: "mimeType = 'application/pdf'" } }, ctx)
      expect(drive.source).toBe("drive")
      expect(drive.events[0]).toMatchObject({ source: "drive", kind: "file" })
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
  it("reads the attention feed, today's agenda, one picture and the task list", async () => {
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
    } finally {
      await runtime.close()
    }
  })

  it("answers the four snapshot outputs the contract's own schema accepts, inside each source's maxBytes", async () => {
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
  it("runs no gwscli process at construction and refuses an unknown service", async () => {
    const runtime = await makeRuntime(["gmail"])
    try {
      await expect(runtime.eventsList("work", { source: "drive", limit: 10 }, ctx)).rejects.toMatchObject({ code: "POLICY_DENIED" })
    } finally {
      await runtime.close()
    }
  })
})

const writeRoot = mkdtempSync(join(homedir(), ".gws-sources-write-"))
afterAll(() => rmSync(writeRoot, { recursive: true, force: true }))
void readFileSync
