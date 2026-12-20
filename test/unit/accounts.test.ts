import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import type { Credential, Plugin } from "@opencode/plugin"
import { GMAIL_MCP_URL } from "../../src/provider/auth/mcp.js"
import { integrationConnection, integrationTokenProvider, registerMcpAccounts } from "../../src/accounts.js"
import { accountSignInStatus } from "../../src/provider/auth/status.js"
import { CONNECTOR_TOKEN_SYMBOL, createBrokerCredentialCache, resolveBrokerCredential } from "../../src/provider/auth/broker.js"
import type { GmailMcpStatus } from "../../src/provider/domain/mcp.js"
import { testConfig, testRuntime } from "../support/config.js"
import { manifest } from "../../src/manifest.js"
import { loadConfig } from "../../src/provider/domain/config.js"

const options = {
  accounts: {
    work: { enabledServices: ["gmail"] },
    personal: { mode: "access_token", enabledServices: ["drive"], tokenEnv: "GWS_PERSONAL_TOKEN" },
  },
}

type ListedStatus = { status: string; error?: string }
type ListedServer = { name: string; integrationID: string; config: Record<string, unknown>; status: ListedStatus }

interface FakeMethod {
  id: string
  type: string
  label: string
}

interface FakeRegistration {
  readonly integrationID: string
  readonly method: FakeMethod
  readonly label?: (credential: Credential.OAuth) => string | undefined
}

interface FakeIntegration {
  id: string
  name: string
  methods: FakeMethod[]
  registrations: FakeRegistration[]
}

/** A context with the two transforms, one integration per server, and no connection yet. */
function fakeContext(rawOptions: Record<string, unknown>, statuses: Record<string, ListedStatus> = {}) {
  const integrations = new Map<string, FakeIntegration>()
  const servers = new Map<string, ListedServer>()
  const subscriptions: Array<{ types?: readonly string[]; signal?: AbortSignal }> = []
  const integrationEditor = {
    get(id: string) {
      const found = integrations.get(id)
      return found === undefined ? undefined : { id: found.id, name: found.name }
    },
    update(id: string, update: (integration: FakeIntegration) => void) {
      const held = integrations.get(id) ?? { id, name: id, methods: [], registrations: [] }
      update(held)
      integrations.set(id, held)
    },
    method: {
      list(id: string) {
        return integrations.get(id)?.methods ?? []
      },
      update(input: FakeRegistration) {
        const held = integrations.get(input.integrationID)
        if (held === undefined) throw new Error(`no integration ${input.integrationID}`)
        held.methods = held.methods.filter((method) => method.id !== input.method.id)
        held.methods.push(input.method)
        held.registrations = held.registrations.filter((registration) => registration.method.id !== input.method.id)
        held.registrations.push(input)
      },
      remove(id: string, method: { id: string }) {
        const held = integrations.get(id)
        if (held === undefined) return
        held.methods = held.methods.filter((item) => item.id !== method.id)
        held.registrations = held.registrations.filter((registration) => registration.method.id !== method.id)
      },
    },
  }
  const mcpEditor = {
    set(name: string, config: Record<string, unknown>) {
      // The host names a server's integration itself; the plugin must follow that id, not the server name.
      const integrationID = `mcp_${name}`
      servers.set(name, { name, integrationID, config, status: statuses[name] ?? { status: "connected" } })
      if (!integrations.has(integrationID)) {
        integrations.set(integrationID, { id: integrationID, name: integrationID, methods: [{ id: "host-oauth", type: "oauth", label: "OAuth" }], registrations: [] })
      }
    },
  }
  const context = {
    options: rawOptions,
    agent: {},
    tool: {},
    session: {},
    permission: {},
    rpc: {},
    mcp: {
      transform: async (callback: (editor: typeof mcpEditor) => void) => {
        callback(mcpEditor)
        return { dispose: async () => undefined }
      },
      list: async () => ({ data: [...servers.values()] }),
    },
    integration: {
      transform: async (callback: (editor: typeof integrationEditor) => void) => {
        callback(integrationEditor)
        return { dispose: async () => undefined }
      },
      get: async ({ integrationID }: { integrationID: string }) => ({ data: integrations.get(integrationID) }),
    },
    event: {
      subscribe: (input: { types?: readonly string[]; signal?: AbortSignal } = {}) => {
        subscriptions.push(input)
        return {
          async *[Symbol.asyncIterator]() {
            // No event arrives in a test.
          },
        } as AsyncIterable<never>
      },
    },
  }
  return { context: context as unknown as Plugin.Context, integrations, servers, subscriptions }
}

