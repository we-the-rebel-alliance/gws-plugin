import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { DEFAULT_CONNECTOR_TOKEN_SYMBOL } from "@we-the-rebel-alliance/plugin-contract/credentials"
import { describe, expect, it, vi } from "vitest"
import { createAccountTelemetry } from "@we-the-rebel-alliance/plugin-contract/accounts"
import { accountsListHandler } from "../../src/handlers/accounts-list.js"
import { statusHandler } from "../../src/handlers/status.js"
import { manifest, packageVersion } from "../../src/manifest.js"
import { extractInputInvalidStep, extractNextStep, type CallContext } from "../../src/provider/accounts.js"
import { createBrokerCredentialCache } from "../../src/provider/auth/broker.js"
import { statusShortfalls } from "../../src/provider/auth/shortfall.js"
import { loadConfig } from "../../src/provider/domain/config.js"
import { acceptedScopes, grants } from "../../src/provider/domain/scopes.js"
import type { AccountProfile } from "../../src/provider/domain/types.js"
import { Runtime } from "../../src/provider/index.js"
import { calendarEvents } from "../../src/provider/sources/calendar-events.js"

const NOW = Date.parse("2026-12-27T12:00:00.000Z")
const ctx: CallContext = { sessionId: "s-broker", agentId: "test-agent" }
const account: AccountProfile = { mode: "broker", enabledServices: ["gmail", "calendar"], access: "write", scopes: [] }

function makeFakeBinary(dir: string, body?: string): string {
  const script = join(dir, "gwscli")
  writeFileSync(
    script,
    body ??
      `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === "version") { console.log("gwscli version 1.0.24.1047115588"); process.exit(0); }
console.log("{}");
`,
    { mode: 0o700 },
  )
  chmodSync(script, 0o700)
  return script
}

async function makeRuntime(options: {
  binaryPath: string
  account: Record<string, unknown>
  env?: Record<string, string>
  fetchImpl?: typeof globalThis.fetch
}): Promise<Runtime> {
  const config = loadConfig(
    {
      access: "all",
      accounts: { work: options.account },
      binary: { path: options.binaryPath },
      audit: { enabled: false },
    },
    {},
  )
  return Runtime.create(config, {
    pluginVersion: packageVersion,
    projectDirectory: "/home/example/project",
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
  })
}

describe("acceptedScopes union and narrow-scope filtering", () => {
  it("accepts calendar.events for Calendar write operations and gmail.modify for Gmail reads", () => {
    const calendarEventScope = "https://www.googleapis.com/auth/calendar.events"
    for (const op of ["calendar.respond_to_event", "calendar.create_event", "calendar.update_event", "calendar.delete_event"]) {
      expect(acceptedScopes(op), op).toContain(calendarEventScope)
    }

    const tier1 = [
      "openid",
      "https://www.googleapis.com/auth/userinfo.email",
      "https://www.googleapis.com/auth/userinfo.profile",
      "https://www.googleapis.com/auth/gmail.modify",
      "https://www.googleapis.com/auth/calendar.readonly",
      calendarEventScope,
    ]
    expect(grants(acceptedScopes("gmail.search_threads"), tier1)).toBe(true)
    expect(grants(acceptedScopes("calendar.list_events"), tier1)).toBe(true)
    expect(grants(acceptedScopes("calendar.respond_to_event"), tier1)).toBe(true)
    const shortfalls = statusShortfalls(account, tier1)
    expect(shortfalls.filter((s) => s.what.toLowerCase().includes("calendar"))).toEqual([])
  })

  it("keeps scopes declared only in command.scopes and excludes narrow allScopes entries", () => {
    const memberships = "https://www.googleapis.com/auth/chat.memberships.readonly"
    expect(acceptedScopes("chat.send_message")).toContain(memberships)
    expect(acceptedScopes("drive.search_files")).not.toContain("https://www.googleapis.com/auth/drive.file")
    expect(acceptedScopes("drive.search_files")).not.toContain("https://www.googleapis.com/auth/drive.appdata")
    expect(acceptedScopes("drive.search_files")).not.toContain("https://www.googleapis.com/auth/drive.photos.readonly")
    expect(acceptedScopes("drive.search_files")).not.toContain("https://www.googleapis.com/auth/drive.meet.readonly")
    expect(acceptedScopes("docs.read_doc")).not.toContain("https://www.googleapis.com/auth/drive.file")
    expect(acceptedScopes("gmail.list_labels")).not.toContain("https://www.googleapis.com/auth/gmail.metadata")
    expect(acceptedScopes("gmail.send_message")).not.toContain("https://www.googleapis.com/auth/gmail.modify")
    expect(acceptedScopes("gmail.send_message")).not.toContain("https://www.googleapis.com/auth/gmail.send.self")
    expect(acceptedScopes("gmail.reply")).not.toContain("https://www.googleapis.com/auth/gmail.modify")
    expect(acceptedScopes("chat.search_messages")).not.toContain(memberships)
    expect(acceptedScopes("calendar.suggest_time")).not.toContain("https://www.googleapis.com/auth/calendar.freebusy")
  })
})

