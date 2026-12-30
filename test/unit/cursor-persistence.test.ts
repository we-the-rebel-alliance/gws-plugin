import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { randomUUID } from "node:crypto"
import { afterAll, beforeEach, describe, expect, it } from "vitest"
import { register } from "@we-the-rebel-alliance/plugin-contract/register"
import { createHandlers } from "../../src/handlers/index.js"
import { manifest, packageVersion } from "../../src/manifest.js"
import { loadConfig } from "../../src/provider/domain/config.js"
import { Runtime } from "../../src/provider/index.js"
import { installFakeGwscli } from "../support/fake.js"
import { grantLedger, registerHost } from "../support/register-host.js"

/**
 * The four event sources resume a cursor in a fresh runtime after a restart, page overlap and drained polls. The
 * provider is the synthetic fake gwscli driven by response files, so each read is a real process boundary and every
 * cursor is the self-contained value the previous process answered.
 */

const fake = installFakeGwscli()
const scratch = mkdtempSync(join(tmpdir(), "gws-cursor-persist-"))
const logPath = join(fake.directory, "cursor-calls.jsonl")
const responsesPath = join(scratch, "responses.json")
const ALLOW = [{ action: "*", resource: "*", effect: "allow" as const }]
const ACCESS_VALUE = "synthetic-cursor-work-value"
const SERVICES = ["gmail", "calendar", "chat", "drive", "docs", "sheets", "slides", "tasks", "people"]
const JOURNAL = join(scratch, "cursor-journal.sqlite")

interface Call {
  argv: string[]
  tokenTag?: string | null
}

function calls(): Call[] {
  if (!existsSync(logPath)) return []
  const text = readFileSync(logPath, "utf8").trim()
  return text === "" ? [] : text.split("\n").map((line) => JSON.parse(line) as Call)
}

function flagsOf(call: Call): Record<string, string | string[]> {
  const flags: Record<string, string | string[]> = {}
  for (const arg of call.argv.slice(2)) {
    if (!arg.startsWith("--")) continue
    const at = arg.indexOf("=")
    const name = at === -1 ? arg.slice(2) : arg.slice(2, at)
    const value = at === -1 ? "true" : arg.slice(at + 1)
    const held = flags[name]
    if (held === undefined) flags[name] = value
    else flags[name] = Array.isArray(held) ? [...held, value] : [held, value]
  }
  return flags
}

function writeResponses(next: Record<string, unknown>): void {
  writeFileSync(responsesPath, `${JSON.stringify(next, null, 2)}\n`)
}

async function world() {
  const config = loadConfig(
    {
      accounts: {
        work: { mode: "access_token", enabledServices: SERVICES, tokenEnv: "GWS_CURSOR_WORK", domains: ["example.test"] },
      },
      binary: { path: fake.binary },
      audit: { enabled: false },
    },
    {},
  )
  const runtime = await Runtime.create(config, {
    pluginVersion: packageVersion,
    projectDirectory: "/home/example/project",
    env: {
      GWS_CURSOR_WORK: ACCESS_VALUE,
      FAKE_GWSCLI_LOG: logPath,
      FAKE_GWSCLI_RESPONSES: responsesPath,
    },
    approval: async () => "ALLOW_ONCE",
  })
  const handlers = createHandlers({
    runtime,
    manifest,
    version: packageVersion,
    state: { hostVersion: "2.6.7", accountProblems: [] },
    revokeAccount: async () => undefined,
  })
  const host = registerHost({ permissions: ALLOW })
  const ledger = grantLedger()
  const registration = await register(host.context, manifest, handlers, {
    execution: { path: JOURNAL },
    telemetry: { path: join(scratch, `events-${randomUUID()}.jsonl`), version: packageVersion },
    grant: { keys: { keys: {} }, audience: "@we-the-rebel-alliance/gws-plugin", store: ledger.store },
  })
  return {
    async events(input: Record<string, unknown>) {
      return (await host.call("events_list", { input: { account: "work", ...input }, consumer: "consumer:test" })) as {
        source: string
        account: string
        events: { external_id: string; account: string }[]
        cursor: string
        more: boolean
      }
    },
    async close() {
      await registration.dispose()
      await runtime.close()
    },
  }
}

/** Call one events_list page in a brand new runtime and return the answer. */
async function eventsInFreshRuntime(input: Record<string, unknown>) {
  const fresh = await world()
  try {
    return await fresh.events(input)
  } finally {
    await fresh.close()
  }
}

