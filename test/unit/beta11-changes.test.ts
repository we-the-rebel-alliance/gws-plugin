import { describe, expect, it } from "vitest"
import { eventsListHandler } from "../../src/handlers/events-list.js"
import { loadConfig } from "../../src/provider/domain/config.js"
import { acceptedScopes, grants, IDENTITY_SCOPES, requestedScopes, serviceScopes } from "../../src/provider/domain/scopes.js"
import { catalogue } from "../../src/provider/catalogue.js"
import { GwsError } from "../../src/provider/errors.js"
import { Runtime } from "../../src/provider/index.js"
import { calendarEvents, clearCalendarListCache } from "../../src/provider/sources/calendar-events.js"
import { assertSourceEnabled } from "../../src/provider/sources/event-sources.js"
import type { SourceRuntime } from "../../src/provider/sources/read.js"

const NOW = Date.parse("2026-12-28T10:00:00.000Z")
const SINCE = NOW - 24 * 60 * 60 * 1000
const TTL_MS = 5 * 60 * 1000
const ctx = { sessionId: "sess-beta11", agentId: "agent-beta11" }

function makeHandlerCall(account: string) {
  return {
    account,
    sessionID: "sess-beta11",
    agent: "agent-beta11",
    signal: new AbortController().signal,
    progress: async () => undefined,
    traceparent: "00-00000000000000000000000000000001-0000000000000001-01",
  }
}

function makeStubRuntime(
  answers: (operation: string, input: Record<string, unknown>, account: string) => Record<string, unknown>,
  ownerFor: (account: string) => string = () => "alice@example.test",
): {
  runtime: SourceRuntime
  calls: { account: string; operation: string; input: Record<string, unknown> }[]
} {
  const calls: { account: string; operation: string; input: Record<string, unknown> }[] = []
  const runtime: SourceRuntime = {
    async read(account, input) {
      const record = input.input ?? {}
      calls.push({ account, operation: input.operation, input: record })
      return {
        ok: true,
        account,
        operation: input.operation,
        service: input.operation.split(".")[0] ?? "",
        data: answers(input.operation, record, account),
        trust: "untrusted" as const,
      }
    },
    async ownerOf(account) {
      const email = ownerFor(account)
      return { id: `mailto:${email}`, label: email }
    },
  }
  return { runtime, calls }
}

function makeRealRuntime(enabledServices: string[]) {
  const config = loadConfig(
    {
      accounts: {
        work: {
          mode: "access_token",
          enabledServices,
          tokenEnv: "GWS_BETA11_VALUE",
        },
      },
      audit: { enabled: false },
    },
    {},
  )
  return Runtime.create(config, {
    pluginVersion: "0.0.0-beta.11",
    projectDirectory: "/home/example/project",
    env: { GWS_BETA11_VALUE: "synthetic-value" },
  })
}

describe("SOURCE_DISABLED for disabled event sources", () => {
  it.each(["gmail", "calendar", "chat", "drive"] as const)(
    "refuses disabled %s in both Runtime.eventsList and eventsListHandler without touching ownerOf or read",
    async (disabled) => {
      const runtime = await makeRealRuntime(["tasks"])
      let ownerCalls = 0
      let readCalls = 0
      const origOwnerOf = runtime.ownerOf.bind(runtime)
      const origRead = runtime.read.bind(runtime)
      runtime.ownerOf = async (account, callCtx) => {
        ownerCalls += 1
        return origOwnerOf(account, callCtx)
      }
      runtime.read = async (account, input, callCtx) => {
        readCalls += 1
        return origRead(account, input, callCtx)
      }
      try {
        await expect(runtime.eventsList("work", { source: disabled, limit: 10 }, ctx)).rejects.toMatchObject({
          code: "SOURCE_DISABLED",
        })
        const handler = eventsListHandler(runtime)
        await expect(handler.run({ source: disabled, limit: 10 }, makeHandlerCall("work") as never)).rejects.toMatchObject({
          refusal: {
            code: "SOURCE_DISABLED",
            next: expect.any(String),
          },
        })
        expect(ownerCalls).toBe(0)
        expect(readCalls).toBe(0)
      } finally {
        await runtime.close()
      }
    },
  )

  it("ignores inherited prototype keys when checking account profiles", () => {
    const config = loadConfig({ accounts: { work: { mode: "access_token", enabledServices: ["gmail"], tokenEnv: "T" } } }, {})
    expect(() => assertSourceEnabled({ config }, "toString", "drive")).not.toThrow()
    expect(() => assertSourceEnabled({ config }, "work", "drive")).toThrowError(GwsError)
  })
})

