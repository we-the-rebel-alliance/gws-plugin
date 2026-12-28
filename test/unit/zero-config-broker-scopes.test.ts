import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DEFAULT_CONNECTOR_TOKEN_SYMBOL } from "@we-the-rebel-alliance/plugin-contract/credentials"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { packageVersion } from "../../src/manifest.js"
import type { CallContext } from "../../src/provider/accounts.js"
import { createBrokerCredentialCache } from "../../src/provider/auth/broker.js"
import { signInScopes } from "../../src/provider/auth/form.js"
import { loadConfig, resolveDynamicProfile } from "../../src/provider/domain/config.js"
import { EVENT_SOURCE_READ_SCOPES, IDENTITY_SCOPES } from "../../src/provider/domain/scopes.js"
import { Runtime } from "../../src/provider/index.js"
import { calendarEvents } from "../../src/provider/sources/calendar-events.js"
import { chatEvents } from "../../src/provider/sources/chat-events.js"
import { driveEvents } from "../../src/provider/sources/drive-events.js"
import { gmailEvents } from "../../src/provider/sources/gmail-events.js"

const NOW = Date.parse("2026-12-28T15:00:00.000Z")
const SCOPE_PREFIX = "https://www.googleapis.com/auth/"

/** Host 24-scope Google Workspace preset (omits `.readonly` duplicates for docs/sheets/slides/tasks/readstate). */
const PRESET_24_SCOPES: readonly string[] = [
  "openid",
  `${SCOPE_PREFIX}userinfo.email`,
  `${SCOPE_PREFIX}userinfo.profile`,
  `${SCOPE_PREFIX}gmail.modify`,
  `${SCOPE_PREFIX}gmail.readonly`,
  `${SCOPE_PREFIX}calendar.readonly`,
  `${SCOPE_PREFIX}calendar.events`,
  `${SCOPE_PREFIX}drive.readonly`,
  `${SCOPE_PREFIX}drive.file`,
  `${SCOPE_PREFIX}documents`,
  `${SCOPE_PREFIX}spreadsheets`,
  `${SCOPE_PREFIX}presentations`,
  `${SCOPE_PREFIX}tasks`,
  `${SCOPE_PREFIX}contacts.readonly`,
  `${SCOPE_PREFIX}directory.readonly`,
  `${SCOPE_PREFIX}chat.spaces`,
  `${SCOPE_PREFIX}chat.spaces.readonly`,
  `${SCOPE_PREFIX}chat.memberships`,
  `${SCOPE_PREFIX}chat.memberships.readonly`,
  `${SCOPE_PREFIX}chat.messages.readonly`,
  `${SCOPE_PREFIX}chat.messages.create`,
  `${SCOPE_PREFIX}chat.messages.reactions.create`,
  `${SCOPE_PREFIX}chat.users.readstate`,
  `${SCOPE_PREFIX}chat.users.spacesettings`,
]

/** Narrow mail-and-calendar connection (7 scopes). */
const MAIL_CALENDAR_7_SCOPES: readonly string[] = [
  "openid",
  `${SCOPE_PREFIX}userinfo.email`,
  `${SCOPE_PREFIX}userinfo.profile`,
  `${SCOPE_PREFIX}gmail.modify`,
  `${SCOPE_PREFIX}gmail.readonly`,
  `${SCOPE_PREFIX}calendar.readonly`,
  `${SCOPE_PREFIX}calendar.events`,
]

interface RecordedBrokerCall {
  readonly kind: string
  readonly account?: string
  readonly scope?: string
  readonly scopes?: readonly string[]
  readonly hasScopeKey: boolean
  readonly hasScopesKey: boolean
  readonly sessionID?: string
}

interface StrictBrokerOptions {
  readonly omitEmail?: boolean
  readonly omitGrantedScopes?: boolean
}

let tempDir = ""
let fakeBinary = ""