function mailThread(id: string, ageMs: number) {
  return {
    id,
    threadId: id,
    messages: [
      {
        id: `message-${id}`,
        threadId: id,
        internalDate: String(Date.now() - ageMs),
        headers: { from: "Ana <ana@example.test>", to: "Sam <sam@example.test>", subject: `Subject ${id}` },
        snippet: `Snippet ${id}`,
        labelIds: ["INBOX"],
      },
    ],
  }
}

function driveFile(id: string, ageMs: number) {
  return {
    id,
    name: `${id}.pdf`,
    mimeType: "application/pdf",
    modifiedTime: new Date(Date.now() - ageMs).toISOString(),
    owners: [{ emailAddress: "ana@example.test" }],
    webViewLink: `https://drive.google.com/file/d/${id}/view`,
  }
}

function calendarItem(id: string, atMs: number) {
  return {
    id,
    status: "confirmed",
    summary: `Event ${id}`,
    start: { dateTime: new Date(atMs).toISOString() },
    end: { dateTime: new Date(atMs + 3_600_000).toISOString() },
    organizer: { email: "ana@example.test" },
    attendees: [{ email: "ana@example.test", self: true, responseStatus: "accepted" }],
  }
}

function chatMessage(id: string, ageMs: number) {
  return {
    id,
    text: `Message ${id}`,
    createTime: new Date(Date.now() - ageMs).toISOString(),
    sender: { email: "sam@example.test", displayName: "Sam" },
  }
}

beforeEach(() => {
  rmSync(logPath, { force: true })
  rmSync(responsesPath, { force: true })
  rmSync(JOURNAL, { force: true })
})

afterAll(() => {
  fake.cleanup()
  rmSync(scratch, { recursive: true, force: true })
})