describe("calendar.list_calendars caching", () => {
  it("reuses cached calendars within TTL and refreshes on expiry or backward clock skew", async () => {
    const { runtime, calls } = makeStubRuntime((operation) => {
      if (operation === "calendar.list_calendars") {
        return { items: [{ id: "alice@example.test", primary: true, accessRole: "owner", timeZone: "UTC" }] }
      }
      return { items: [] }
    })
    const listCalls = () => calls.filter((call) => call.operation === "calendar.list_calendars").length

    await calendarEvents(runtime, "work", { source: "calendar", since: SINCE, limit: 10 }, ctx, NOW)
    expect(listCalls()).toBe(1)

    await calendarEvents(runtime, "work", { source: "calendar", since: SINCE, limit: 10 }, ctx, NOW + TTL_MS - 1)
    expect(listCalls()).toBe(1)

    // Exact TTL boundary expires the entry.
    await calendarEvents(runtime, "work", { source: "calendar", since: SINCE, limit: 10 }, ctx, NOW + TTL_MS)
    expect(listCalls()).toBe(2)

    // Backward clock skew expires the entry immediately.
    await calendarEvents(runtime, "work", { source: "calendar", since: SINCE, limit: 10 }, ctx, NOW + TTL_MS - 10)
    expect(listCalls()).toBe(3)
  })

  it("isolates cache across runtimes, ownerHashes, and accounts", async () => {
    let ownerEmail = "alice@example.test"
    const stubA = makeStubRuntime(
      (op) => (op === "calendar.list_calendars" ? { items: [{ id: "primary", primary: true, accessRole: "owner", timeZone: "UTC" }] } : { items: [] }),
      () => ownerEmail,
    )
    const stubB = makeStubRuntime(
      (op) => (op === "calendar.list_calendars" ? { items: [{ id: "primary", primary: true, accessRole: "owner", timeZone: "UTC" }] } : { items: [] }),
      () => ownerEmail,
    )

    await calendarEvents(stubA.runtime, "work", { source: "calendar", since: SINCE, limit: 10 }, ctx, NOW)
    await calendarEvents(stubB.runtime, "work", { source: "calendar", since: SINCE, limit: 10 }, ctx, NOW)
    expect(stubA.calls.filter((c) => c.operation === "calendar.list_calendars")).toHaveLength(1)
    expect(stubB.calls.filter((c) => c.operation === "calendar.list_calendars")).toHaveLength(1)

    // Different ownerHash misses the cache on the same runtime.
    ownerEmail = "bob@example.test"
    await calendarEvents(stubA.runtime, "work", { source: "calendar", since: SINCE, limit: 10 }, ctx, NOW)
    expect(stubA.calls.filter((c) => c.operation === "calendar.list_calendars")).toHaveLength(2)

    // Different account misses the cache on the same runtime.
    await calendarEvents(stubA.runtime, "personal", { source: "calendar", since: SINCE, limit: 10 }, ctx, NOW)
    expect(stubA.calls.filter((c) => c.operation === "calendar.list_calendars")).toHaveLength(3)

    // Clearing one account does not evict siblings.
    clearCalendarListCache(stubA.runtime, "work")
    await calendarEvents(stubA.runtime, "personal", { source: "calendar", since: SINCE, limit: 10 }, ctx, NOW)
    expect(stubA.calls.filter((c) => c.operation === "calendar.list_calendars")).toHaveLength(3)
    await calendarEvents(stubA.runtime, "work", { source: "calendar", since: SINCE, limit: 10 }, ctx, NOW)
    expect(stubA.calls.filter((c) => c.operation === "calendar.list_calendars")).toHaveLength(4)

    // Clearing without an account removes all entries for the runtime.
    clearCalendarListCache(stubA.runtime)
    await calendarEvents(stubA.runtime, "personal", { source: "calendar", since: SINCE, limit: 10 }, ctx, NOW)
    expect(stubA.calls.filter((c) => c.operation === "calendar.list_calendars")).toHaveLength(5)
  })

  it("never lets explicit: true satisfy !explicit, while allowing explicit: true to reuse a fresh full list", async () => {
    const stub1 = makeStubRuntime((op) => {
      if (op === "calendar.list_calendars") {
        return { items: [{ id: "alice@example.test", primary: true, accessRole: "owner", timeZone: "UTC" }] }
      }
      return { items: [] }
    })
    await calendarEvents(stub1.runtime, "work", { source: "calendar", since: SINCE, limit: 10, scope: { calendars: ["primary"] } }, ctx, NOW)
    expect(stub1.calls.filter((c) => c.operation === "calendar.list_calendars")).toHaveLength(1)
    expect(stub1.calls.find((c) => c.operation === "calendar.list_calendars")?.input["pageSize"]).toBe(50)

    // Omitted scope must NOT reuse the truncated explicit: true page.
    await calendarEvents(stub1.runtime, "work", { source: "calendar", since: SINCE, limit: 10 }, ctx, NOW)
    const listCalls = stub1.calls.filter((c) => c.operation === "calendar.list_calendars")
    expect(listCalls).toHaveLength(2)
    expect(listCalls[1]?.input["pageSize"]).toBe(100)

    // Fresh full (!explicit) list can satisfy a subsequent explicit: true request.
    const stub2 = makeStubRuntime((op) => {
      if (op === "calendar.list_calendars") {
        return { items: [{ id: "alice@example.test", primary: true, accessRole: "owner", timeZone: "UTC" }] }
      }
      return { items: [] }
    })
    await calendarEvents(stub2.runtime, "work", { source: "calendar", since: SINCE, limit: 10 }, ctx, NOW)
    await calendarEvents(stub2.runtime, "work", { source: "calendar", since: SINCE, limit: 10, scope: { calendars: ["primary"] } }, ctx, NOW)
    expect(stub2.calls.filter((c) => c.operation === "calendar.list_calendars")).toHaveLength(1)
  })

  it("never caches failed list_calendars calls and keeps stored items immutable", async () => {
    let fail = true
    const entry = { id: "alice@example.test", primary: true, accessRole: "owner", timeZone: "Europe/London" }
    const stub = makeStubRuntime((op) => {
      if (op === "calendar.list_calendars") {
        if (fail) throw new GwsError("RATE_LIMITED", "slow down")
        return { items: [entry] }
      }
      return { items: [] }
    })

    await expect(calendarEvents(stub.runtime, "work", { source: "calendar", since: SINCE, limit: 10 }, ctx, NOW)).rejects.toMatchObject({
      code: "RATE_LIMITED",
    })
    fail = false
    await calendarEvents(stub.runtime, "work", { source: "calendar", since: SINCE, limit: 10 }, ctx, NOW)
    expect(stub.calls.filter((c) => c.operation === "calendar.list_calendars")).toHaveLength(2)

    // Mutating the original object after caching must not affect the cached entry.
    entry.id = "mutated@example.test"
    await calendarEvents(stub.runtime, "work", { source: "calendar", since: SINCE, limit: 10 }, ctx, NOW)
    const queried = stub.calls.filter((c) => c.operation === "calendar.list_events").map((c) => c.input["calendarId"])
    expect(queried).toEqual(["alice@example.test", "alice@example.test"])
  })

  it("bounds cache size to 64 entries, pruning expired entries first and then oldest inserted", async () => {
    const stub = makeStubRuntime((op) => {
      if (op === "calendar.list_calendars") {
        return { items: [{ id: "primary", primary: true, accessRole: "owner", timeZone: "UTC" }] }
      }
      return { items: [] }
    })

    // Populate 64 accounts: acct-0 is oldest.
    for (let i = 0; i < 64; i += 1) {
      await calendarEvents(stub.runtime, `acct-${i}`, { source: "calendar", since: SINCE, limit: 10 }, ctx, NOW)
    }
    expect(stub.calls.filter((c) => c.operation === "calendar.list_calendars")).toHaveLength(64)

    // Adding acct-64 evicts acct-0 (oldest).
    await calendarEvents(stub.runtime, "acct-64", { source: "calendar", since: SINCE, limit: 10 }, ctx, NOW)
    expect(stub.calls.filter((c) => c.operation === "calendar.list_calendars")).toHaveLength(65)

    // acct-1 should still be cached, acct-0 should refetch.
    await calendarEvents(stub.runtime, "acct-1", { source: "calendar", since: SINCE, limit: 10 }, ctx, NOW)
    expect(stub.calls.filter((c) => c.operation === "calendar.list_calendars")).toHaveLength(65)

    await calendarEvents(stub.runtime, "acct-0", { source: "calendar", since: SINCE, limit: 10 }, ctx, NOW)
    expect(stub.calls.filter((c) => c.operation === "calendar.list_calendars")).toHaveLength(66)

    // Expired entries are pruned before fresh ones when the map is full.
    const expiryStub = makeStubRuntime((op) => {
      if (op === "calendar.list_calendars") {
        return { items: [{ id: "primary", primary: true, accessRole: "owner", timeZone: "UTC" }] }
      }
      return { items: [] }
    })
    await calendarEvents(expiryStub.runtime, "exp-old", { source: "calendar", since: SINCE, limit: 10 }, ctx, NOW - TTL_MS)
    for (let i = 0; i < 63; i += 1) {
      await calendarEvents(expiryStub.runtime, `fresh-${i}`, { source: "calendar", since: SINCE, limit: 10 }, ctx, NOW)
    }
    await calendarEvents(expiryStub.runtime, "fresh-63", { source: "calendar", since: SINCE, limit: 10 }, ctx, NOW)
    expect(expiryStub.calls.filter((c) => c.operation === "calendar.list_calendars")).toHaveLength(65)
    // fresh-0 must remain cached because exp-old was pruned first.
    await calendarEvents(expiryStub.runtime, "fresh-0", { source: "calendar", since: SINCE, limit: 10 }, ctx, NOW)
    expect(expiryStub.calls.filter((c) => c.operation === "calendar.list_calendars")).toHaveLength(65)
  })

  it("clears cache via Runtime.purgeAccount and Runtime.syncAccounts", async () => {
    const runtime = await makeRealRuntime(["calendar"])
    let listCalls = 0
    runtime.ownerOf = async () => ({ id: "mailto:alice@example.test", label: "alice@example.test" })
    runtime.read = async (_account, input) => {
      if (input.operation === "calendar.list_calendars") {
        listCalls += 1
        return {
          ok: true,
          account: "work",
          operation: input.operation,
          service: "calendar",
          data: { items: [{ id: "primary", primary: true, accessRole: "owner", timeZone: "UTC" }] },
          trust: "untrusted",
        }
      }
      return {
        ok: true,
        account: "work",
        operation: input.operation,
        service: "calendar",
        data: { items: [] },
        trust: "untrusted",
      }
    }
    try {
      await calendarEvents(runtime, "work", { source: "calendar", since: SINCE, limit: 10 }, ctx, NOW)
      expect(listCalls).toBe(1)

      await runtime.purgeAccount("work")
      await calendarEvents(runtime, "work", { source: "calendar", since: SINCE, limit: 10 }, ctx, NOW)
      expect(listCalls).toBe(2)

      runtime.syncAccounts(runtime.config.accounts, new Map())
      await calendarEvents(runtime, "work", { source: "calendar", since: SINCE, limit: 10 }, ctx, NOW)
      expect(listCalls).toBe(3)
    } finally {
      await runtime.close()
    }
  })
})