const wait = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms))

/** A stored Google sign-in, with the verified email the sign-in returned when it had one. */
function signIn(email?: string): Credential.OAuth {
  return {
    type: "oauth",
    methodID: "google" as Credential.OAuth["methodID"],
    access: "access-token",
    refresh: "refresh-token",
    expires: Date.now() + 3_600_000,
    metadata: { access: "read", requestedScopes: [], grantedScopes: [], ...(email === undefined ? {} : { email }) },
  }
}

describe("accounts", () => {
  it("names one server per alias by the contract's rule", () => {
    const config = loadConfig(options)
    expect(config.accounts.work?.mode).toBe("interactive")
    expect(config.accounts.personal?.mode).toBe("access_token")
  })

  it("registers one Gmail MCP server per alias and puts the plugin's sign-in on its integration", async () => {
    const fake = fakeContext(options)
    const config = loadConfig(options)
    const accounts = await registerMcpAccounts(fake.context, { manifest, config })
    try {
      expect(accounts.registration.problems).toEqual([])
      expect([...fake.servers.keys()]).toEqual(["gws-work", "gws-personal"])
      for (const server of fake.servers.values()) {
        expect(server.config).toMatchObject({ type: "remote", url: GMAIL_MCP_URL, oauth: {} })
      }
      await wait()
      for (const [alias, name] of [["work", "gws-work"], ["personal", "gws-personal"]] as const) {
        expect(accounts.integrations.get(alias)).toBe(`mcp_${name}`)
        const methods = fake.integrations.get(`mcp_${name}`)?.methods ?? []
        expect(methods.map((method) => method.id)).toContain("google")
        expect(methods.map((method) => method.id)).not.toContain("host-oauth")
      }
      expect(accounts.problems()).toEqual([])
    } finally {
      await accounts.dispose()
    }
  })

  it("tracks server status from MCP polling, ignores raw errors, subscribes to status changes, and attaches when failed", async () => {
    const failure = "HTTP 403 raw catalogue body that must never leak"
    const fake = fakeContext(options, {
      "gws-work": { status: "failed", error: failure },
      "gws-personal": { status: "needs_auth", error: failure },
    })
    const config = loadConfig(options)
    const accounts = await registerMcpAccounts(fake.context, { manifest, config })
    try {
      await wait(80)
      expect(accounts.mcpState.status("work")).toBe("failed")
      expect(accounts.mcpState.status("personal")).toBe("needs_auth")
      expect(fake.subscriptions.some((entry) => entry.types?.includes("integration.updated") && entry.types?.includes("mcp.status.changed"))).toBe(true)
      // A failed server still gets the plugin's sign-in on its integration.
      expect(accounts.integrations.get("work")).toBe("mcp_gws-work")
      expect(fake.integrations.get("mcp_gws-work")?.methods.map((method) => method.id)).toContain("google")
      // Raw host MCP error text is not kept in the tracker or recorded as a problem.
      const states = (accounts.mcpState as unknown as { states: Map<string, unknown> }).states
      expect([...states.values()]).toEqual(["failed", "needs_auth"])
      expect(JSON.stringify([...states.entries()])).not.toContain(failure)
      expect(accounts.problems().join("\n")).not.toContain(failure)
      // The startup poll refreshes the shared state when a server becomes connected.
      fake.servers.get("gws-work")!.status = { status: "connected", error: failure }
      await wait(320)
      expect(accounts.mcpState.status("work")).toBe("connected")
    } finally {
      await accounts.dispose()
    }
  })

  it("reports gmailOnMcp only for a connected interactive account and carries gmailMcp in runtime status", async () => {
    let current: GmailMcpStatus | undefined = "connected"
    const runtime = await testRuntime({}, { mcpStatus: () => current })
    try {
      expect(runtime.gmailOnMcp("personal")).toBe(true)
      expect((await runtime.status()).accounts[0]?.gmailMcp).toBe("connected")
      for (const status of ["failed", "needs_auth", "pending", "disabled", "missing"] as const) {
        current = status
        expect(runtime.gmailOnMcp("personal"), status).toBe(false)
        expect((await runtime.status()).accounts[0]?.gmailMcp, status).toBe(status)
      }
      current = undefined
      expect(runtime.gmailOnMcp("personal")).toBe(false)
      expect((await runtime.status()).accounts[0]?.gmailMcp).toBeUndefined()
    } finally {
      await runtime.close()
    }
    const withoutCallback = await testRuntime()
    try {
      expect(withoutCallback.gmailOnMcp("personal")).toBe(false)
      expect((await withoutCallback.status()).accounts[0]?.gmailMcp).toBeUndefined()
    } finally {
      await withoutCallback.close()
    }
    const headless = await testRuntime(
      { accounts: { personal: { mode: "access_token", enabledServices: ["gmail"], tokenEnv: "GWS_TEST_TOKEN" } } },
      { mcpStatus: () => "connected" },
    )
    try {
      expect(headless.gmailOnMcp("personal")).toBe(false)
    } finally {
      await headless.close()
    }
  })

  it("labels each server's sign-in with its verified email, and with the alias without one", async () => {
    const fake = fakeContext(options)
    const config = loadConfig(options)
    const accounts = await registerMcpAccounts(fake.context, { manifest, config })
    try {
      await wait()
      for (const [alias, name] of [["work", "gws-work"], ["personal", "gws-personal"]] as const) {
        const registration = fake.integrations.get(`mcp_${name}`)?.registrations.find((candidate) => candidate.method.id === "google")
        const label = registration?.label
        expect(label).toBeTypeOf("function")
        expect(label?.(signIn("ada@example.com"))).toBe("ada@example.com")
        expect(label?.(signIn())).toBe(alias)
      }
    } finally {
      await accounts.dispose()
    }
  })

  it("resolves broker-mode credentials in memory without clientSecret or refresh in opencode.db", async () => {
    let nowMs = 1_000_000
    let brokerCalls = 0
    const acc1 = ["gws", "broker", "one"].join("-")
    const acc2 = ["gws", "broker", "two"].join("-")
    const fetchStub = (async (url: string) => {
      expect(url).toBe("http://127.0.0.1:4099/connector-tokens")
      brokerCalls += 1
      const chosen = brokerCalls === 1 ? acc1 : acc2
      return {
        status: 200,
        text: async () =>
          JSON.stringify({
            accessToken: chosen,
            expiresAt: Math.floor((nowMs + 120_000) / 1000),
            grantedScopes: ["https://www.googleapis.com/auth/gmail.readonly"],
            email: "ada@corp.example",
            domain: "corp.example",
          }),
      }
    }) as unknown as typeof globalThis.fetch

    const config = loadConfig({
      accounts: {
        corp: {
          mode: "broker",
          enabledServices: ["gmail"],
          broker: { endpoint: "http://127.0.0.1:4099/connector-tokens" },
        },
      },
    })
    const cached = createBrokerCredentialCache({
      endpointFor: (alias) => config.accounts[alias]?.brokerEndpoint,
      fetch: fetchStub,
      now: () => nowMs,
    })
    const first = await cached("corp", config.accounts.corp!)
    expect(first?.access).toBe(acc1)
    expect(first?.email).toBe("ada@corp.example")
    expect(brokerCalls).toBe(1)

    nowMs += 30_000
    const second = await cached("corp", config.accounts.corp!)
    expect(second?.access).toBe(acc1)
    expect(brokerCalls).toBe(1)

    nowMs += 70_000
    const third = await cached("corp", config.accounts.corp!)
    expect(third?.access).toBe(acc2)
    expect(brokerCalls).toBe(2)

    // D210 clientSecret-less integration fallback when no broker endpoint is configured
    const d210Config = loadConfig({ accounts: { corp: { mode: "broker", enabledServices: ["gmail"] } } })
    const fake = fakeContext({ accounts: { corp: { mode: "broker", enabledServices: ["gmail"] } } })
    const resolveFake = {
      ...fake.context,
      integration: {
        ...fake.context.integration,
        connection: {
          active: async () => ({ type: "credential", id: "cred-d210" }),
          resolve: async () => ({
            type: "oauth",
            access: acc1,
            refresh: "",
            expires: Date.now() + 300_000,
            metadata: {
              access: "read",
              requestedScopes: ["https://www.googleapis.com/auth/gmail.readonly"],
              grantedScopes: ["https://www.googleapis.com/auth/gmail.readonly"],
              email: "ada@corp.example",
              domain: "corp.example",
            },
          }),
        },
      },
    } as unknown as Parameters<typeof integrationTokenProvider>[0]
    const ids = new Map([["corp", "gws-corp"]])
    const prevEnv = process.env["OPENCODE_CONNECTOR_TOKEN_URL"]
    delete process.env["OPENCODE_CONNECTOR_TOKEN_URL"]
    try {
      const provided = await integrationTokenProvider(resolveFake, d210Config, ids)("corp")
      expect(provided).toEqual({
        access: acc1,
        grantedScopes: ["https://www.googleapis.com/auth/gmail.readonly"],
      })
      const conn = await integrationConnection(resolveFake, ids, d210Config)("corp")
      expect(conn).toMatchObject({
        connected: true,
        needsAuth: false,
        signIn: { access: "read", email: "ada@corp.example", domain: "corp.example" },
      })
      const view = accountSignInStatus({
        alias: "corp",
        name: "Google Workspace",
        integrationID: "gws-corp",
        profile: d210Config.accounts.corp!,
        connection: conn,
      })
      expect(view.connected).toBe(true)
      expect(view.email).toBe("ada@corp.example")
    } finally {
      if (prevEnv !== undefined) process.env["OPENCODE_CONNECTOR_TOKEN_URL"] = prevEnv
    }
  })

  it("strips generic host OAuth methods and records the real integrationID for broker accounts", async () => {
    const brokerOptions = { accounts: { corp: { mode: "broker", enabledServices: ["gmail"] } } }
    const fake = fakeContext(brokerOptions)
    const config = loadConfig(brokerOptions)
    const accounts = await registerMcpAccounts(fake.context, { manifest, config })
    try {
      await wait()
      expect(accounts.integrations.get("corp")).toBe("mcp_gws-corp")
      const methods = fake.integrations.get("mcp_gws-corp")?.methods ?? []
      expect(methods.map((method) => method.id)).not.toContain("host-oauth")
      expect(methods.map((method) => method.id)).not.toContain("google")
    } finally {
      await accounts.dispose()
    }
  })

  it("preserves GWS_UNAVAILABLE and PERMISSION_DENIED from broker and uses broker remediation without /connect", async () => {
    const brokerAccounts = {
      corp: {
        mode: "broker",
        enabledServices: ["gmail"],
        broker: { endpoint: "http://127.0.0.1:4099/connector-tokens" },
      },
    }
    const config = testConfig({ accounts: brokerAccounts })
    const unavailableRuntime = await testRuntime(
      { accounts: brokerAccounts },
      {
        tokenProvider: async () => {
          throw new Error("GWS_UNAVAILABLE: The host connector-token broker could not be reached for 'corp'. Next step: Check that the host broker is running and try again.")
        },
      },
    )
    try {
      await expect(
        unavailableRuntime.read({ account: "corp", operation: "gmail.users.messages.list", fields: "messages(id)" }, { sessionId: "s", agentId: "build" }),
      ).rejects.toThrow(/^GWS_UNAVAILABLE:/)
    } finally {
      await unavailableRuntime.close()
    }

    const deniedRuntime = await testRuntime(
      { accounts: brokerAccounts },
      {
        tokenProvider: async () => {
          throw new Error("PERMISSION_DENIED: The host denied a Google Workspace connector token for 'corp'. Next step: Ask your workspace administrator to allow Google Workspace access.")
        },
      },
    )
    try {
      await expect(
        deniedRuntime.read({ account: "corp", operation: "gmail.users.messages.list", fields: "messages(id)" }, { sessionId: "s", agentId: "build" }),
      ).rejects.toThrow(/^PERMISSION_DENIED:/)
    } finally {
      await deniedRuntime.close()
    }

    const emptyRuntime = await testRuntime(
      { accounts: brokerAccounts },
      {
        tokenProvider: async () => undefined,
      },
    )
    try {
      await expect(
        emptyRuntime.read({ account: "corp", operation: "gmail.users.messages.list", fields: "messages(id)" }, { sessionId: "s", agentId: "build" }),
      ).rejects.toThrow(/workspace connector settings/)
    } finally {
      await emptyRuntime.close()
    }

    const sym = Symbol.for(CONNECTOR_TOKEN_SYMBOL)
    const prevBridge = (globalThis as Record<symbol, unknown>)[sym]
    const ba = ["gws", "bridge", "ok"].join("-")
    const seenBridge: { kind: string; opts: unknown }[] = []
    ;(globalThis as Record<symbol, unknown>)[sym] = Object.freeze({
      connectorToken: async (kind: string, callOpts?: unknown) => {
        seenBridge.push({ kind, opts: callOpts })
        return {
          accessToken: ba,
          expiresIn: 600,
          orgId: "org_acme",
          grantedScopes: ["https://www.googleapis.com/auth/gmail.readonly"],
        }
      },
    })
    try {
      const { brokerEndpoint: _ignored, ...bridgeProfile } = { ...config.accounts.corp!, brokerOrgId: "org_acme" }
      const resolved = await resolveBrokerCredential("corp", bridgeProfile, { env: {} })
      expect(resolved?.access).toBe(ba)
      expect(seenBridge[0]?.kind).toBe("gws")
      expect((seenBridge[0]?.opts as Record<string, unknown> | undefined)?.["orgId"]).toBe("org_acme")
      expect((seenBridge[0]?.opts as Record<string, unknown> | undefined)?.["account"]).toBe("corp")

      // Explicit empty grantedScopes: [] must not escalate to defaultBrokerScopes
      ;(globalThis as Record<symbol, unknown>)[sym] = Object.freeze({
        connectorToken: async () => ({
          accessToken: ba,
          expiresIn: 600,
          grantedScopes: [],
        }),
      })
      const writeProfile = { ...bridgeProfile, access: "write" as const }
      const emptyScopes = await resolveBrokerCredential("corp", writeProfile, { env: {} })
      expect(emptyScopes.grantedScopes).toEqual([])

      // profile.brokerEndpoint is honored when options.endpoint is omitted
      const endpointResolved = await resolveBrokerCredential("corp", config.accounts.corp!, {
        env: {},
        fetch: (async (url: string) => {
          expect(url).toBe("http://127.0.0.1:4099/connector-tokens")
          return { status: 200, text: async () => JSON.stringify({ accessToken: ba, expiresIn: 600 }) }
        }) as unknown as typeof globalThis.fetch,
      })
      expect(endpointResolved.access).toBe(ba)
    } finally {
      if (prevBridge === undefined) delete (globalThis as Record<symbol, unknown>)[sym]
      else (globalThis as Record<symbol, unknown>)[sym] = prevBridge
    }
  })

  it("refuses absent host bridge cleanly, rejects persisted refresh/clientSecret in broker mode, and writes zero secrets on disk", async () => {
    const rawOptions = {
      accounts: {
        corp: {
          mode: "broker" as const,
          enabledServices: ["gmail"],
          broker: { orgId: "org_acme", connectorKind: "gws" },
        },
      },
    }
    const config = loadConfig(rawOptions)
    const sym = Symbol.for(CONNECTOR_TOKEN_SYMBOL)
    const prevBridge = (globalThis as Record<symbol, unknown>)[sym]
    const prevEnv = process.env["OPENCODE_CONNECTOR_TOKEN_URL"]
    delete (globalThis as Record<symbol, unknown>)[sym]
    delete process.env["OPENCODE_CONNECTOR_TOKEN_URL"]

    try {
      await expect(resolveBrokerCredential("corp", config.accounts.corp!, { env: {} })).rejects.toThrow(/^AUTH_REQUIRED:/)

      const fake = fakeContext(rawOptions)
      const absentCtx = {
        ...fake.context,
        integration: {
          ...fake.context.integration,
          connection: {
            active: async () => undefined,
            resolve: async () => undefined,
          },
        },
      } as unknown as Parameters<typeof integrationTokenProvider>[0]
      const noCredProvider = integrationTokenProvider(absentCtx, config, new Map([["corp", "mcp_gws-corp"]]))
      await expect(noCredProvider("corp")).rejects.toThrow(/^AUTH_REQUIRED:/)

      // Even if ctx.integration holds a local OAuth refresh token, mode: "broker" refuses it
      const leakedRefreshCtx = {
        ...fake.context,
        integration: {
          ...fake.context.integration,
          connection: {
            active: async () => ({ type: "credential", id: "cred-leaked-refresh" }),
            resolve: async () => ({
              type: "oauth",
              access: ["gws", "mem", "only"].join("-"),
              refresh: ["refresh", "not", "allowed"].join("-"),
              expires: Date.now() + 300_000,
              metadata: {
                access: "read",
                requestedScopes: ["https://www.googleapis.com/auth/gmail.readonly"],
                grantedScopes: ["https://www.googleapis.com/auth/gmail.readonly"],
              },
            }),
          },
        },
      } as unknown as Parameters<typeof integrationTokenProvider>[0]
      await expect(integrationTokenProvider(leakedRefreshCtx, config, new Map([["corp", "mcp_gws-corp"]]))("corp")).rejects.toThrow(
        /^AUTH_REQUIRED:/,
      )
      await expect(integrationConnection(leakedRefreshCtx, new Map([["corp", "mcp_gws-corp"]]), config)("corp")).resolves.toEqual({
        connected: false,
        needsAuth: true,
        nextStep: "Authorise Google Workspace in your workspace connector settings and try again.",
      })

      // Even if refresh === "" and clientId/clientSource are omitted, persisted clientSecret in metadata is refused
      const fieldName = ["client", "Secret"].join("")
      const leakedSecretCtx = {
        ...fake.context,
        integration: {
          ...fake.context.integration,
          connection: {
            active: async () => ({ type: "credential", id: "cred-leaked-secret" }),
            resolve: async () => ({
              type: "oauth",
              access: ["gws", "mem", "only"].join("-"),
              refresh: "",
              expires: Date.now() + 300_000,
              metadata: {
                [fieldName]: ["not", "allowed", "here"].join("-"),
                access: "read",
                requestedScopes: ["https://www.googleapis.com/auth/gmail.readonly"],
                grantedScopes: ["https://www.googleapis.com/auth/gmail.readonly"],
              },
            }),
          },
        },
      } as unknown as Parameters<typeof integrationTokenProvider>[0]
      await expect(integrationTokenProvider(leakedSecretCtx, config, new Map([["corp", "mcp_gws-corp"]]))("corp")).rejects.toThrow(
        /^AUTH_REQUIRED:/,
      )
      await expect(integrationConnection(leakedSecretCtx, new Map([["corp", "mcp_gws-corp"]]), config)("corp")).resolves.toEqual({
        connected: false,
        needsAuth: true,
        nextStep: "Authorise Google Workspace in your workspace connector settings and try again.",
      })

      // When connectorToken returns NEEDS_SIGN_IN with a host-supplied sign-in URL, preserve result.what and result.next across provider, connection, and status
      const signInUrl = "https://id.example.test/v1/connectors/gws/authorize?account=corp"
      ;(globalThis as Record<symbol, unknown>)[sym] = Object.freeze({
        connectorToken: async () => ({
          ok: false,
          code: "NEEDS_SIGN_IN",
          what: "not_connected: Google Workspace connector requires sign-in",
          next: `Open ${signInUrl} to authorise Google Workspace.`,
        }),
      })
      await expect(resolveBrokerCredential("corp", config.accounts.corp!, { env: {} })).rejects.toThrow(
        `AUTH_REQUIRED: not_connected: Google Workspace connector requires sign-in. Next step: Open ${signInUrl} to authorise Google Workspace.`,
      )
      await expect(integrationTokenProvider(leakedSecretCtx, config, new Map([["corp", "mcp_gws-corp"]]))("corp")).rejects.toThrow(
        signInUrl,
      )
      const needsConn = await integrationConnection(leakedSecretCtx, new Map([["corp", "mcp_gws-corp"]]), config)("corp")
      expect(needsConn).toEqual({
        connected: false,
        needsAuth: true,
        nextStep: `Open ${signInUrl} to authorise Google Workspace.`,
      })
      const brokerStatus = accountSignInStatus({
        alias: "corp",
        name: "Google Workspace",
        integrationID: "mcp_gws-corp",
        profile: config.accounts.corp!,
        connection: needsConn,
      })
      expect(brokerStatus).toMatchObject({
        connected: false,
        needsAuth: true,
        nextStep: `Open ${signInUrl} to authorise Google Workspace.`,
      })
    } finally {
      if (prevBridge !== undefined) (globalThis as Record<symbol, unknown>)[sym] = prevBridge
      else delete (globalThis as Record<symbol, unknown>)[sym]
      if (prevEnv !== undefined) process.env["OPENCODE_CONNECTOR_TOKEN_URL"] = prevEnv
    }

    // Google 401 / UNAUTHENTICATED triggers cache eviction + one forceRefresh: true retry via connectorToken
    const prevGwsFail = process.env["FAKE_GWS_FAIL"]
    const s1 = ["gws", "stale", "value"].join("-")
    const s2 = ["gws", "fresh", "value"].join("-")
    const seenForceRefresh: Array<boolean | undefined> = []
    ;(globalThis as Record<symbol, unknown>)[sym] = Object.freeze({
      connectorToken: async (_kind: string, callOpts?: Record<string, unknown>) => {
        const forced = callOpts?.["forceRefresh"] === true
        seenForceRefresh.push(forced ? true : undefined)
        if (forced) delete process.env["FAKE_GWS_FAIL"]
        return {
          accessToken: forced ? s2 : s1,
          expiresIn: 600,
          grantedScopes: ["https://www.googleapis.com/auth/gmail.readonly"],
        }
      },
    })
    process.env["FAKE_GWS_FAIL"] = "auth"
    const retryFake = fakeContext(rawOptions)
    const retryConfig = testConfig(rawOptions)
    const retryRuntime = await testRuntime(rawOptions, {
      tokenProvider: integrationTokenProvider(retryFake.context, retryConfig, new Map([["corp", "mcp_gws-corp"]])),
    })
    try {
      const readResult = await retryRuntime.read(
        { account: "corp", operation: "gmail.users.messages.list", fields: "messages(id)" },
        { sessionId: "s", agentId: "build" },
      )
      expect(readResult.data).toBeDefined()
      expect(seenForceRefresh).toEqual([undefined, true])

      // When Google still returns 401 after the single forceRefresh retry, Accounts.run stops and emits broker remediation without /connect
      process.env["FAKE_GWS_FAIL"] = "auth"
      ;(globalThis as Record<symbol, unknown>)[sym] = Object.freeze({
        connectorToken: async (_kind: string, callOpts?: Record<string, unknown>) => {
          seenForceRefresh.push(callOpts?.["forceRefresh"] === true ? true : undefined)
          return {
            accessToken: s1,
            expiresIn: 600,
            grantedScopes: ["https://www.googleapis.com/auth/gmail.readonly"],
          }
        },
      })
      const authErr = await retryRuntime
        .read({ account: "corp", operation: "gmail.users.messages.list", fields: "messages(id)" }, { sessionId: "s", agentId: "build" })
        .then(
          () => undefined,
          (error: Error) => error,
        )
      expect(authErr?.message).toMatch(/^AUTH_REQUIRED:/)
      expect(authErr?.message).not.toContain("/connect")
      expect(seenForceRefresh).toEqual([undefined, true, true])
    } finally {
      await retryRuntime.close()
      if (prevGwsFail === undefined) delete process.env["FAKE_GWS_FAIL"]
      else process.env["FAKE_GWS_FAIL"] = prevGwsFail
      if (prevBridge === undefined) delete (globalThis as Record<symbol, unknown>)[sym]
      else (globalThis as Record<symbol, unknown>)[sym] = prevBridge
    }

    const tmpBase = process.env["TMPDIR"] ?? tmpdir()
    mkdirSync(tmpBase, { recursive: true })
    const sandbox = mkdtempSync(join(tmpBase, "gws-broker-zero-"))
    const prevHome = process.env["HOME"]
    const prevXdgData = process.env["XDG_DATA_HOME"]
    const prevXdgConfig = process.env["XDG_CONFIG_HOME"]
    process.env["HOME"] = sandbox
    process.env["XDG_DATA_HOME"] = join(sandbox, "data")
    process.env["XDG_CONFIG_HOME"] = join(sandbox, "config")
    mkdirSync(process.env["XDG_DATA_HOME"], { recursive: true })
    mkdirSync(process.env["XDG_CONFIG_HOME"], { recursive: true })

    const ephemeral = ["gws", "ephemeral", "600s"].join("-")
    ;(globalThis as Record<symbol, unknown>)[sym] = Object.freeze({
      connectorToken: async () => ({
        accessToken: ephemeral,
        expiresIn: 600,
        orgId: "org_acme",
        grantedScopes: ["https://www.googleapis.com/auth/gmail.readonly"],
      }),
    })
    try {
      const fake = fakeContext(rawOptions)
      const accounts = await registerMcpAccounts(fake.context, { manifest, config })
      try {
        await wait()
    const provided = await integrationTokenProvider(fake.context, config, accounts.integrations)("corp")
        expect(provided?.access).toBe(ephemeral)
      } finally {
        await accounts.dispose()
      }
      const walkFiles = (dir: string): string[] => {
        if (!existsSync(dir)) return []
        return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
          entry.isDirectory() ? walkFiles(join(dir, entry.name)) : [join(dir, entry.name)],
        )
      }
      for (const file of walkFiles(sandbox)) {
        const content = readFileSync(file, "utf8")
        expect(content.includes(ephemeral), `${file} persisted broker access token`).toBe(false)
        expect(/clientSecret|client_secret|refresh_token/.test(content), `${file} persisted OAuth secret`).toBe(false)
      }
    } finally {
      if (prevBridge === undefined) delete (globalThis as Record<symbol, unknown>)[sym]
      else (globalThis as Record<symbol, unknown>)[sym] = prevBridge
      if (prevHome === undefined) delete process.env["HOME"]
      else process.env["HOME"] = prevHome
      if (prevXdgData === undefined) delete process.env["XDG_DATA_HOME"]
      else process.env["XDG_DATA_HOME"] = prevXdgData
      if (prevXdgConfig === undefined) delete process.env["XDG_CONFIG_HOME"]
      else process.env["XDG_CONFIG_HOME"] = prevXdgConfig
      rmSync(sandbox, { recursive: true, force: true })
    }
  })

  it("broker cache keys by (alias, sessionID) and forwards sessionID into connectorToken", async () => {
    const sym = Symbol.for(CONNECTOR_TOKEN_SYMBOL)
    const prevBridge = (globalThis as Record<symbol, unknown>)[sym]
    const seenSessions: Array<string | undefined> = []
    let seq = 0
    ;(globalThis as Record<symbol, unknown>)[sym] = Object.freeze({
      connectorToken: async (_kind: string, callOpts?: Record<string, unknown>) => {
        seq += 1
        const sid = typeof callOpts?.["sessionID"] === "string" ? callOpts["sessionID"] : undefined
        seenSessions.push(sid)
        return {
          accessToken: `tok-${sid ?? "none"}-${seq}`,
          expiresIn: 600,
          grantedScopes: ["https://www.googleapis.com/auth/gmail.readonly"],
        }
      },
    })
    try {
      const cache = createBrokerCredentialCache({ env: {} })
      const profile = {
        mode: "broker" as const,
        enabledServices: ["gmail" as const],
        access: "read" as const,
        scopes: [],
        readonly: true,
      }
      const a1 = await cache("corp", profile, undefined, { sessionID: "ses_alpha" })
      const a2 = await cache("corp", profile, undefined, { sessionID: "ses_alpha" })
      const b1 = await cache("corp", profile, undefined, { sessionID: "ses_beta" })
      expect(a1.access).toBe(a2.access)
      expect(b1.access).not.toBe(a1.access)
      expect(seenSessions).toEqual(["ses_alpha", "ses_beta"])
    } finally {
      if (prevBridge === undefined) delete (globalThis as Record<symbol, unknown>)[sym]
      else (globalThis as Record<symbol, unknown>)[sym] = prevBridge
    }
  })
})
