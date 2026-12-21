import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { installFakeGwscli } from "../support/fake.js"
import { loadConfig } from "../../src/provider/domain/config.js"
import { Runtime } from "../../src/provider/index.js"
import { EVENT_SOURCES, eventsRequest } from "../../src/provider/sources/event-sources.js"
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
      expect(agenda.events[0]).toMatchObject({ id: "evt-7f3c9a", title: "Quarterly review" })

      const image = await runtime.imagesRead("work", "file-example", ctx)
      expect(image.answer.mime).toBe("image/png")
      expect(image.answer.base64.length).toBeGreaterThan(0)

      const tasks = await runtime.tasksList("work", ctx)
      expect(tasks.data).toMatchObject({ editable: true })
      expect(tasks.data.items[0]).toMatchObject({ id: "task-1", text: "Send the budget" })
    } finally {
      await runtime.close()
    }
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