beforeAll(() => {
  tempDir = mkdtempSync(join(tmpdir(), "gws-zero-config-broker-"))
  fakeBinary = join(tempDir, "gwscli")
  writeFileSync(
    fakeBinary,
    `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === "version") { console.log("gwscli version 1.0.24.1047115588"); process.exit(0); }
if (args[0] === "people") { console.log(JSON.stringify({ emailAddresses: [{ value: "fallback@example.test" }] })); process.exit(0); }
console.log("{}");
`,
    { mode: 0o700 },
  )
  chmodSync(fakeBinary, 0o700)
})

afterAll(() => {
  if (tempDir !== "") rmSync(tempDir, { recursive: true, force: true })
})

/**
 * Stand-in strict broker enforcing the connection's allowed scope set:
 * if any requested scope is missing from `allowedScopes`, refuses the whole request with PERMISSION_DENIED.
 * When no scopes are requested, returns all scopes held by the connection.
 */
async function withStrictBroker<T>(
  allowedScopes: readonly string[],
  fn: (calls: RecordedBrokerCall[]) => Promise<T>,
  options: StrictBrokerOptions = {},
): Promise<T> {
  const allowed = new Set(allowedScopes)
  const sym = Symbol.for(DEFAULT_CONNECTOR_TOKEN_SYMBOL)
  const store = globalThis as unknown as Record<symbol, unknown>
  const previous = store[sym]
  const calls: RecordedBrokerCall[] = []
  let seq = 0
  store[sym] = async (
    kind: string,
    req?: { readonly account?: string; readonly scope?: string; readonly scopes?: readonly string[]; readonly sessionID?: string },
  ) => {
    seq += 1
    calls.push({
      kind,
      ...(req?.account === undefined ? {} : { account: req.account }),
      ...(req?.scope === undefined ? {} : { scope: req.scope }),
      ...(req?.scopes === undefined ? {} : { scopes: [...req.scopes] }),
      hasScopeKey: req !== undefined && Object.hasOwn(req, "scope"),
      hasScopesKey: req !== undefined && Object.hasOwn(req, "scopes"),
      ...(req?.sessionID === undefined ? {} : { sessionID: req.sessionID }),
    })
    const requested = req?.scopes ?? (req?.scope !== undefined && req.scope !== "" ? req.scope.split(/\s+/) : undefined)
    if (requested !== undefined) {
      const missing = requested.filter((scope) => !allowed.has(scope))
      if (missing.length > 0) {
        return {
          ok: false,
          code: "PERMISSION_DENIED",
          what: `scope_not_allowed: ${missing.join(", ")}`,
          next: "Update the workspace connection permissions.",
        }
      }
    }
    return {
      accessToken: `syn-${seq}`,
      expiresIn: 3600,
      ...(options.omitGrantedScopes === true ? {} : { grantedScopes: requested !== undefined ? [...requested] : [...allowedScopes] }),
      ...(options.omitEmail === true ? {} : { email: "person@example.test", domain: "example.test" }),
    }
  }
  try {
    return await fn(calls)
  } finally {
    if (previous === undefined) delete store[sym]
    else store[sym] = previous
  }
}

async function makeZeroConfigRuntime(): Promise<Runtime> {
  const config = loadConfig({ binary: { path: fakeBinary }, audit: { enabled: false } }, {})
  return Runtime.create(config, {
    pluginVersion: packageVersion,
    projectDirectory: "/home/example/project",
    env: {},
  })
}

const sortedIdentity = [...IDENTITY_SCOPES].sort()