describe("Calendar needsaction label", () => {
  it("emits needsaction for unanswered invitations instead of dropping responseStatus", async () => {
    const runtime = {
      config: { execution: { maxItems: 50 } },
      read: async (operation: string) => {
        if (operation === "calendar.list_calendars") return { data: { calendars: [{ id: "primary", timeZone: "UTC" }] } }
        return {
          data: {
            items: [
              {
                id: "invite-1",
                summary: "Design review",
                status: "confirmed",
                start: { dateTime: new Date(NOW + 3_600_000).toISOString() },
                end: { dateTime: new Date(NOW + 7_200_000).toISOString() },
                attendees: [
                  { email: "ana.silva@example.test", self: true, responseStatus: "needsAction" },
                  { email: "rui.mendes@example.test", responseStatus: "accepted" },
                ],
              },
            ],
          },
        }
      },
    } as unknown as Runtime

    const result = await calendarEvents(runtime, "work", { source: "calendar", since: NOW - 3_600_000, limit: 10, scope: { calendars: ["primary"] } }, ctx, NOW)
    expect(result.events).toHaveLength(1)
    expect(result.events[0]?.labels).toContain("needsaction")
    expect(result.events[0]?.labels).toContain("confirmed")
  })
})

describe("broker status reflects real grant state", () => {
  it("distinguishes needsAuth, PERMISSION_DENIED, INPUT_INVALID, empty grantedScopes, omitted grantedScopes, and authorised state", async () => {
    const dir = mkdtempSync(join(homedir(), ".gws-broker-status-"))
    const script = makeFakeBinary(dir)
    const store = globalThis as unknown as Record<symbol, unknown>
    const sym = Symbol.for(DEFAULT_CONNECTOR_TOKEN_SYMBOL)
    const previous = store[sym]
    let statusCalls = 0
    store[sym] = async () => ({
      ok: false,
      code: "NEEDS_SIGN_IN",
      what: "Google account is not connected. Next step: ignored inner text",
      next: "Open Settings and\u0085connect\u007f Google Workspace.\nNow.",
    })

    try {
      const runtime = await makeRuntime({
        binaryPath: script,
        account: { mode: "broker", enabledServices: ["gmail", "calendar"], access: "write" },
      })
      try {
        const needs = await runtime.status()
        expect(needs.accounts[0]?.connected).toBe(false)
        expect(needs.accounts[0]?.needsAuth).toBe(true)
        expect(needs.accounts[0]?.brokerError).toBeUndefined()
        expect(needs.accounts[0]?.nextStep).toBe("Open Settings and connect Google Workspace. Now.")
        expect(
          extractNextStep("err. Next step: \u001b[31mOpen Settings\u001b[0m \u001b]8;;https://example.test\u0007and\u0085connect\u007f Google."),
        ).toBe("Open Settings and connect Google.")
        expect(
          extractNextStep("err. Next step: \u009b31mOpen\u009b0m \u009d8;;https://evil.test\u009cSettings\u001b]8;;https://evil2.test\u009c Now."),
        ).toBe("Open Settings Now.")
        expect(
          extractNextStep("err. Next step: \u001bP1$rpayload\u001b\\Open \u009fsecret\u009c\u202eSettings\u200b Now."),
        ).toBe("Open Settings Now.")
        expect(
          extractNextStep("err. Next step: \u001b(B\u061cOpen\u2060\u00ad \u001b]8;;https://evil.test\u001b\\Settings\u001b_apc\u009c \u0090dcs\u0007still\u009cNow."),
        ).toBe("Open Settings Now.")
        expect(
          extractNextStep("err. Next step: \u001bXsos\u009c\u001b^pm\u009c\u009epm2\u009cOpen\u{e0041} \u0098s\u009cSettings\u001bcNow."),
        ).toBe("Open Settings Now.")
        const surrogateCapped = extractNextStep(`err. Next step: ${"a".repeat(239)}😀tail`)
        expect(surrogateCapped).toBe(`${"a".repeat(239)}😀`)
        expect(Array.from(surrogateCapped ?? "").length).toBe(240)
        expect(extractNextStep(`err. Next step: ${"a".repeat(238)}😀tail`)).toBe(`${"a".repeat(238)}😀t`)

        // Verify 240-code-point cap on long nextStep text (host bridge safeDetail truncates at 200 with ellipsis).
        store[sym] = async () => ({
          ok: false,
          code: "NEEDS_SIGN_IN",
          what: "Not connected",
          next: "x".repeat(300),
        })
        const capped = await runtime.status()
        expect(capped.accounts[0]?.nextStep).toBe(`${"x".repeat(199)}…`)
        expect(extractNextStep(`err. Next step: ${"x".repeat(300)}`)).toBe("x".repeat(240))
        expect(extractInputInvalidStep("INPUT_INVALID: Next step: Fix scopes.")).toBe("Fix scopes.")
        expect(extractInputInvalidStep("INPUT_INVALID:   ...  Next step: Fix scopes.")).toBe("Fix scopes.")
        expect(extractInputInvalidStep("INPUT_INVALID:Next step: Fix scopes.")).toBe("Fix scopes.")
        const redactedInput = extractInputInvalidStep(
          `INPUT_INVALID: \u001b[31mHTTP 400\u001b[0m\u0007 Bearer ${["ghp", "123456789012345678901234567890123456"].join("_")}. Next step: Fix scopes.`,
        )
        expect(redactedInput).toContain("HTTP 400")
        expect(redactedInput).toContain("Fix scopes.")
        expect(redactedInput).not.toContain("123456789012345678901234567890123456")
        expect(redactedInput).not.toContain("..")
        expect(redactedInput).not.toContain("\u001b")
        expect(redactedInput).not.toContain("\u0007")
        expect(redactedInput).not.toContain("No reason was given")

        store[sym] = async () => {
          statusCalls += 1
          return {
            accessToken: ["syn", "access"].join("-"),
            grantedScopes: [
              "openid",
              "https://www.googleapis.com/auth/userinfo.email",
              "https://www.googleapis.com/auth/gmail.modify",
              "https://www.googleapis.com/auth/calendar.readonly",
              "https://www.googleapis.com/auth/calendar.events",
            ],
            email: "ana.silva@example.test",
            domain: "example.test",
            expiresIn: 3600,
          }
        }
        const ok = await runtime.status()
        expect(ok.accounts[0]?.connected).toBe(true)
        expect(ok.accounts[0]?.email).toBe("ana.silva@example.test")
        expect(ok.accounts[0]?.domain).toBe("example.test")
        expect(ok.accounts[0]?.grantedScopes).toEqual([
          "openid",
          "https://www.googleapis.com/auth/userinfo.email",
          "https://www.googleapis.com/auth/gmail.modify",
          "https://www.googleapis.com/auth/calendar.readonly",
          "https://www.googleapis.com/auth/calendar.events",
        ])
        expect(ok.accounts[0]?.shortfalls).toBeUndefined()
        // Reuses cached credential on consecutive status() call until expiresAtMs - 30s.
        const okAgain = await runtime.status()
        expect(okAgain.accounts[0]?.connected).toBe(true)
        expect(statusCalls).toBe(1)
      } finally {
        await runtime.close()
      }

      for (const [nextMode, expectedHint] of [
        ["denied", "Ask your workspace administrator"],
        ["invalid", "Check the configured scopes."],
        ["unreachable", "could not be reached"],
      ] as const) {
        store[sym] = async () => {
          if (nextMode === "denied") {
            return { ok: false, code: "PERMISSION_DENIED", what: "Workspace policy blocked access", next: "Ask your workspace administrator." }
          }
          if (nextMode === "invalid") {
            return { ok: false, code: "INPUT_INVALID", what: "HTTP 400: scope exceeds 256 bytes", next: "Check the configured scopes." }
          }
          return { ok: false, code: "UNAVAILABLE", what: "broker unreachable", next: "Retry later." }
        }
        const rt = await makeRuntime({
          binaryPath: script,
          account: { mode: "broker", enabledServices: ["gmail", "calendar"], access: "write" },
        })
        try {
          const result = await rt.status()
          expect(result.accounts[0]?.connected, nextMode).toBe(false)
          expect(result.accounts[0]?.needsAuth, nextMode).toBeUndefined()
          expect(result.accounts[0]?.brokerError, nextMode).toBe(true)
          expect(result.accounts[0]?.nextStep ?? "", nextMode).toContain(expectedHint)
          if (nextMode === "invalid") {
            expect(result.accounts[0]?.nextStep ?? "", nextMode).toContain("HTTP 400: scope exceeds 256 bytes")
          }
        } finally {
          await rt.close()
        }
      }

      store[sym] = async () => ({
        accessToken: ["syn", "access"].join("-"),
        grantedScopes: [],
        email: "ana.silva@example.test",
        expiresIn: 3600,
      })
      const emptyRt = await makeRuntime({
        binaryPath: script,
        account: { mode: "broker", enabledServices: ["gmail", "calendar"], access: "write" },
      })
      try {
        const empty = await emptyRt.status()
        expect(empty.accounts[0]?.connected).toBe(true)
        expect(empty.accounts[0]?.grantedScopes).toEqual([])
        // Broker status requests only IDENTITY_SCOPES, so no shortfalls are invented against the full service set.
        expect(empty.accounts[0]?.shortfalls).toBeUndefined()
      } finally {
        await emptyRt.close()
      }

      store[sym] = async () => ({
        accessToken: ["syn", "access"].join("-"),
        email: "ana.silva@example.test",
        expiresIn: 3600,
      })
      const omittedRt = await makeRuntime({
        binaryPath: script,
        account: { mode: "broker", enabledServices: ["gmail", "calendar"], access: "write" },
      })
      try {
        const omitted = await omittedRt.status()
        expect(omitted.accounts[0]?.connected).toBe(true)
        expect(omitted.accounts[0]?.grantedScopes).toBeUndefined()
        expect(omitted.accounts[0]?.shortfalls).toBeUndefined()
      } finally {
        await omittedRt.close()
      }
    } finally {
      if (previous === undefined) delete store[sym]
      else store[sym] = previous
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("cancels an in-flight broker probe immediately on runtime.close()", async () => {
    const dir = mkdtempSync(join(homedir(), ".gws-broker-cancel-"))
    const script = makeFakeBinary(dir)
    const store = globalThis as unknown as Record<symbol, unknown>
    const sym = Symbol.for(DEFAULT_CONNECTOR_TOKEN_SYMBOL)
    const previous = store[sym]
    let started: (() => void) | undefined
    const ready = new Promise<void>((resolve) => {
      started = resolve
    })
    store[sym] = () => {
      started?.()
      return new Promise(() => {
        // Intentionally never settles to verify runtime.close() cancels promptly.
      })
    }

    try {
      const runtime = await makeRuntime({
        binaryPath: script,
        account: { mode: "broker", enabledServices: ["gmail"] },
      })
      const pending = runtime.status()
      await ready
      const start = Date.now()
      await runtime.close()
      await expect(pending).rejects.toThrow()
      expect(Date.now() - start).toBeLessThan(1_500)
    } finally {
      if (previous === undefined) delete store[sym]
      else store[sym] = previous
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("forwards runtime env and fetchImpl to the broker credential cache and prevents stale cache writes after invalidate()", async () => {
    const dir = mkdtempSync(join(homedir(), ".gws-broker-env-"))
    const script = makeFakeBinary(dir)
    const seenUrls: string[] = []
    const runtime = await makeRuntime({
      binaryPath: script,
      account: { mode: "broker", enabledServices: ["gmail"] },
      env: { OPENCODE_CONNECTOR_TOKEN_URL: "https://broker-env.example.test/token" },
      fetchImpl: (async (url: string | URL | Request) => {
        seenUrls.push(String(url))
        const accessToken = ["tok", "env"].join("-")
        return new Response(JSON.stringify({ accessToken, grantedScopes: ["https://www.googleapis.com/auth/gmail.readonly"], expiresIn: 3600 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      }) as typeof globalThis.fetch,
    })
    try {
      const status = await runtime.status()
      expect(status.accounts[0]?.connected).toBe(true)
      expect(seenUrls.some((url) => url.startsWith("https://broker-env.example.test/"))).toBe(true)
    } finally {
      await runtime.close()
      rmSync(dir, { recursive: true, force: true })
    }

    let calls = 0
    const forceFlags: { sessionID: string; forceRefresh: boolean }[] = []
    let releaseFirst: ((value: Response) => void) | undefined
    const cache = createBrokerCredentialCache({
      env: { OPENCODE_CONNECTOR_TOKEN_URL: "https://broker-race.example.test/token" },
      fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
        calls += 1
        const body = JSON.parse(String(init?.body ?? "{}")) as { sessionID?: string; forceRefresh?: boolean }
        forceFlags.push({ sessionID: String(body.sessionID ?? ""), forceRefresh: body.forceRefresh === true })
        if (calls === 1) {
          return new Promise<Response>((resolve) => {
            releaseFirst = resolve
          })
        }
        const accessToken = ["fresh", body.sessionID ?? "val", String(calls)].join("-")
        return new Response(JSON.stringify({ accessToken, grantedScopes: ["https://www.googleapis.com/auth/gmail.readonly"], expiresIn: 3600 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      }) as typeof globalThis.fetch,
    })
    const profile: AccountProfile = { mode: "broker", enabledServices: ["gmail"], access: "read", scopes: [] }
    // Start a slow pre-invalidation read for s1.
    const first = cache("work", profile, undefined, { sessionID: "s1" })
    // Invalidate the whole alias, then finish a fresh read for s1 BEFORE the stale read settles.
    cache.invalidate("work")
    const freshS1 = await cache("work", profile, undefined, { sessionID: "s1" })
    expect(forceFlags[1]).toEqual({ sessionID: "s1", forceRefresh: true })
    // Now release the stale in-flight read; generation checks must prevent it from overwriting freshS1.
    const accessToken = ["stale", "val"].join("-")
    releaseFirst?.(
      new Response(JSON.stringify({ accessToken, grantedScopes: ["https://www.googleapis.com/auth/gmail.readonly"], expiresIn: 3600 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    )
    await first
    // A subsequent non-forced read for s1 must still return freshS1 from cache (no extra fetch).
    const cachedS1 = await cache("work", profile, undefined, { sessionID: "s1" })
    expect(calls).toBe(2)
    expect(cachedS1.access).toBe(freshS1.access)
    expect(cachedS1.access).not.toBe(accessToken)
    // A different session s2 must also send forceRefresh: true once after the alias-wide invalidation, then hit cache.
    const s2First = await cache("work", profile, undefined, { sessionID: "s2" })
    expect(calls).toBe(3)
    expect(forceFlags[2]).toEqual({ sessionID: "s2", forceRefresh: true })
    const s2Second = await cache("work", profile, undefined, { sessionID: "s2" })
    expect(calls).toBe(3)
    expect(s2Second.access).toBe(s2First.access)

    // Per-key invalidate(alias, sessionID): a failing refresh must keep forceRefresh: true for the retry.
    {
      let failNext = true
      let perKeyCalls = 0
      const perKeyFlags: boolean[] = []
      let releaseAborted: ((value: Response) => void) | undefined
      const perKeyCache = createBrokerCredentialCache({
        env: { OPENCODE_CONNECTOR_TOKEN_URL: "https://broker-perkey.example.test/token" },
        fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
          perKeyCalls += 1
          const body = JSON.parse(String(init?.body ?? "{}")) as { forceRefresh?: boolean }
          perKeyFlags.push(body.forceRefresh === true)
          if (perKeyCalls === 1 && failNext) {
            failNext = false
            return new Response(JSON.stringify({ ok: false, code: "UNAVAILABLE", what: "temporary" }), {
              status: 503,
              headers: { "content-type": "application/json" },
            })
          }
          if (perKeyCalls === 3) {
            return new Promise<Response>((resolve) => {
              releaseAborted = resolve
            })
          }
          const accessToken = ["pk", String(perKeyCalls)].join("-")
          return new Response(JSON.stringify({ accessToken, grantedScopes: ["https://www.googleapis.com/auth/gmail.readonly"], expiresIn: 3600 }), {
            status: 200,
            headers: { "content-type": "application/json" },
          })
        }) as typeof globalThis.fetch,
      })
      perKeyCache.invalidate("work", "s1")
      await expect(perKeyCache("work", profile, undefined, { sessionID: "s1" })).rejects.toThrow()
      const retried = await perKeyCache("work", profile, undefined, { sessionID: "s1" })
      expect(perKeyFlags).toEqual([true, true])
      expect(retried.access).toBe("pk-2")

      // An aborted probe whose bridge ignores AbortSignal must not repopulate the cache.
      const abortController = new AbortController()
      perKeyCache.invalidate("work", "s3")
      const abortedCall = perKeyCache("work", profile, abortController.signal, { sessionID: "s3" })
      abortController.abort()
      const accessToken = ["late", "aborted"].join("-")
      releaseAborted?.(
        new Response(JSON.stringify({ accessToken, grantedScopes: ["https://www.googleapis.com/auth/gmail.readonly"], expiresIn: 3600 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      )
      await abortedCall
      const afterAbort = await perKeyCache("work", profile, undefined, { sessionID: "s3" })
      expect(perKeyFlags[2]).toBe(true)
      expect(perKeyFlags[3]).toBe(true)
      expect(afterAbort.access).toBe("pk-4")
    }

    // Concurrent forceRefresh: true without invalidate() must prevent an earlier cache-miss read from overwriting the fresh token.
    {
      let frCalls = 0
      let releaseSlow: ((value: Response) => void) | undefined
      const frCache = createBrokerCredentialCache({
        env: { OPENCODE_CONNECTOR_TOKEN_URL: "https://broker-fr.example.test/token" },
        fetch: (async () => {
          frCalls += 1
          if (frCalls === 1) {
            return new Promise<Response>((resolve) => {
              releaseSlow = resolve
            })
          }
          const accessToken = ["fr", String(frCalls)].join("-")
          return new Response(JSON.stringify({ accessToken, grantedScopes: ["https://www.googleapis.com/auth/gmail.readonly"], expiresIn: 3600 }), {
            status: 200,
            headers: { "content-type": "application/json" },
          })
        }) as typeof globalThis.fetch,
      })
      const slowRead = frCache("work", profile, undefined, { sessionID: "s-fr" })
      const forced = await frCache("work", profile, undefined, { sessionID: "s-fr", forceRefresh: true })
      const accessToken = ["fr", "stale"].join("-")
      releaseSlow?.(
        new Response(JSON.stringify({ accessToken, grantedScopes: ["https://www.googleapis.com/auth/gmail.readonly"], expiresIn: 3600 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      )
      await slowRead
      const afterRace = await frCache("work", profile, undefined, { sessionID: "s-fr" })
      expect(frCalls).toBe(2)
      expect(afterRace.access).toBe(forced.access)
      expect(afterRace.access).not.toBe(accessToken)
    }

    // Failed direct forceRefresh: true keeps forceRefresh: true on retry, and non-cacheable credentials
    // refresh only once per session after an alias-wide invalidation.
    {
      let calls2 = 0
      const flags2: boolean[] = []
      const retryCache = createBrokerCredentialCache({
        env: { OPENCODE_CONNECTOR_TOKEN_URL: "https://broker-retry.example.test/token" },
        fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
          calls2 += 1
          const body = JSON.parse(String(init?.body ?? "{}")) as { forceRefresh?: boolean }
          flags2.push(body.forceRefresh === true)
          if (calls2 === 1) {
            return new Response(JSON.stringify({ ok: false, code: "UNAVAILABLE", what: "temporary" }), {
              status: 503,
              headers: { "content-type": "application/json" },
            })
          }
          const accessToken = ["rt", String(calls2)].join("-")
          const expiresIn = calls2 >= 3 ? 10 : 3600
          return new Response(JSON.stringify({ accessToken, grantedScopes: ["https://www.googleapis.com/auth/gmail.readonly"], expiresIn }), {
            status: 200,
            headers: { "content-type": "application/json" },
          })
        }) as typeof globalThis.fetch,
      })
      await expect(retryCache("work", profile, undefined, { sessionID: "s-dfr", forceRefresh: true })).rejects.toThrow()
      const recovered = await retryCache("work", profile, undefined, { sessionID: "s-dfr" })
      expect(flags2).toEqual([true, true])
      expect(recovered.access).toBe("rt-2")

      retryCache.invalidate("work")
      await retryCache("work", profile, undefined, { sessionID: "s-nc" })
      await retryCache("work", profile, undefined, { sessionID: "s-nc" })
      expect(flags2.slice(2)).toEqual([true, false])
    }

    // In-flight keyGeneration and invalidated entries survive >512 other sessions churning through the cache.
    {
      let releaseTargetSlow: ((value: Response) => void) | undefined
      let targetCalls = 0
      let targetRetryForce: boolean | undefined
      const churnCache = createBrokerCredentialCache({
        env: { OPENCODE_CONNECTOR_TOKEN_URL: "https://broker-churn.example.test/token" },
        fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
          const body = JSON.parse(String(init?.body ?? "{}")) as { sessionID?: string; forceRefresh?: boolean }
          if (body.sessionID === "s-target") {
            targetCalls += 1
            if (targetCalls === 1) {
              return new Promise<Response>((resolve) => {
                releaseTargetSlow = resolve
              })
            }
            targetRetryForce = body.forceRefresh === true
            const accessToken = ["target", "fresh"].join("-")
            return new Response(JSON.stringify({ accessToken, grantedScopes: ["https://www.googleapis.com/auth/gmail.readonly"], expiresIn: 3600 }), {
              status: 200,
              headers: { "content-type": "application/json" },
            })
          }
          const accessToken = ["churn", body.sessionID ?? "x"].join("-")
          return new Response(JSON.stringify({ accessToken, grantedScopes: ["https://www.googleapis.com/auth/gmail.readonly"], expiresIn: 3600 }), {
            status: 200,
            headers: { "content-type": "application/json" },
          })
        }) as typeof globalThis.fetch,
      })
      const slowTarget = churnCache("work", profile, undefined, { sessionID: "s-target" })
      churnCache.invalidate("work", "s-target")
      for (let i = 0; i < 600; i += 1) {
        await churnCache("work", profile, undefined, { sessionID: `s-churn-${i}`, forceRefresh: true })
      }
      const accessToken = ["target", "stale"].join("-")
      releaseTargetSlow?.(
        new Response(JSON.stringify({ accessToken, grantedScopes: ["https://www.googleapis.com/auth/gmail.readonly"], expiresIn: 3600 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      )
      await slowTarget
      const retriedTarget = await churnCache("work", profile, undefined, { sessionID: "s-target" })
      expect(targetCalls).toBe(2)
      expect(targetRetryForce).toBe(true)
      expect(retriedTarget.access).toBe("target-fresh")
      expect(retriedTarget.access).not.toBe(accessToken)
    }
  })

  it("times out a hanging broker probe after 5 seconds and maps brokerError to account state error in statusHandler", async () => {
    const dir = mkdtempSync(join(homedir(), ".gws-broker-timeout-"))
    const script = makeFakeBinary(dir)
    const store = globalThis as unknown as Record<symbol, unknown>
    const sym = Symbol.for(DEFAULT_CONNECTOR_TOKEN_SYMBOL)
    const previous = store[sym]
    store[sym] = () =>
      new Promise(() => {
        // Intentionally never settles to verify the 5-second timeout.
      })

    try {
      const runtime = await makeRuntime({
        binaryPath: script,
        account: { mode: "broker", enabledServices: ["gmail"] },
      })
      try {
        vi.useFakeTimers()
        const pending = runtime.status()
        await vi.advanceTimersByTimeAsync(5_100)
        const result = await pending
        expect(result.accounts[0]?.connected).toBe(false)
        expect(result.accounts[0]?.brokerError).toBe(true)
        expect(result.accounts[0]?.nextStep ?? "").toContain("timed out")
      } finally {
        vi.useRealTimers()
        await runtime.close()
      }

      const handler = statusHandler({
        manifest,
        version: packageVersion,
        state: { hostVersion: "2.6.7", accountProblems: [] },
        runtimeStatus: async () => ({
          auditDegraded: false,
          version: packageVersion,
          binary: { path: script, version: "1.0.24.1047115588" },
          services: ["gmail"],
          accounts: [
            {
              alias: "work",
              mode: "broker",
              services: ["gmail"],
              connected: false,
              brokerError: true,
              nextStep: "Broker probe timed out.",
              access: "read",
              integrationID: "gws-work",
            },
          ],
        }),
        accountTelemetry: createAccountTelemetry(manifest, { version: packageVersion }),
      })
      const statusOut = (await handler.run({}, {
        sessionID: "s-status",
        traceparent: "00-00000000000000000000000000000001-0000000000000001-01",
        unguardedAgents: async () => [],
      } as unknown as Parameters<typeof handler.run>[1])) as {
        state: string
        nextStep: string | null
        accounts: { alias: string; state: string; reason?: string }[]
      }
      expect(statusOut.state).toBe("error")
      expect(statusOut.nextStep).toContain("timed out")
      expect(statusOut.accounts[0]?.alias).toBe("work")
      expect(statusOut.accounts[0]?.state).toBe("error")
      expect(statusOut.accounts[0]?.reason).toContain("timed out")
    } finally {
      if (previous === undefined) delete store[sym]
      else store[sym] = previous
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("forwards sessionID from accounts_list to runtimeStatus and omits brokerError accounts", async () => {
    const seen: (string | undefined)[] = []
    const handler = accountsListHandler({
      title: "Google Workspace",
      runtimeStatus: async (sessionID) => {
        seen.push(sessionID)
        return {
          auditDegraded: false,
          version: packageVersion,
          binary: { path: "", version: "" },
          services: ["gmail"],
          accounts: [
            { alias: "broken", mode: "broker", services: ["gmail"], connected: false, brokerError: true, access: "read", integrationID: "gws-broken" },
            { alias: "healthy", mode: "broker", services: ["gmail"], connected: true, access: "read", integrationID: "gws-healthy" },
          ],
        }
      },
    })
    const out = (await handler.run({}, { sessionID: "sess-123" } as Parameters<typeof handler.run>[1])) as {
      accounts: { account: string }[]
    }
    expect(seen).toEqual(["sess-123"])
    expect(out.accounts.map((a) => a.account)).toEqual(["healthy"])
  })
})

describe("classifyFailure scrubs raw gwscli output", () => {
  it("never echoes arbitrary stderr or stdout text for 403, 404, 400, numeric IDs, or exit 3", async () => {
    const dir = mkdtempSync(join(homedir(), ".gws-scrub-"))
    const leaked = "SENSITIVE_SUBJECT_LINE_AND_MARKER_987654"
    const script = makeFakeBinary(
      dir,
      `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === "version") { console.log("gwscli version 1.0.24.1047115588"); process.exit(0); }
const mode = process.env.FAIL_MODE;
if (mode === "401") { process.stderr.write("HTTP 401: ${leaked}\\n"); process.exit(1); }
if (mode === "429") { process.stderr.write("HTTP 429: ${leaked}\\n"); process.exit(1); }
if (mode === "403") { process.stderr.write("HTTP 403 forbidden: ${leaked}\\n"); process.exit(1); }
if (mode === "404") { process.stderr.write("HTTP 404 NOT_FOUND: ${leaked}\\n"); process.exit(1); }
if (mode === "400") { process.stderr.write("HTTP 400 INVALID_ARGUMENT: ${leaked}\\n"); process.exit(2); }
if (mode === "numeric") { process.stderr.write("failed for items 14009 14019 14039 14299 on 20240401: ${leaked}\\n"); process.exit(3); }
if (mode === "signal") {
  process.stderr.write("terminated: unknown signal ${leaked}\\n", () => { process.kill(process.pid, "SIGTERM"); });
  setTimeout(() => {}, 1000);
} else {
  process.stderr.write("unexpected crash: ${leaked}\\n");
  process.stdout.write("stdout leak: ${leaked}\\n");
  process.exit(3);
}
`,
    )

    try {
      for (const [mode, expectedCode, expectedPart] of [
        ["401", "AUTH_REQUIRED", "Google rejected the access token"],
        ["429", "RATE_LIMITED", "rate limit or quota"],
        ["403", "PERMISSION_DENIED", "403"],
        ["404", "GWS_VALIDATION_ERROR", "404"],
        ["400", "GWS_VALIDATION_ERROR", "400"],
        ["numeric", "GWS_UNAVAILABLE", "exit 3"],
        ["signal", "GWS_UNAVAILABLE", "gwscli exited with an error"],
        ["generic", "GWS_UNAVAILABLE", "exit 3"],
      ] as const) {
        const authVal = ["syn", "value"].join("-")
        const runtime = await makeRuntime({
          binaryPath: script,
          account: { mode: "access_token", tokenEnv: "GWS_TEST_CRED", enabledServices: ["gmail"] },
          env: { GWS_TEST_CRED: authVal, FAIL_MODE: mode },
        })
        try {
          let message = ""
          let code = ""
          try {
            await runtime.read("work", { operation: "gmail.list_labels", input: {} }, { sessionId: "s", agentId: "test-agent" })
          } catch (error) {
            code = String((error as { code?: unknown }).code ?? "")
            message = error instanceof Error ? error.message : String(error)
          }
          expect(code, mode).toBe(expectedCode)
          expect(message, mode).not.toContain(leaked)
          expect(message, mode).not.toContain("exit null")
          if (mode === "numeric") {
            expect(message, mode).not.toContain("HTTP 400")
            expect(message, mode).not.toContain("HTTP 401")
            expect(message, mode).not.toContain("HTTP 403")
            expect(message, mode).not.toContain("HTTP 404")
            expect(message, mode).not.toContain("HTTP 429")
          }
          if (mode === "signal") {
            expect(message, mode).toContain("gwscli exited with an error.")
            expect(message, mode).not.toMatch(/\(exit /)
          } else {
            expect(message, mode).toContain(expectedPart)
          }
        } finally {
          await runtime.close()
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