describe("minimal canonical read scopes", () => {
  it("trims redundant sub-scopes for gmail, calendar and drive read requests", () => {
    expect(serviceScopes("gmail").read).toEqual(["https://www.googleapis.com/auth/gmail.readonly"])
    expect(serviceScopes("calendar").read).toEqual(["https://www.googleapis.com/auth/calendar.readonly"])
    expect(serviceScopes("drive").read).toEqual(["https://www.googleapis.com/auth/drive.readonly"])

    const requested = requestedScopes(["gmail", "calendar"], "read")
    expect(requested).toEqual([
      "https://www.googleapis.com/auth/gmail.readonly",
      "https://www.googleapis.com/auth/calendar.readonly",
      ...IDENTITY_SCOPES,
    ])
    const joined = requested.join(" ")
    expect(joined.length).toBe(199)
    expect(Buffer.byteLength(joined)).toBeLessThan(256)

    // Write scopes stay intact.
    expect(serviceScopes("gmail").write).toContain("https://www.googleapis.com/auth/gmail.send")

    // Native Docs, Sheets and Slides read scopes remain untouched.
    expect(serviceScopes("docs").read).toContain("https://www.googleapis.com/auth/documents.readonly")
    expect(serviceScopes("sheets").read).toContain("https://www.googleapis.com/auth/spreadsheets.readonly")
    expect(serviceScopes("slides").read).toContain("https://www.googleapis.com/auth/presentations.readonly")

    // Canonical read scope satisfies every read command in manifest/generated.json for gmail, calendar and drive.
    const cat = catalogue()
    for (const svc of ["gmail", "calendar", "drive"]) {
      const readScopes = serviceScopes(svc).read
      const readCmds = cat.commands.filter((cmd) => cmd.service === svc && cmd.category === "read")
      expect(readCmds.length).toBeGreaterThan(0)
      for (const cmd of readCmds) {
        expect(grants(acceptedScopes(cmd.id), readScopes), cmd.id).toBe(true)
      }
    }
  })
})