describe("zero-config broker scopes against strict connections", () => {
  it("works with no account settings against the 24-scope connection", async () => {
    await withStrictBroker(PRESET_24_SCOPES, async (calls) => {
      const runtime = await makeZeroConfigRuntime()
      try {
        const profile = runtime.config.accounts["default"]!
        expect(profile.mode).toBe("broker")
        expect(profile.accessSpecified).toBeUndefined()

        // Same session ID verifies cache key isolation between identity-only and unscoped conversation requests.
        const sharedSession = "ses-24-shared"
        const status = await runtime.status(undefined, sharedSession)
        expect(status.accounts[0]?.connected).toBe(true)
        expect(status.accounts[0]?.brokerError).toBeUndefined()
        expect(status.accounts[0]?.email).toBe("person@example.test")
        expect(status.accounts[0]?.access).toBeUndefined()
        expect(status.accounts[0]?.shortfalls).toBeUndefined()
        expect(calls[0]?.scopes).toEqual(sortedIdentity)
        expect(calls[0]?.scope).toBe(sortedIdentity.join(" "))

        // probe and unscoped ownerOf share the identity-only cache entry (no extra broker call).
        const probe = await runtime.probe("default", { sessionId: sharedSession, agentId: "test" })
        expect(probe.owner).toEqual({ id: "mailto:person@example.test", label: "person@example.test" })
        expect(calls.length).toBe(1)

        const owner = await runtime.ownerOf("default", { sessionId: sharedSession })
        expect(owner).toEqual({ id: "mailto:person@example.test", label: "person@example.test" })
        expect(calls.length).toBe(1)

        // Conversation credential misses the identity cache and omits both scope and scopes keys.
        const cred = await runtime.accounts.credential("default", profile, { sessionId: sharedSession, agentId: "test" })
        expect(calls.length).toBe(2)
        expect(calls[1]?.hasScopesKey).toBe(false)
        expect(calls[1]?.hasScopeKey).toBe(false)
        expect(cred.grantedScopes).toEqual(PRESET_24_SCOPES)
      } finally {
        await runtime.close()
      }
    })
  })

  it("works with no account settings against the 7-scope mail-and-calendar connection and isolates missing sources", async () => {
    await withStrictBroker(MAIL_CALENDAR_7_SCOPES, async (calls) => {
      const runtime = await makeZeroConfigRuntime()
      try {
        const profile = runtime.config.accounts["default"]!
        expect(profile.mode).toBe("broker")
        expect(profile.accessSpecified).toBeUndefined()

        // status and probe succeed with only the 3 identity scopes and no invented shortfalls or misleading access.
        const status = await runtime.status(undefined, "ses-7")
        expect(status.accounts[0]?.connected).toBe(true)
        expect(status.accounts[0]?.brokerError).toBeUndefined()
        expect(status.accounts[0]?.access).toBeUndefined()
        expect(status.accounts[0]?.shortfalls).toBeUndefined()
        expect(calls[0]?.scopes).toEqual(sortedIdentity)

        const probe = await runtime.probe("default", { sessionId: "ses-7-probe", agentId: "test" })
        expect(probe.owner).toEqual({ id: "mailto:person@example.test", label: "person@example.test" })
        expect(calls[1]?.scopes).toEqual(sortedIdentity)

        // Conversation credential omits both scope and scopes keys; returns all 7 connection scopes.
        const cred = await runtime.accounts.credential("default", profile, { sessionId: "ses-7-conv", agentId: "test" })
        expect(calls[2]?.hasScopesKey).toBe(false)
        expect(calls[2]?.hasScopeKey).toBe(false)
        expect(cred.grantedScopes).toEqual(MAIL_CALENDAR_7_SCOPES)

        // Source reads request only their own scopes; gmail and calendar succeed while drive and chat fail cleanly.
        const stub = {
          ownerOf: (account: string, ctx: Pick<CallContext, "signal" | "sessionId" | "brokerScopes">) => runtime.ownerOf(account, ctx),
          read: async (account: string, call: { operation: string }, ctx: CallContext) => {
            await runtime.accounts.credential(account, profile, ctx)
            return {
              data: call.operation === "calendar.list_calendars" ? { calendars: [{ id: "primary", accessRole: "owner", primary: true }] } : { threads: [], items: [], files: [], messages: [] },
            }
          },
        }
        const ctx: CallContext = { sessionId: "ses-7-src", agentId: "collector" }
        await gmailEvents(stub as never, "default", { source: "gmail", since: NOW - 3_600_000, limit: 10 }, ctx, NOW)
        await calendarEvents(stub as never, "default", { source: "calendar", since: NOW - 3_600_000, limit: 10 }, ctx, NOW)
        await expect(driveEvents(stub as never, "default", { source: "drive", since: NOW - 3_600_000, limit: 10 }, ctx, NOW)).rejects.toThrow(/PERMISSION_DENIED|scope_not_allowed/)
        await expect(chatEvents(stub as never, "default", { source: "chat", since: NOW - 3_600_000, limit: 10 }, ctx, NOW)).rejects.toThrow(/PERMISSION_DENIED|scope_not_allowed/)

        const srcCalls = calls.slice(3)
        expect(srcCalls.some((c) => JSON.stringify(c.scopes) === JSON.stringify([...EVENT_SOURCE_READ_SCOPES.gmail].sort()))).toBe(true)
        expect(srcCalls.some((c) => JSON.stringify(c.scopes) === JSON.stringify([...EVENT_SOURCE_READ_SCOPES.calendar].sort()))).toBe(true)
        expect(srcCalls.some((c) => JSON.stringify(c.scopes) === JSON.stringify([...EVENT_SOURCE_READ_SCOPES.drive].sort()))).toBe(true)
        expect(srcCalls.some((c) => JSON.stringify(c.scopes) === JSON.stringify([...EVENT_SOURCE_READ_SCOPES.chat].sort()))).toBe(true)
      } finally {
        await runtime.close()
      }
    })
  })

  it("keeps explicit access, per-service map, and explicit scopes limits on configured and dynamic accounts", async () => {
    const config = loadConfig(
      {
        accounts: {
          reader: { mode: "broker", enabledServices: ["gmail"], access: "read" },
          writer: { mode: "broker", enabledServices: ["gmail"], access: "write" },
          mapped: { mode: "broker", enabledServices: ["gmail", "calendar"], access: { gmail: "write", calendar: "read" } },
          scopedonly: { mode: "broker", enabledServices: ["gmail"], scopes: [`${SCOPE_PREFIX}drive.metadata.readonly`] },
        },
        binary: { path: fakeBinary },
        audit: { enabled: false },
      },
      {},
    )
    const runtime = await Runtime.create(config, {
      pluginVersion: packageVersion,
      projectDirectory: "/home/example/project",
      env: {},
    })
    try {
      await withStrictBroker([...PRESET_24_SCOPES, `${SCOPE_PREFIX}drive.metadata.readonly`], async (calls) => {
        await runtime.accounts.credential("reader", config.accounts["reader"]!, { sessionId: "ses-r", agentId: "test" })
        expect(calls[0]?.scopes).toContain(`${SCOPE_PREFIX}gmail.readonly`)
        expect(calls[0]?.scopes).not.toContain(`${SCOPE_PREFIX}gmail.modify`)

        // Static account with explicit scopes and omitted access adds those extra scopes to its service read + identity scopes.
        await runtime.accounts.credential("scopedonly", config.accounts["scopedonly"]!, { sessionId: "ses-so", agentId: "test" })
        expect(calls[1]?.scopes).toContain(`${SCOPE_PREFIX}gmail.readonly`)
        expect(calls[1]?.scopes).not.toContain(`${SCOPE_PREFIX}gmail.modify`)
        expect(calls[1]?.scopes).toContain(`${SCOPE_PREFIX}drive.metadata.readonly`)
        for (const idScope of IDENTITY_SCOPES) expect(calls[1]?.scopes).toContain(idScope)

        // Dynamic account omitting access keeps accessSpecified: true (read-only ceiling).
        const dyn = resolveDynamicProfile("dynread", { mode: "broker" }, config, {})
        expect(dyn.accessSpecified).toBe(true)
        expect(dyn.access).toBe("read")
        await runtime.accounts.credential("dynread", dyn, { sessionId: "ses-d", agentId: "test" })
        expect(calls[2]?.scopes).toContain(`${SCOPE_PREFIX}gmail.readonly`)
        expect(calls[2]?.scopes).not.toContain(`${SCOPE_PREFIX}gmail.modify`)

        // status reports configured access for explicit-access accounts and omits access and missingScopes when unset.
        const st = await runtime.status(undefined, "ses-st")
        const byAlias = new Map(st.accounts.map((a) => [a.alias, a]))
        expect(byAlias.get("reader")?.access).toBe("read")
        expect(byAlias.get("writer")?.access).toBe("write")
        expect(byAlias.get("mapped")?.access).toBe("write")
        expect(byAlias.get("scopedonly")?.access).toBeUndefined()
        for (const entry of st.accounts) {
          expect(entry.shortfalls).toBeUndefined()
          expect(Object.hasOwn(entry, "missingScopes")).toBe(false)
        }
      })

      await withStrictBroker(signInScopes(config.accounts["writer"]!, "write"), async (calls) => {
        await runtime.accounts.credential("writer", config.accounts["writer"]!, { sessionId: "ses-w", agentId: "test" })
        expect(calls[0]?.scopes).toContain(`${SCOPE_PREFIX}gmail.modify`)
      })

      await withStrictBroker(signInScopes(config.accounts["mapped"]!, "write"), async (calls) => {
        await runtime.accounts.credential("mapped", config.accounts["mapped"]!, { sessionId: "ses-m", agentId: "test" })
        expect(calls[0]?.scopes).toContain(`${SCOPE_PREFIX}gmail.modify`)
        expect(calls[0]?.scopes).toContain(`${SCOPE_PREFIX}calendar.readonly`)
        expect(calls[0]?.scopes).not.toContain(`${SCOPE_PREFIX}calendar.events`)
      })
    } finally {
      await runtime.close()
    }
  })

  it("handles empty brokerScopes, probe fallback, omitted grantedScopes, HTTP body omission, and cache profile separation", async () => {
    // ownerOf guards empty and whitespace-only brokerScopes with IDENTITY_SCOPES.
    await withStrictBroker(PRESET_24_SCOPES, async (calls) => {
      const runtime = await makeZeroConfigRuntime()
      try {
        await runtime.ownerOf("default", { sessionId: "ses-empty", brokerScopes: [] })
        expect(calls[0]?.scopes).toEqual(sortedIdentity)
        await runtime.ownerOf("default", { sessionId: "ses-blank", brokerScopes: ["   "] })
        expect(calls[1]?.scopes).toEqual(sortedIdentity)
      } finally {
        await runtime.close()
      }
    })

    // probe fallback to people.get_user_profile still requests IDENTITY_SCOPES.
    await withStrictBroker(
      IDENTITY_SCOPES,
      async (calls) => {
        const runtime = await makeZeroConfigRuntime()
        vi.spyOn(runtime, "binaryFor").mockResolvedValue(fakeBinary)
        vi.spyOn(runtime, "requireBinary").mockReturnValue(fakeBinary)
        try {
          const probe = await runtime.probe("default", { sessionId: "ses-fb", agentId: "test" })
          expect(probe.owner).toEqual({ id: "mailto:fallback@example.test", label: "fallback@example.test" })
          expect(calls.length).toBeGreaterThan(0)
          for (const call of calls) expect(call.scopes).toEqual(sortedIdentity)
        } finally {
          await runtime.close()
        }
      },
      { omitEmail: true },
    )

    // Omitted grantedScopes on an unscoped zero-config call yields [] without throwing.
    await withStrictBroker(
      PRESET_24_SCOPES,
      async (calls) => {
        const runtime = await makeZeroConfigRuntime()
        try {
          const profile = runtime.config.accounts["default"]!
          const cred = await runtime.accounts.credential("default", profile, { sessionId: "ses-og", agentId: "test" })
          expect(calls[0]?.hasScopeKey).toBe(false)
          expect(calls[0]?.hasScopesKey).toBe(false)
          expect(cred.grantedScopes).toEqual([])
        } finally {
          await runtime.close()
        }
      },
      { omitGrantedScopes: true },
    )

    // HTTP endpoint JSON body omits scope and scopes when unset.
    const bodies: Record<string, unknown>[] = []
    const httpConfig = loadConfig(
      { connectorTokenEndpoint: "https://broker.example.test/token", binary: { path: fakeBinary }, audit: { enabled: false } },
      {},
    )
    const httpCache = createBrokerCredentialCache({
      now: () => NOW,
      env: {},
      fetch: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>)
        return new Response(
          JSON.stringify({ accessToken: `http-${bodies.length}`, expiresAt: NOW + 3_600_000, grantedScopes: PRESET_24_SCOPES }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      },
    })
    await httpCache("default", httpConfig.accounts["default"]!, undefined, { sessionID: "ses-http" })
    expect(bodies.length).toBe(1)
    expect(Object.hasOwn(bodies[0]!, "scope")).toBe(false)
    expect(Object.hasOwn(bodies[0]!, "scopes")).toBe(false)

    // Same (alias, sessionID) cache keys stay separated when the profile's effective scopes differ,
    // and both scoped and session-wide invalidate() match normalized profile-scoped keys.
    const readerConfig = loadConfig(
      { accounts: { shared: { mode: "broker", enabledServices: ["gmail"], access: "read" } }, binary: { path: fakeBinary }, audit: { enabled: false } },
      {},
    )
    await withStrictBroker(PRESET_24_SCOPES, async (calls) => {
      const unsetConfig = loadConfig({ binary: { path: fakeBinary }, audit: { enabled: false } }, {})
      const unsetProfile = unsetConfig.accounts["default"]!
      const readerProfile = readerConfig.accounts["shared"]!
      expect(unsetProfile.mode).toBe("broker")
      expect(unsetProfile.accessSpecified).toBeUndefined()

      const cache = createBrokerCredentialCache({ env: {} })
      const c1 = await cache("shared", unsetProfile, undefined, { sessionID: "ses-prof" })
      const c2 = await cache("shared", readerProfile, undefined, { sessionID: "ses-prof" })
      expect(c1.access).not.toBe(c2.access)
      expect(calls.length).toBe(2)
      expect(calls[0]?.hasScopesKey).toBe(false)
      expect(calls[1]?.scopes).toContain(`${SCOPE_PREFIX}gmail.readonly`)

      // Calling with explicit unsorted default scopes hits the normalized profile-scoped cache entry.
      const readerDefaultScopes = signInScopes(readerProfile, "read")
      const c2Again = await cache("shared", readerProfile, undefined, { sessionID: "ses-prof", scopes: readerDefaultScopes })
      expect(c2Again.access).toBe(c2.access)
      expect(calls.length).toBe(2)

      // Scoped invalidate(alias, sessionID, defaultBrokerScopes) evicts only that profile-scoped entry.
      cache.invalidate("shared", "ses-prof", readerDefaultScopes)
      const c1Still = await cache("shared", unsetProfile, undefined, { sessionID: "ses-prof" })
      const c2Fresh = await cache("shared", readerProfile, undefined, { sessionID: "ses-prof" })
      expect(c1Still.access).toBe(c1.access)
      expect(c2Fresh.access).not.toBe(c2.access)
      expect(calls.length).toBe(3)

      // Session-wide invalidate evicts both unscoped and profile-scoped entries.
      const cId = await cache("shared", unsetProfile, undefined, { sessionID: "ses-prof", scopes: IDENTITY_SCOPES })
      expect(calls.length).toBe(4)
      cache.invalidate("shared", "ses-prof")
      const c1After = await cache("shared", unsetProfile, undefined, { sessionID: "ses-prof" })
      const c2After = await cache("shared", readerProfile, undefined, { sessionID: "ses-prof" })
      const cIdAfter = await cache("shared", unsetProfile, undefined, { sessionID: "ses-prof", scopes: IDENTITY_SCOPES })
      expect(c1After.access).not.toBe(c1Still.access)
      expect(c2After.access).not.toBe(c2Fresh.access)
      expect(cIdAfter.access).not.toBe(cId.access)
      expect(calls.length).toBe(7)
    })
  })
})
