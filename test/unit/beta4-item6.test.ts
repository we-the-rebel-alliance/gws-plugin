import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { DEFAULT_CONNECTOR_TOKEN_SYMBOL } from "@we-the-rebel-alliance/plugin-contract/credentials"
import { describe, expect, it } from "vitest"
import { packageVersion } from "../../src/manifest.js"
import type { CallContext } from "../../src/provider/accounts.js"
import { statusShortfalls } from "../../src/provider/auth/shortfall.js"
import { loadConfig } from "../../src/provider/domain/config.js"
import { acceptedScopes, grants } from "../../src/provider/domain/scopes.js"
import type { AccountProfile } from "../../src/provider/domain/types.js"
import { Runtime } from "../../src/provider/index.js"
import { calendarEvents } from "../../src/provider/sources/calendar-events.js"

const NOW = Date.parse("2026-12-27T12:00:00.000Z")
const ctx: CallContext = { sessionId: "s-beta4", agentId: "beta4" }
const account: AccountProfile = { mode: "broker", enabledServices: ["gmail", "calendar"], access: "write", scopes: [] }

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

describe("beta.4 Item 6: acceptedScopes union", () => {
  it("accepts calendar.events for Calendar write operations and gmail.modify for Gmail operations", () => {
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

  it("keeps scopes that appear only in command.scopes (Chat memberships)", () => {
    const memberships = "https://www.googleapis.com/auth/chat.memberships.readonly"
    expect(acceptedScopes("chat.send_message")).toContain(memberships)
  })
})

describe("beta.4 Item 6: Calendar needsAction label", () => {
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

describe("beta.4 Item 6: broker status reflects real grant state", () => {
  it("reports needsAuth when the host broker rejects the account, and connected with scopes/email/shortfalls when authorized", async () => {
    const dir = mkdtempSync(join(homedir(), ".gws-beta4-status-"))
    const script = join(dir, "gwscli")
    writeFileSync(
      script,
      `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === "version") { console.log("gwscli version 1.0.24.1047115588"); process.exit(0); }
console.log("{}");
`,
      { mode: 0o700 },
    )
    chmodSync(script, 0o700)

    const store = globalThis as unknown as Record<symbol, unknown>
    const sym = Symbol.for(DEFAULT_CONNECTOR_TOKEN_SYMBOL)
    const previous = store[sym]
    let mode: "needs_sign_in" | "ok" | "unreachable" = "needs_sign_in"
    store[sym] = async () => {
      if (mode === "needs_sign_in") {
        return { ok: false, code: "NEEDS_SIGN_IN", what: "Google account is not connected", next: "Open Settings and connect Google Workspace." }
      }
      if (mode === "unreachable") {
        return { ok: false, code: "UNAVAILABLE", what: "broker unreachable", next: "Retry later." }
      }
      const accessToken = ["syn", "access"].join("-")
      return {
        accessToken,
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

    try {
      const runtime = await makeRuntime({
        binaryPath: script,
        account: { mode: "broker", enabledServices: ["gmail", "calendar"], access: "write" },
      })
      try {
        const denied = await runtime.status()
        expect(denied.accounts[0]?.connected).toBe(false)
        expect(denied.accounts[0]?.needsAuth).toBe(true)
        expect(denied.accounts[0]?.nextStep ?? "").toContain("Open Settings and connect Google Workspace.")

        mode = "ok"
        const ok = await runtime.status()
        expect(ok.accounts[0]?.connected).toBe(true)
        expect(ok.accounts[0]?.email).toBe("ana.silva@example.test")
        expect(ok.accounts[0]?.domain).toBe("example.test")
        expect(Array.isArray(ok.accounts[0]?.grantedScopes)).toBe(true)
        expect(ok.accounts[0]?.shortfalls?.filter((s) => s.what.toLowerCase().includes("calendar"))).toEqual([])
      } finally {
        await runtime.close()
      }

      mode = "unreachable"
      const downRuntime = await makeRuntime({
        binaryPath: script,
        account: { mode: "broker", enabledServices: ["gmail", "calendar"], access: "write" },
      })
      try {
        const down = await downRuntime.status()
        expect(down.accounts[0]?.connected).toBe(false)
        expect(down.accounts[0]?.needsAuth).toBeUndefined()
      } finally {
        await downRuntime.close()
      }
    } finally {
      if (previous === undefined) delete store[sym]
      else store[sym] = previous
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("forwards runtime env and fetchImpl to the broker credential cache", async () => {
    const dir = mkdtempSync(join(homedir(), ".gws-beta4-env-"))
    const script = join(dir, "gwscli")
    writeFileSync(
      script,
      `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === "version") { console.log("gwscli version 1.0.24.1047115588"); process.exit(0); }
console.log("{}");
`,
      { mode: 0o700 },
    )
    chmodSync(script, 0o700)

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
  })
})

describe("beta.4 Item 6: classifyFailure scrubs raw gwscli output", () => {
  it("never echoes arbitrary stderr or stdout text for 403, 404, 400, or exit 1", async () => {
    const dir = mkdtempSync(join(homedir(), ".gws-beta4-scrub-"))
    const script = join(dir, "gwscli")
    const leaked = "SENSITIVE_SUBJECT_LINE_AND_MARKER_987654"
    writeFileSync(
      script,
      `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === "version") { console.log("gwscli version 1.0.24.1047115588"); process.exit(0); }
const mode = process.env.FAIL_MODE;
if (mode === "403") { process.stderr.write("HTTP 403 forbidden: ${leaked}\\n"); process.exit(1); }
if (mode === "404") { process.stderr.write("HTTP 404 NOT_FOUND: ${leaked}\\n"); process.exit(1); }
if (mode === "400") { process.stderr.write("HTTP 400 INVALID_ARGUMENT: ${leaked}\\n"); process.exit(2); }
process.stderr.write("unexpected crash: ${leaked}\\n");
process.stdout.write("stdout leak: ${leaked}\\n");
process.exit(3);
`,
      { mode: 0o700 },
    )
    chmodSync(script, 0o700)

    try {
      for (const [mode, expectedCode, expectedPart] of [
        ["403", "PERMISSION_DENIED", "403"],
        ["404", "GWS_VALIDATION_ERROR", "404"],
        ["400", "GWS_VALIDATION_ERROR", "400"],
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
            await runtime.read("work", { operation: "gmail.list_labels", input: {} }, { sessionId: "s", agentId: "beta4" })
          } catch (error) {
            code = String((error as { code?: unknown }).code ?? "")
            message = error instanceof Error ? error.message : String(error)
          }
          expect(code, mode).toBe(expectedCode)
          expect(message, mode).not.toContain(leaked)
          expect(message, mode).toContain(expectedPart)
        } finally {
          await runtime.close()
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