describe("four cursor cases across page overlap and restart", () => {
  it("gmail resumes a trimmed page and provider page after restart, then polls through the drain overlap with a new thread", async () => {
    const oldT1 = mailThread("t1", 0)
    writeResponses({
      "gmail.search_threads": { threads: [oldT1, mailThread("t2", 3_600_000)], nextPageToken: "g1" },
      "gmail.search_threads#g1": { threads: [mailThread("t3", 7_200_000)] },
    })
    const scope = { query: "in:inbox", order: "newest" }
    const first = await eventsInFreshRuntime({ source: "gmail", scope, limit: 1 })
    expect(first.account).toBe("work")
    expect(first.events).toHaveLength(1)
    expect(first.more).toBe(true)
    expect(first.events.every((event) => event.account === "work")).toBe(true)

    const second = await eventsInFreshRuntime({ source: "gmail", scope, cursor: first.cursor, limit: 1 })
    expect(second.events).toHaveLength(1)
    expect(second.events[0]?.external_id).not.toBe(first.events[0]?.external_id)
    expect(second.more).toBe(true)

    const third = await eventsInFreshRuntime({ source: "gmail", scope, cursor: second.cursor, limit: 10 })
    expect(third.events.map((event) => event.external_id)).toEqual(["t3"])
    expect(third.more).toBe(false)
    expect(calls().some((call) => flagsOf(call)["pageToken"] === "g1")).toBe(true)

    const ids = new Set([first.events[0]?.external_id, second.events[0]?.external_id, ...third.events.map((event) => event.external_id)])
    expect(ids).toEqual(new Set(["t1", "t2", "t3"]))
    const walked = new Map([...first.events, ...second.events, ...third.events].map((event) => [event.external_id, event]))

    const beforePoll = Date.now()
    writeResponses({ "gmail.search_threads": { threads: [oldT1, mailThread("t4", 0)] } })
    const polled = await eventsInFreshRuntime({ source: "gmail", scope, cursor: third.cursor, limit: 10 })
    expect(polled.events.map((event) => event.external_id)).toEqual(["t1", "t4"])
    expect(polled.events.find((event) => event.external_id === "t1")).toEqual(walked.get("t1"))
    expect(new Set(polled.events.map((event) => event.external_id)).size).toBe(polled.events.length)
    expect(polled.account).toBe("work")
    const pollCall = calls().at(-1)!
    const pollFlags = flagsOf(pollCall)
    expect(pollFlags["query"]).toMatch(/after:\d+/)
    const afterSeconds = Number(/(?:^|\s)after:(\d+)/.exec(String(pollFlags["query"]))?.[1])
    expect(afterSeconds).toBeGreaterThanOrEqual(Math.floor((beforePoll - 120_000) / 1000))
    expect(afterSeconds).toBeLessThanOrEqual(Math.floor(Date.now() / 1000))
    expect(pollCall.tokenTag).toBeTypeOf("string")
    expect(String(pollFlags["query"])).not.toContain(ACCESS_VALUE)
  })

  it("drive resumes a trimmed page and provider page after restart, then polls from the drained overlap with a new file", async () => {
    const since = new Date(Date.now() - 6 * 3_600_000).toISOString()
    const scope = { query: "mimeType = 'application/pdf'" }
    const oldF1 = driveFile("f1", 0)
    writeResponses({
      "drive.search_files": { files: [oldF1, driveFile("f2", 3_600_000)], nextPageToken: "d1" },
      "drive.search_files#d1": { files: [driveFile("f3", 7_200_000)] },
    })
    const first = await eventsInFreshRuntime({ source: "drive", scope, since, limit: 1 })
    expect(first.events).toHaveLength(1)
    expect(first.more).toBe(true)
    const second = await eventsInFreshRuntime({ source: "drive", scope, cursor: first.cursor, limit: 1 })
    expect(second.events).toHaveLength(1)
    expect(second.events[0]?.external_id).not.toBe(first.events[0]?.external_id)
    expect(second.more).toBe(true)
    const third = await eventsInFreshRuntime({ source: "drive", scope, cursor: second.cursor, limit: 10 })
    expect(third.events.map((event) => event.external_id)).toEqual(["f3"])
    expect(third.more).toBe(false)
    expect(calls().some((call) => flagsOf(call)["pageToken"] === "d1")).toBe(true)
    const ids = new Set([first.events[0]?.external_id, second.events[0]?.external_id, ...third.events.map((event) => event.external_id)])
    expect(ids).toEqual(new Set(["f1", "f2", "f3"]))
    const walked = new Map([...first.events, ...second.events, ...third.events].map((event) => [event.external_id, event]))

    writeResponses({ "drive.search_files": { files: [oldF1, driveFile("f4", 0)] } })
    const polled = await eventsInFreshRuntime({ source: "drive", scope, cursor: third.cursor, limit: 10 })
    expect(polled.events.map((event) => event.external_id)).toEqual(["f1", "f4"])
    expect(polled.events.find((event) => event.external_id === "f1")).toEqual(walked.get("f1"))
    expect(new Set(polled.events.map((event) => event.external_id)).size).toBe(polled.events.length)
    const pollFlags = flagsOf(calls().at(-1)!)
    const bound = /modifiedTime >= '([^']+)'/.exec(String(pollFlags["query"]))?.[1]
    expect(bound).toBeDefined()
    const boundMs = Date.parse(bound!)
    expect(boundMs).toBeGreaterThanOrEqual(Date.now() - 3 * 3_600_000)
    expect(boundMs).toBeLessThanOrEqual(Date.now())
    expect(boundMs).toBeLessThanOrEqual(Date.now() - 60_000 + 5_000)
  })

  it("calendar resumes the next historical chunk after restart, then polls the drained window for a new event", async () => {
    const now = Date.now()
    const since = new Date(now - 2 * 24 * 3_600_000).toISOString()
    const scope = { calendars: ["primary"] }
    const oldE1 = calendarItem("e1", now + 3_600_000)
    writeResponses({
      "calendar.list_calendars": { calendars: [{ id: "primary", primary: true, timeZone: "UTC", accessRole: "owner" }] },
      "calendar.list_events": { items: [oldE1] },
    })
    const first = await eventsInFreshRuntime({ source: "calendar", scope, since, limit: 10 })
    expect(first.events.map((event) => event.external_id)).toEqual(["primary:e1"])
    expect(first.more).toBe(true)

    writeResponses({
      "calendar.list_calendars": { calendars: [{ id: "primary", primary: true, timeZone: "UTC", accessRole: "owner" }] },
      "calendar.list_events": { items: [calendarItem("e2", now - 36 * 3_600_000)] },
    })
    const second = await eventsInFreshRuntime({ source: "calendar", scope, cursor: first.cursor, limit: 10 })
    expect(second.events.map((event) => event.external_id)).toEqual(["primary:e2"])
    expect(second.more).toBe(false)
    const secondFlags = flagsOf(calls().filter((call) => call.argv[0] === "calendar" && call.argv[1] === "list_events").at(-1)!)
    expect(Date.parse(String(secondFlags["startTime"]))).toBeLessThanOrEqual(now - 2 * 24 * 3_600_000 + 5_000)
    expect(Date.parse(String(secondFlags["endTime"]))).toBeLessThanOrEqual(now - 24 * 3_600_000 + 5_000)

    writeResponses({
      "calendar.list_calendars": { calendars: [{ id: "primary", primary: true, timeZone: "UTC", accessRole: "owner" }] },
      "calendar.list_events": { items: [oldE1, calendarItem("e3", now + 2 * 3_600_000)] },
    })
    const polled = await eventsInFreshRuntime({ source: "calendar", scope, cursor: second.cursor, limit: 10 })
    expect(polled.events.map((event) => event.external_id)).toEqual(["primary:e1", "primary:e3"])
    expect(polled.events.find((event) => event.external_id === "primary:e1")).toEqual(first.events[0])
    expect(new Set(polled.events.map((event) => event.external_id)).size).toBe(polled.events.length)
    const pollFlags = flagsOf(calls().filter((call) => call.argv[0] === "calendar" && call.argv[1] === "list_events").at(-1)!)
    expect(Date.parse(String(pollFlags["startTime"]))).toBeGreaterThanOrEqual(Date.now() - 25 * 3_600_000)
  })

  it("chat resumes a message page, moves to the next conversation after restart, and polls from the drained overlap", async () => {
    const since = new Date(Date.now() - 24 * 3_600_000).toISOString()
    const oldM1 = chatMessage("spaces/AAAA/messages/m1", 10_000)
    writeResponses({
      "chat.search_conversations": { spaces: [{ name: "spaces/AAAA" }, { name: "spaces/BBBB" }] },
      "chat.list_messages": {
        messages: [oldM1, chatMessage("spaces/AAAA/messages/m2", 20_000)],
        nextPageToken: "m1",
      },
      "chat.list_messages#m1": { messages: [chatMessage("spaces/AAAA/messages/m3", 30_000)] },
    })
    const first = await eventsInFreshRuntime({ source: "chat", since, limit: 1 })
    expect(first.events).toHaveLength(1)
    expect(first.more).toBe(true)
    const second = await eventsInFreshRuntime({ source: "chat", since, cursor: first.cursor, limit: 1 })
    expect(second.events).toHaveLength(1)
    expect(second.events[0]?.external_id).not.toBe(first.events[0]?.external_id)
    expect(second.more).toBe(true)
    const third = await eventsInFreshRuntime({ source: "chat", since, cursor: second.cursor, limit: 10 })
    expect(third.events.map((event) => event.external_id)).toEqual(["spaces/AAAA/messages/m3"])
    expect(third.more).toBe(true)
    expect(calls().some((call) => flagsOf(call)["pageToken"] === "m1")).toBe(true)

    writeResponses({
      "chat.search_conversations": { spaces: [{ name: "spaces/AAAA" }, { name: "spaces/BBBB" }] },
      "chat.list_messages": { messages: [chatMessage("spaces/BBBB/messages/b1", 5_000)] },
    })
    const fourth = await eventsInFreshRuntime({ source: "chat", since, cursor: third.cursor, limit: 10 })
    expect(fourth.events.map((event) => event.external_id)).toEqual(["spaces/BBBB/messages/b1"])
    expect(fourth.more).toBe(false)
    const walkIds = new Set([
      first.events[0]?.external_id,
      second.events[0]?.external_id,
      ...third.events.map((event) => event.external_id),
      ...fourth.events.map((event) => event.external_id),
    ])
    expect(walkIds).toEqual(new Set(["spaces/AAAA/messages/m1", "spaces/AAAA/messages/m2", "spaces/AAAA/messages/m3", "spaces/BBBB/messages/b1"]))
    const walked = new Map(
      [...first.events, ...second.events, ...third.events, ...fourth.events].map((event) => [event.external_id, event]),
    )

    writeResponses({
      "chat.search_conversations": { spaces: [{ name: "spaces/AAAA" }] },
      "chat.list_messages": { messages: [oldM1, chatMessage("spaces/AAAA/messages/new", 0)] },
    })
    const polled = await eventsInFreshRuntime({ source: "chat", since, cursor: fourth.cursor, limit: 10 })
    expect(polled.events.map((event) => event.external_id)).toEqual(["spaces/AAAA/messages/m1", "spaces/AAAA/messages/new"])
    expect(polled.events.find((event) => event.external_id === "spaces/AAAA/messages/m1")).toEqual(walked.get("spaces/AAAA/messages/m1"))
    expect(new Set(polled.events.map((event) => event.external_id)).size).toBe(polled.events.length)
    const pollFlags = flagsOf(calls().filter((call) => call.argv[0] === "chat" && call.argv[1] === "list_messages").at(-1)!)
    expect(pollFlags["conversationId"]).toBe("spaces/AAAA")
    const startTime = Date.parse(String(pollFlags["startTime"]))
    expect(startTime).toBeLessThanOrEqual(Date.now())
    expect(startTime).toBeGreaterThanOrEqual(Date.now() - 5 * 60_000)
  })
})
