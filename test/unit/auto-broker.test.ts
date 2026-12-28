import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createAccountTelemetry } from "@we-the-rebel-alliance/plugin-contract/accounts"
import {
  CONNECTOR_TOKEN_URL_ENV,
  DEFAULT_CONNECTOR_TOKEN_SYMBOL,
  DEFAULT_RESOURCE_TOKEN_SYMBOL,
} from "@we-the-rebel-alliance/plugin-contract/credentials"
import { describe, expect, it } from "vitest"
import { statusHandler } from "../../src/handlers/status.js"
import plugin from "../../src/index.js"
import { manifest, packageVersion } from "../../src/manifest.js"
import { hasHostBroker } from "../../src/provider/auth/broker-detect.js"
import { loadConfig, resolveDynamicProfile } from "../../src/provider/domain/config.js"
import { createSkillsSync } from "../../src/skills-sync.js"

function withSymbol<T>(name: string, value: unknown, fn: () => T): T {
  const store = globalThis as unknown as Record<symbol, unknown>
  const sym = Symbol.for(name)
  const previous = store[sym]
  store[sym] = value
  try {
    return fn()
  } finally {
    if (previous === undefined) delete store[sym]
    else store[sym] = previous
  }
}

function withConnectorSymbol<T>(fn: () => T): T {
  return withSymbol(
    DEFAULT_CONNECTOR_TOKEN_SYMBOL,
    async () => ({ ok: false, code: "NEEDS_SIGN_IN", what: "Not connected", next: "Connect Google Workspace in Settings." }),
    fn,
  )
}

describe("automatic host connector-token mode", () => {
  it("detects bridge symbols and trimmed connector-token env URLs", () => {
    expect(hasHostBroker(undefined, {})).toBe(false)
    expect(hasHostBroker("   ", {})).toBe(false)
    expect(hasHostBroker("   ", { [CONNECTOR_TOKEN_URL_ENV]: "   " })).toBe(false)
    expect(hasHostBroker(undefined, { [CONNECTOR_TOKEN_URL_ENV]: "https://broker.example/token" })).toBe(true)
    expect(hasHostBroker("   ", { [CONNECTOR_TOKEN_URL_ENV]: "https://broker.example/token" })).toBe(true)

    withSymbol(DEFAULT_CONNECTOR_TOKEN_SYMBOL, { connectorToken: async () => ({ ok: false }) }, () => {
      expect(hasHostBroker(undefined, {})).toBe(true)
    })
    withSymbol(DEFAULT_CONNECTOR_TOKEN_SYMBOL, { token: async () => ({ ok: false }) }, () => {
      expect(hasHostBroker(undefined, {})).toBe(true)
    })
    withSymbol(DEFAULT_CONNECTOR_TOKEN_SYMBOL, { other: async () => ({ ok: false }) }, () => {
      expect(hasHostBroker(undefined, {})).toBe(false)
    })
    withSymbol(DEFAULT_RESOURCE_TOKEN_SYMBOL, { connectorToken: async () => ({ ok: false }) }, () => {
      expect(hasHostBroker(undefined, {})).toBe(true)
    })
    withSymbol(DEFAULT_RESOURCE_TOKEN_SYMBOL, async () => ({ ok: false }), () => {
      expect(hasHostBroker(undefined, {})).toBe(false)
    })
  })

  it("stays interactive when no host bridge exists", () => {
    const config = loadConfig({}, {})
    expect(config.accounts.default?.mode).toBe("interactive")
    expect(config.accounts.default?.autoBroker).toBeUndefined()
  })

  it("selects read-only broker mode without orgId when a host bridge exists and no client, redirect or mode is configured", () => {
    withConnectorSymbol(() => {
      const config = loadConfig({}, {})
      expect(config.accounts.default?.mode).toBe("broker")
      expect(config.accounts.default?.autoBroker).toBe(true)
      expect(config.accounts.default?.access).toBe("read")
      expect(config.accounts.default?.brokerOrgId).toBeUndefined()

      const named = loadConfig({ accounts: { work: {} } }, {})
      expect(named.accounts.work?.mode).toBe("broker")
      expect(named.accounts.work?.autoBroker).toBe(true)

      const withEndpoint = loadConfig({ connectorTokenEndpoint: "https://broker.example/token" }, {})
      expect(withEndpoint.accounts.default?.mode).toBe("broker")
      expect(withEndpoint.accounts.default?.autoBroker).toBe(true)
      expect(withEndpoint.accounts.default?.brokerEndpoint).toBe("https://broker.example/token")
      expect(named.accounts.work?.access).toBe("read")
      expect(named.accounts.work?.brokerOrgId).toBeUndefined()

      const dynamic = resolveDynamicProfile("a0123456789ab", {}, config, {})
      expect(dynamic.mode).toBe("broker")
      expect(dynamic.autoBroker).toBe(true)
      expect(dynamic.access).toBe("read")
      expect(dynamic.brokerOrgId).toBeUndefined()

      // Explicit undefined fields do not opt out of auto-broker mode in either loadConfig or resolveDynamicProfile.
      const withUndefined = resolveDynamicProfile("a0123456789ac", { oauthClient: undefined, mode: undefined, broker: undefined }, { redirect: {} }, {})
      expect(withUndefined.mode).toBe("broker")
      expect(withUndefined.autoBroker).toBe(true)

      const loadedUndefined = loadConfig({ accounts: { work: { oauthClient: undefined, mode: undefined, broker: undefined } } }, {})
      expect(loadedUndefined.accounts.work?.mode).toBe("broker")
      expect(loadedUndefined.accounts.work?.autoBroker).toBe(true)

      // Empty oauth: {} has no redirect configured, matching resolveDynamicProfile().
      const loadedEmptyOauth = loadConfig({ oauth: {} }, {})
      expect(loadedEmptyOauth.accounts.default?.mode).toBe("broker")
      expect(loadedEmptyOauth.accounts.default?.autoBroker).toBe(true)

      // Per-account empty oauth: {} opts out of auto-broker in both loadConfig and resolveDynamicProfile.
      const loadedPerAccountEmptyOauth = loadConfig({ accounts: { work: { oauth: {} } } }, {})
      expect(loadedPerAccountEmptyOauth.accounts.work?.mode).toBe("interactive")
      expect(loadedPerAccountEmptyOauth.accounts.work?.autoBroker).toBeUndefined()
      const dynamicPerAccountEmptyOauth = resolveDynamicProfile("a0123456789af", { oauth: {} }, { redirect: {} }, {})
      expect(dynamicPerAccountEmptyOauth.mode).toBe("interactive")
      expect(dynamicPerAccountEmptyOauth.autoBroker).toBeUndefined()

      // Own "__proto__" keys from JSON.parse stay own properties and are rejected by strictObject.
      const protoPayload = JSON.parse('{"__proto__": {"polluted": true}}') as Record<string, unknown>
      expect(() => loadConfig({ accounts: { work: protoPayload } }, {})).toThrow()
      expect(() => resolveDynamicProfile("a0123456789ae", protoPayload, { redirect: {} }, {})).toThrow()

      // Both loadConfig and resolveDynamicProfile reject { broker: ... } without mode: "broker".
      expect(() => loadConfig({ accounts: { work: { broker: { orgId: "org_1" } } } }, {})).toThrow()
      expect(() => resolveDynamicProfile("a0123456789ad", { broker: { orgId: "org_1" } }, { redirect: {} }, {})).toThrow()
    })
  })

  it("respects explicit mode, oauthClient, or top-level/per-account redirect config even when a host bridge exists", () => {
    withConnectorSymbol(() => {
      const client = { clientId: "123-abc.apps.googleusercontent.com", clientSecret: ["placeholder", "value", "1"].join("-") }
      const withTopClient = loadConfig({ oauthClient: client }, {})
      expect(withTopClient.accounts.default?.mode).toBe("interactive")
      expect(withTopClient.accounts.default?.autoBroker).toBeUndefined()

      const withTopRedirect = loadConfig({ redirectUri: "https://host.example/return", callbackPort: 4321 }, {})
      expect(withTopRedirect.accounts.default?.mode).toBe("interactive")
      expect(withTopRedirect.accounts.default?.autoBroker).toBeUndefined()

      const withEnvRedirect = loadConfig({}, { GWS_OAUTH_REDIRECT_URI: "https://host.example/return", GWS_OAUTH_CALLBACK_PORT: "4321" })
      expect(withEnvRedirect.accounts.default?.mode).toBe("interactive")
      expect(withEnvRedirect.accounts.default?.autoBroker).toBeUndefined()

      const withExplicitMode = loadConfig({ accounts: { work: { mode: "interactive" } } }, {})
      expect(withExplicitMode.accounts.work?.mode).toBe("interactive")
      expect(withExplicitMode.accounts.work?.autoBroker).toBeUndefined()

      const withAccountClient = loadConfig({ accounts: { work: { oauthClient: client } } }, {})
      expect(withAccountClient.accounts.work?.mode).toBe("interactive")
      expect(withAccountClient.accounts.work?.autoBroker).toBeUndefined()

      const withRedirect = loadConfig({ accounts: { work: { redirectUri: "https://host.example/return", callbackPort: 4321 } } }, {})
      expect(withRedirect.accounts.work?.mode).toBe("interactive")
      expect(withRedirect.accounts.work?.autoBroker).toBeUndefined()

      const withNestedOauth = loadConfig({ accounts: { work: { oauth: { redirectUri: "https://host.example/return", callbackPort: 4321 } } } }, {})
      expect(withNestedOauth.accounts.work?.mode).toBe("interactive")
      expect(withNestedOauth.accounts.work?.autoBroker).toBeUndefined()

      const withExplicitBroker = loadConfig({ accounts: { work: { mode: "broker" } } }, {})
      expect(withExplicitBroker.accounts.work?.mode).toBe("broker")
      expect(withExplicitBroker.accounts.work?.autoBroker).toBeUndefined()

      const dynamicWithClient = resolveDynamicProfile("a0123456789ab", { oauthClient: client }, { redirect: {} }, {})
      expect(dynamicWithClient.mode).toBe("interactive")
      expect(dynamicWithClient.autoBroker).toBeUndefined()

      const dynamicWithRedirect = resolveDynamicProfile(
        "a0123456789ab",
        {},
        { redirect: { redirectUri: "https://host.example/return", callbackPort: 4321 } },
        {},
      )
      expect(dynamicWithRedirect.mode).toBe("interactive")
      expect(dynamicWithRedirect.autoBroker).toBeUndefined()

      const dynamicWithEnvRedirect = resolveDynamicProfile(
        "a0123456789ab",
        {},
        { redirect: {} },
        { GWS_OAUTH_REDIRECT_URI: "https://host.example/return", GWS_OAUTH_CALLBACK_PORT: "4321" },
      )
      expect(dynamicWithEnvRedirect.mode).toBe("interactive")
      expect(dynamicWithEnvRedirect.autoBroker).toBeUndefined()
    })
  })
})

describe("auto-broker status reporting", () => {
  it("redacts and caps broker nextStep, ignores brokerError for sign-in nextStep, and notifies onAccountStates", async () => {
    const seen: boolean[] = []
    const leakyNext = `Connect Google Workspace at https://auth.example/start?code=secret123 Bearer tok_abc ${"x".repeat(200)}`
    const handler = statusHandler({
      manifest,
      version: packageVersion,
      state: { hostVersion: "2.6.7", accountProblems: [] },
      runtimeStatus: async () => ({
        auditDegraded: false,
        version: packageVersion,
        binary: { path: "", version: "" },
        services: ["gmail"],
        accounts: [
          {
            alias: "default",
            mode: "broker",
            services: ["gmail"],
            connected: false,
            needsAuth: true,
            nextStep: leakyNext,
            integrationID: "gws",
          },
        ],
      }),
      accountTelemetry: createAccountTelemetry(manifest, { version: packageVersion }),
      onAccountStates: (states) => {
        seen.push(states.some((item) => item.state === "ready"))
      },
    })

    const out = (await handler.run({}, {
      sessionID: "s-auto",
      traceparent: "00-00000000000000000000000000000001-0000000000000001-01",
      unguardedAgents: async () => ({ ok: true as const, agents: [] }),
    } as unknown as Parameters<typeof handler.run>[1])) as { state: string; nextStep: string | null; accounts: { state: string }[] }
    expect(seen).toEqual([false])
    expect(out.accounts[0]?.state).toBe("needs_sign_in")
    expect(out.state).toBe("needs_sign_in")
    expect(out.nextStep).not.toBeNull()
    expect(out.nextStep!.length).toBeLessThanOrEqual(160)
    expect(out.nextStep).not.toContain("secret123")
    expect(out.nextStep).not.toContain("tok_abc")

    // brokerError accounts stay in error state rather than supplying a sign-in nextStep.
    const errHandler = statusHandler({
      manifest,
      version: packageVersion,
      state: { hostVersion: "2.6.7", accountProblems: [] },
      runtimeStatus: async () => ({
        auditDegraded: false,
        version: packageVersion,
        binary: { path: "", version: "" },
        services: ["gmail"],
        accounts: [
          {
            alias: "a",
            mode: "broker",
            services: ["gmail"],
            connected: false,
            brokerError: true,
            nextStep: "Temporary broker failure.",
            integrationID: "gws-a",
          },
          {
            alias: "b",
            mode: "broker",
            services: ["gmail"],
            connected: false,
            needsAuth: true,
            nextStep: "Connect Google Workspace in Settings.",
            integrationID: "gws-b",
          },
        ],
      }),
      accountTelemetry: createAccountTelemetry(manifest, { version: packageVersion }),
    })
    const errOut = (await errHandler.run({}, {
      sessionID: "s-auto",
      traceparent: "00-00000000000000000000000000000002-0000000000000001-01",
      unguardedAgents: async () => ({ ok: true as const, agents: [] }),
    } as unknown as Parameters<typeof errHandler.run>[1])) as { state: string; nextStep: string | null }
    expect(errOut.state).toBe("error")
    expect(errOut.nextStep).not.toContain("Connect Google Workspace")

    // Whitespace-only broker nextStep falls through to a later waiting account's valid nextStep,
    // and throwing observers do not fail status.
    const blankHandler = statusHandler({
      manifest,
      version: packageVersion,
      state: { hostVersion: "2.6.7", accountProblems: [] },
      runtimeStatus: async () => ({
        auditDegraded: false,
        version: packageVersion,
        binary: { path: "", version: "" },
        services: ["gmail"],
        accounts: [
          {
            alias: "first",
            mode: "broker",
            services: ["gmail"],
            connected: false,
            needsAuth: true,
            nextStep: "   ",
            integrationID: "gws-first",
          },
          {
            alias: "second",
            mode: "broker",
            services: ["gmail"],
            connected: false,
            needsAuth: true,
            nextStep: "Connect Google Workspace in Settings.",
            integrationID: "gws-second",
          },
        ],
      }),
      accountTelemetry: createAccountTelemetry(manifest, { version: packageVersion }),
      onAccountStates: () => {
        throw new Error("observer boom")
      },
    })
    const blankOut = (await blankHandler.run({}, {
      sessionID: "s-auto",
      traceparent: "00-00000000000000000000000000000003-0000000000000001-01",
      unguardedAgents: async () => ({ ok: true as const, agents: [] }),
    } as unknown as Parameters<typeof blankHandler.run>[1])) as { state: string; nextStep: string | null }
    expect(blankOut.state).toBe("needs_sign_in")
    expect(blankOut.nextStep).toBe("Connect Google Workspace in Settings.")
  })

  it("awaits async onAccountStates with sessionID before returning from status", async () => {
    const events: string[] = []
    const handler = statusHandler({
      manifest,
      version: packageVersion,
      state: { hostVersion: "2.6.7", accountProblems: [] },
      runtimeStatus: async () => ({
        auditDegraded: false,
        version: packageVersion,
        binary: { path: "", version: "" },
        services: ["gmail"],
        accounts: [
          {
            alias: "default",
            mode: "broker",
            services: ["gmail"],
            connected: true,
            email: "alice@example.test",
            integrationID: "gws",
          },
        ],
      }),
      accountTelemetry: createAccountTelemetry(manifest, { version: packageVersion }),
      onAccountStates: async (_states, sessionID) => {
        await Promise.resolve()
        events.push(`applied:${sessionID ?? "none"}`)
      },
    })
    await handler.run({}, {
      sessionID: "s-session-scoped",
      traceparent: "00-00000000000000000000000000000004-0000000000000001-01",
      unguardedAgents: async () => ({ ok: true as const, agents: [] }),
    } as unknown as Parameters<typeof handler.run>[1])
    events.push("returned")
    expect(events).toEqual(["applied:s-session-scoped", "returned"])
  })

  it("applies status snapshots without re-probing and preserves surfaces across broker errors", async () => {
    let probes = 0
    const calls: boolean[] = []
    let resolveSlowProbe: ((value: readonly { readonly state: "ready" | "needs_sign_in" | "error" }[]) => void) | undefined
    const sync = createSkillsSync({
      initialConnected: false,
      fetchStatuses: () => {
        probes += 1
        return new Promise((resolve) => {
          resolveSlowProbe = resolve
        })
      },
      setConnected: async (connected) => {
        calls.push(connected)
      },
    })

    // Steady-state disconnected snapshot is a no-op with zero probes.
    await sync.applyStatuses([{ state: "needs_sign_in" }])
    expect(calls).toEqual([])
    expect(probes).toBe(0)

    // Connected snapshot activates immediately without probing.
    await sync.applyStatuses([{ state: "ready" }])
    expect(calls).toEqual([true])
    expect(probes).toBe(0)

    // Broker error preserves active surfaces instead of tearing them down.
    await sync.applyStatuses([{ state: "error" }])
    expect(calls).toEqual([true])

    // A slow stale sync() started earlier cannot clobber a newer applyStatuses() snapshot.
    sync.sync()
    expect(probes).toBe(1)
    await sync.applyStatuses([{ state: "ready" }])
    resolveSlowProbe?.([{ state: "needs_sign_in" }])
    await Promise.resolve()
    await Promise.resolve()
    expect(calls).toEqual([true, true])

    // Explicit disconnect tears down immediately.
    await sync.applyStatuses([{ state: "needs_sign_in" }])
    expect(calls).toEqual([true, true, false])
    sync.dispose()
  })

  it("does not lose sync when a superseding applyStatuses matches old lastConnected while setConnected is in flight, and retries rejections", async () => {
    const calls: boolean[] = []
    let releaseFirst!: () => void
    let failNext = false
    const sync = createSkillsSync({
      initialConnected: false,
      fetchStatuses: async () => [{ state: "ready" }],
      setConnected: async (connected) => {
        calls.push(connected)
        if (calls.length === 1) {
          await new Promise<void>((resolve) => {
            releaseFirst = resolve
          })
          return
        }
        if (failNext) {
          failNext = false
          throw new Error("transient setConnected failure")
        }
      },
    })

    // Start connecting (setConnected(true) still in flight), then immediately observe disconnected.
    const first = sync.applyStatuses([{ state: "ready" }])
    const second = sync.applyStatuses([{ state: "needs_sign_in" }])
    releaseFirst()
    await Promise.all([first, second])
    expect(calls).toEqual([true, false])

    // A rejected transition sets pendingRetry so the next identical snapshot retries.
    failNext = true
    await sync.applyStatuses([{ state: "ready" }])
    await sync.applyStatuses([{ state: "ready" }])
    expect(calls).toEqual([true, false, true, true])
    sync.dispose()
  })

  it("wires native connected gating, multi-session teardown protection and gate-exit retries through setup()", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gws-auto-broker-setup-"))
    const sym = Symbol.for(DEFAULT_CONNECTOR_TOKEN_SYMBOL)
    const store = globalThis as unknown as Record<symbol, unknown>
    const previous = store[sym]
    const sessionStates = new Map<string, "ready" | "needs_sign_in" | "error">()
    store[sym] = async (_kind: string, req?: { readonly sessionID?: string }) => {
      const state = req?.sessionID ? (sessionStates.get(req.sessionID) ?? "needs_sign_in") : "needs_sign_in"
      if (state === "ready") {
        return {
          accessToken: ["broker", "placeholder", "1"].join("-"),
          expiresAt: Date.now() + 5_000,
          scopes: ["https://www.googleapis.com/auth/gmail.readonly"],
          email: "alice@example.test",
        }
      }
      if (state === "error") {
        throw Object.assign(new Error("UNAVAILABLE: temporary outage"), { code: "UNAVAILABLE" })
      }
      throw Object.assign(new Error("NEEDS_SIGN_IN: Connect Google Workspace in Settings."), { code: "NEEDS_SIGN_IN" })
    }
    try {
      const storage = new Map<string, unknown>()
      const originalTool = { transform: async () => ({ dispose: async () => undefined }) }
      const skillCalls: string[] = []
      const ctx = {
        app: { version: "2.6.7" },
        location: { directory: dir },
        options: {},
        tool: originalTool,
        storage: {
          get: async (key: string) => storage.get(key),
          set: async (key: string, value: unknown) => {
            storage.set(key, value)
          },
          delete: async (key: string) => {
            storage.delete(key)
          },
          list: async (prefix = "") => [...storage.keys()].filter((key) => key.startsWith(prefix)),
        },
        skill: {
          transform: async (fn: (editor: { add: (skill: { id: string }) => void }) => void) => {
            const added: string[] = []
            fn({ add: (skill) => added.push(skill.id) })
            skillCalls.push(`add:${added.length}`)
            return {
              dispose: async () => {
                skillCalls.push("dispose")
              },
            }
          },
        },
        command: { transform: async () => ({ dispose: async () => undefined }) },
        agent: {
          list: async () => ({ data: [] }),
          transform: async () => ({ dispose: async () => undefined }),
          get: async () => ({ data: undefined }),
        },
        session: { get: async () => ({ data: undefined }) },
        permission: {
          assert: async () => undefined,
          hook: async () => ({ dispose: async () => undefined }),
        },
        rpc: { register: async () => ({ dispose: async () => undefined }) },
        mcp: { list: async () => ({ data: [] }) },
        integration: {
          get: async () => ({ data: { methods: [] } }),
          transform: async () => ({ dispose: async () => undefined }),
          connection: {
            active: async () => undefined,
            resolve: async () => undefined,
            status: async () => undefined,
          },
        },
      }

      const toolConnectedCalls: boolean[] = []
      let initialConnectedArg: boolean | undefined
      let blockToolActivation = false
      let capturedHandlers: Record<string, { run: (input: Record<string, unknown>, call: Record<string, unknown>) => Promise<unknown> }> | undefined

      const fakeRegister = async (
        _ctx: unknown,
        _manifest: unknown,
        handlers: Record<string, { run: (input: Record<string, unknown>, call: Record<string, unknown>) => Promise<unknown> }>,
        options: { connected?: boolean; getAccounts?: () => readonly unknown[] },
      ) => {
        capturedHandlers = handlers
        initialConnectedArg = options.connected
        return {
          dispose: async () => undefined,
          setConnected: async (connected: boolean) => {
            toolConnectedCalls.push(connected)
            if (connected && blockToolActivation) {
              throw new Error("host transient setConnected failure")
            }
          },
        }
      }

      const flush = async () => {
        for (let i = 0; i < 6; i += 1) await Promise.resolve()
        await new Promise((resolve) => setTimeout(resolve, 15))
      }

      const setup = plugin.setup as unknown as (context: unknown, hostRegister: unknown) => Promise<(() => Promise<void>) | undefined>
      const dispose = await setup(ctx, fakeRegister)
      try {
        // Cold start keeps tools unregistered without proxying ctx.tool.
        expect(initialConnectedArg).toBe(false)
        expect(ctx.tool).toBe(originalTool)
        const statusCall = (sessionID?: string) => ({
          sessionID,
          traceparent: "00-00000000000000000000000000000010-0000000000000001-01",
          unguardedAgents: async () => ({ ok: true as const, agents: [] }),
        })

        // Connect session s1 -> activates tools and skills.
        sessionStates.set("s1", "ready")
        await capturedHandlers!.status!.run({}, statusCall("s1"))
        expect(toolConnectedCalls.at(-1)).toBe(true)
        const countAfterS1 = toolConnectedCalls.length

        // Disconnected session s2, empty sessionID "", and unscoped status must NOT tear down s1.
        sessionStates.set("s2", "needs_sign_in")
        await capturedHandlers!.status!.run({}, statusCall("s2"))
        await capturedHandlers!.status!.run({}, statusCall(""))
        await capturedHandlers!.status!.run({}, statusCall(undefined))
        expect(toolConnectedCalls.length).toBe(countAfterS1)

        // Adding an unauthenticated interactive account while s1 is connected must NOT tear down s1's skills.
        const skillsBeforeAdd = skillCalls.length
        const addedLive = (await capturedHandlers!.accounts_add!.run(
          {
            profile: {
              mode: "interactive",
              oauthClient: { clientId: "123-abc.apps.googleusercontent.com", clientSecret: ["placeholder", "value", "8"].join("-") },
            },
          },
          { sessionID: "s1", traceparent: "00-00000000000000000000000000000013-0000000000000001-01" },
        )) as { alias: string }
        await flush()
        expect(skillCalls.slice(skillsBeforeAdd)).not.toContain("dispose")

        // Removing that interactive account while s1 is still connected preserves s1's tools and skills.
        await capturedHandlers!.accounts_remove!.run(
          { alias: addedLive.alias },
          { sessionID: "s1", traceparent: "00-00000000000000000000000000000014-0000000000000001-01" },
        )
        await flush()
        expect(skillCalls.slice(skillsBeforeAdd)).not.toContain("dispose")
        expect(toolConnectedCalls.at(-1)).toBe(true)

        // Disconnecting s1 itself tears down surfaces cleanly.
        sessionStates.set("s1", "needs_sign_in")
        await capturedHandlers!.status!.run({}, statusCall("s1"))
        expect(toolConnectedCalls.at(-1)).toBe(false)
        expect(skillCalls.at(-1)).toBe("dispose")

        // Leaving allAutoBroker mode during a broker error activates tools, and retries on next status after rejection.
        sessionStates.set("s1", "error")
        blockToolActivation = true
        const added = (await capturedHandlers!.accounts_add!.run(
          {
            profile: {
              mode: "interactive",
              oauthClient: { clientId: "123-abc.apps.googleusercontent.com", clientSecret: ["placeholder", "value", "9"].join("-") },
            },
          },
          { sessionID: "s1", traceparent: "00-00000000000000000000000000000011-0000000000000001-01" },
        )) as { alias: string }
        await flush()
        // Activation remained pending while blocked; clearing the block lets the next status retry and succeed.
        blockToolActivation = false
        const afterFailedAdd = toolConnectedCalls.length
        await capturedHandlers!.status!.run({}, statusCall("s1"))
        expect(toolConnectedCalls.length).toBeGreaterThanOrEqual(afterFailedAdd + 1)
        expect(toolConnectedCalls.at(-1)).toBe(true)

        // Removing the interactive account while s1 is disconnected re-enters allAutoBroker mode and tears down surfaces.
        sessionStates.set("s1", "needs_sign_in")
        const skillsBeforeRemove = skillCalls.length
        await capturedHandlers!.accounts_remove!.run(
          { alias: added.alias },
          { sessionID: "s1", traceparent: "00-00000000000000000000000000000012-0000000000000001-01" },
        )
        await flush()
        expect(toolConnectedCalls.at(-1)).toBe(false)
        expect(skillCalls.slice(skillsBeforeRemove)).not.toContain("add:1")
      } finally {
        await dispose?.()
      }
    } finally {
      if (previous === undefined) delete store[sym]
      else store[sym] = previous
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("multi-account auto-broker removal of the only connected alias tears down immediately, and empty accounts stay gated", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gws-auto-broker-empty-"))
    const sym = Symbol.for(DEFAULT_CONNECTOR_TOKEN_SYMBOL)
    const store = globalThis as unknown as Record<symbol, unknown>
    const previous = store[sym]
    let brokerState: "ready" | "needs_sign_in" = "needs_sign_in"
    store[sym] = async () => {
      if (brokerState === "ready") {
        return {
          accessToken: ["broker", "placeholder", "2"].join("-"),
          expiresAt: Date.now() + 5_000,
          scopes: ["https://www.googleapis.com/auth/gmail.readonly"],
          email: "bob@example.test",
        }
      }
      throw Object.assign(new Error("NEEDS_SIGN_IN: Connect Google Workspace in Settings."), { code: "NEEDS_SIGN_IN" })
    }
    try {
      const storage = new Map<string, unknown>()
      const makeCtx = (options: Record<string, unknown>) => ({
        app: { version: "2.6.7" },
        location: { directory: dir },
        options,
        tool: { transform: async () => ({ dispose: async () => undefined }) },
        storage: {
          get: async (key: string) => storage.get(key),
          set: async (key: string, value: unknown) => {
            storage.set(key, value)
          },
          delete: async (key: string) => {
            storage.delete(key)
          },
          list: async (prefix = "") => [...storage.keys()].filter((key) => key.startsWith(prefix)),
        },
        skill: {
          transform: async () => ({ dispose: async () => undefined }),
        },
        command: { transform: async () => ({ dispose: async () => undefined }) },
        agent: {
          list: async () => ({ data: [] }),
          transform: async () => ({ dispose: async () => undefined }),
          get: async () => ({ data: undefined }),
        },
        session: { get: async () => ({ data: undefined }) },
        permission: {
          assert: async () => undefined,
          hook: async () => ({ dispose: async () => undefined }),
        },
        rpc: { register: async () => ({ dispose: async () => undefined }) },
        mcp: { list: async () => ({ data: [] }) },
        integration: {
          get: async () => ({ data: { methods: [] } }),
          transform: async () => ({ dispose: async () => undefined }),
          connection: {
            active: async () => undefined,
            resolve: async () => undefined,
            status: async () => undefined,
          },
        },
      })
      const flush = async () => {
        for (let i = 0; i < 6; i += 1) await Promise.resolve()
        await new Promise((resolve) => setTimeout(resolve, 15))
      }

      // 1. Empty accounts: {} with host broker stays gated off before add and after removing the last auto-broker account.
      const emptyCalls: boolean[] = []
      let emptyInitial: boolean | undefined
      let emptyHandlers: Record<string, { run: (input: Record<string, unknown>, call: Record<string, unknown>) => Promise<unknown> }> | undefined
      const setup = plugin.setup as unknown as (context: unknown, hostRegister: unknown) => Promise<(() => Promise<void>) | undefined>
      const disposeEmpty = await setup(makeCtx({ accounts: {} }), async (_ctx: unknown, _m: unknown, handlers: typeof emptyHandlers, opts: { connected?: boolean }) => {
        emptyHandlers = handlers
        emptyInitial = opts.connected
        return {
          dispose: async () => undefined,
          setConnected: async (connected: boolean) => {
            emptyCalls.push(connected)
          },
        }
      })
      try {
        expect(emptyInitial).toBe(false)
        const added = (await emptyHandlers!.accounts_add!.run(
          { profile: {} },
          { sessionID: "s-empty", traceparent: "00-00000000000000000000000000000020-0000000000000001-01" },
        )) as { alias: string }
        await flush()
        await emptyHandlers!.accounts_remove!.run(
          { alias: added.alias },
          { sessionID: "s-empty", traceparent: "00-00000000000000000000000000000021-0000000000000001-01" },
        )
        await flush()
        expect(emptyCalls).not.toContain(true)
      } finally {
        await disposeEmpty?.()
      }

      // 1b. Empty accounts: {} with explicit oauthClient stays ungated even when a host broker is present.
      let emptyInteractiveInitial: boolean | undefined
      const disposeEmptyInteractive = await setup(
        makeCtx({
          accounts: {},
          oauthClient: { clientId: "123-abc.apps.googleusercontent.com", clientSecret: ["placeholder", "value", "7"].join("-") },
        }),
        async (_ctx: unknown, _m: unknown, _handlers: unknown, opts: { connected?: boolean }) => {
          emptyInteractiveInitial = opts.connected
          return { dispose: async () => undefined, setConnected: async () => undefined }
        },
      )
      try {
        expect(emptyInteractiveInitial).toBe(true)
      } finally {
        await disposeEmptyInteractive?.()
      }

      // 2. Multi-account broker: revoking the only connected alias tears down immediately despite a disconnected sibling.
      storage.clear()
      const multiCalls: boolean[] = []
      let multiHandlers: Record<string, { run: (input: Record<string, unknown>, call: Record<string, unknown>) => Promise<unknown> }> | undefined
      const disposeMulti = await setup(
        makeCtx({ accounts: { alpha: {} } }),
        async (_ctx: unknown, _m: unknown, handlers: typeof multiHandlers) => {
          multiHandlers = handlers
          return {
            dispose: async () => undefined,
            setConnected: async (connected: boolean) => {
              multiCalls.push(connected)
            },
          }
        },
      )
      try {
        brokerState = "ready"
        await multiHandlers!.status!.run({}, {
          sessionID: "s-multi",
          traceparent: "00-00000000000000000000000000000022-0000000000000001-01",
          unguardedAgents: async () => ({ ok: true as const, agents: [] }),
        })
        expect(multiCalls.at(-1)).toBe(true)

        // Add a sibling auto-broker account that has not been connected in s-multi.
        brokerState = "needs_sign_in"
        await multiHandlers!.accounts_add!.run(
          { profile: {} },
          { sessionID: "s-multi", traceparent: "00-00000000000000000000000000000023-0000000000000001-01" },
        )
        await flush()

        // Revoking alpha drops alpha from s-multi's connected set even though the sibling account still exists.
        await multiHandlers!.commit_revoke!.run(
          { planId: "plan-revoke-alpha" },
          {
            account: "alpha",
            plan: { method: "commit_revoke", output: { account: "alpha", revoked: true } },
            sessionID: "s-multi",
            traceparent: "00-00000000000000000000000000000024-0000000000000001-01",
          },
        )
        await flush()
        expect(multiCalls.at(-1)).toBe(false)
        // A stale in-flight status("s-stale") started before revoke must not resurrect surfaces.
        let releaseStale!: () => void
        const staleGate = new Promise<void>((resolve) => {
          releaseStale = resolve
        })
        let armedStale = false
        const prevBridge = store[sym] as (kind: string, req?: { readonly sessionID?: string }) => Promise<unknown>
        store[sym] = async (kind: string, req?: { readonly sessionID?: string }) => {
          if (req?.sessionID === "s-stale" && !armedStale) {
            armedStale = true
            await staleGate
            return {
              accessToken: ["broker", "placeholder", "3"].join("-"),
              expiresAt: Date.now() + 5_000,
              scopes: ["https://www.googleapis.com/auth/gmail.readonly"],
              email: "stale@example.test",
            }
          }
          return prevBridge(kind, req)
        }
        const staleStatusPromise = multiHandlers!.status!.run({}, {
          sessionID: "s-stale",
          traceparent: "00-00000000000000000000000000000029-0000000000000001-01",
          unguardedAgents: async () => ({ ok: true as const, agents: [] }),
        })
        await flush()
        await multiHandlers!.commit_revoke!.run(
          { planId: "plan-revoke-alpha-2" },
          {
            account: "alpha",
            plan: { method: "commit_revoke", output: { account: "alpha", revoked: true } },
            sessionID: "s-multi",
            traceparent: "00-00000000000000000000000000000030-0000000000000001-01",
          },
        )
        await flush()
        releaseStale()
        await staleStatusPromise
        await flush()
        store[sym] = prevBridge
        expect(multiCalls.at(-1)).toBe(false)
      } finally {
        await disposeMulti?.()
      }

      // 3. Multi-account broker removal: removing the only connected dynamic alias tears down immediately with a sibling present.
      storage.clear()
      const rmCalls: boolean[] = []
      let rmHandlers: Record<string, { run: (input: Record<string, unknown>, call: Record<string, unknown>) => Promise<unknown> }> | undefined
      const disposeRm = await setup(
        makeCtx({ accounts: {} }),
        async (_ctx: unknown, _m: unknown, handlers: typeof rmHandlers) => {
          rmHandlers = handlers
          return {
            dispose: async () => undefined,
            setConnected: async (connected: boolean) => {
              rmCalls.push(connected)
            },
          }
        },
      )
      try {
        // Start with the default account synthesised from accounts: {} alongside dynamic dynA; both become ready in s-rm.
        const dynA = (await rmHandlers!.accounts_add!.run(
          { profile: {} },
          { sessionID: "s-rm", traceparent: "00-00000000000000000000000000000025-0000000000000001-01" },
        )) as { alias: string }
        brokerState = "ready"
        await rmHandlers!.status!.run({}, {
          sessionID: "s-rm",
          traceparent: "00-00000000000000000000000000000026-0000000000000001-01",
          unguardedAgents: async () => ({ ok: true as const, agents: [] }),
        })
        expect(rmCalls.at(-1)).toBe(true)

        // Disconnect broker and revoke the synthesised default sibling so dynA is the only connected alias in s-rm.
        brokerState = "needs_sign_in"
        await rmHandlers!.commit_revoke!.run(
          { planId: "plan-revoke-default" },
          {
            account: "default",
            plan: { method: "commit_revoke", output: { account: "default", revoked: true } },
            sessionID: "s-rm",
            traceparent: "00-00000000000000000000000000000027-0000000000000001-01",
          },
        )
        await flush()
        expect(rmCalls.at(-1)).toBe(true)

        // Removing dynA while default remains as a disconnected sibling tears down immediately.
        await rmHandlers!.accounts_remove!.run(
          { alias: dynA.alias },
          { sessionID: "s-rm", traceparent: "00-00000000000000000000000000000028-0000000000000001-01" },
        )
        await flush()
        expect(rmCalls.at(-1)).toBe(false)
      } finally {
        await disposeRm?.()
      }

      // 4. Re-entering allAutoBroker when skillsSync already settled at false + broker error still forces tools off
      //    and awaits deactivation before accounts_remove returns.
      storage.clear()
      const gateCalls: boolean[] = []
      let gateHandlers: Record<string, { run: (input: Record<string, unknown>, call: Record<string, unknown>) => Promise<unknown> }> | undefined
      let gateBrokerMode: "needs_sign_in" | "error" | "ready" = "needs_sign_in"
      const savedBridge = store[sym]
      store[sym] = async () => {
        if (gateBrokerMode === "ready") {
          return {
            accessToken: ["broker", "placeholder", "4"].join("-"),
            expiresAt: Date.now() + 5_000,
            scopes: ["https://www.googleapis.com/auth/gmail.readonly"],
            email: "gate@example.test",
          }
        }
        if (gateBrokerMode === "error") {
          throw new Error("503 upstream timeout")
        }
        throw Object.assign(new Error("NEEDS_SIGN_IN: Connect Google Workspace in Settings."), { code: "NEEDS_SIGN_IN" })
      }
      const disposeGate = await setup(
        makeCtx({}),
        async (_ctx: unknown, _m: unknown, handlers: typeof gateHandlers) => {
          gateHandlers = handlers
          return {
            dispose: async () => undefined,
            setConnected: async (connected: boolean) => {
              gateCalls.push(connected)
            },
          }
        },
      )
      try {
        // Add an unauthenticated interactive account while broker is needs_sign_in (so skillsSync settles false, pendingRetry=false).
        const interactive = (await gateHandlers!.accounts_add!.run(
          {
            profile: {
              mode: "interactive",
              oauthClient: { clientId: "123-abc.apps.googleusercontent.com", clientSecret: ["placeholder", "value", "10"].join("-") },
            },
          },
          { sessionID: "s-gate", traceparent: "00-00000000000000000000000000000031-0000000000000001-01" },
        )) as { alias: string }
        await flush()
        expect(gateCalls.at(-1)).toBe(true)

        // Broker enters error before removing the interactive account; accounts_remove must still force tools off and await it.
        gateBrokerMode = "error"
        await gateHandlers!.accounts_remove!.run(
          { alias: interactive.alias },
          { sessionID: "s-gate", traceparent: "00-00000000000000000000000000000032-0000000000000001-01" },
        )
        // Assert immediately (before flush) that deactivation was awaited inside accounts_remove.
        expect(gateCalls.at(-1)).toBe(false)

        // 5. Overlapping status("s-overlap") calls: an older needs_sign_in resolving after a newer ready must not tear down.
        let overlapCount = 0
        let releaseFirst!: () => void
        const firstGate = new Promise<void>((resolve) => {
          releaseFirst = resolve
        })
        store[sym] = async () => {
          overlapCount += 1
          if (overlapCount === 1) {
            await firstGate
            throw Object.assign(new Error("NEEDS_SIGN_IN: Connect Google Workspace in Settings."), { code: "NEEDS_SIGN_IN" })
          }
          return {
            accessToken: ["broker", "placeholder", "5"].join("-"),
            expiresAt: Date.now() + 5_000,
            scopes: ["https://www.googleapis.com/auth/gmail.readonly"],
            email: "overlap@example.test",
          }
        }
        const firstStatus = gateHandlers!.status!.run({}, {
          sessionID: "s-overlap",
          traceparent: "00-00000000000000000000000000000033-0000000000000001-01",
          unguardedAgents: async () => ({ ok: true as const, agents: [] }),
        })
        await flush()
        await gateHandlers!.status!.run({}, {
          sessionID: "s-overlap",
          traceparent: "00-00000000000000000000000000000034-0000000000000001-01",
          unguardedAgents: async () => ({ ok: true as const, agents: [] }),
        })
        expect(gateCalls.at(-1)).toBe(true)
        const callsAfterNewerReady = gateCalls.length
        releaseFirst()
        await firstStatus
        await flush()
        expect(gateCalls.length).toBe(callsAfterNewerReady)
        expect(gateCalls.at(-1)).toBe(true)
      } finally {
        store[sym] = savedBridge
        await disposeGate?.()
      }
    } finally {
      if (previous === undefined) delete store[sym]
      else store[sym] = previous
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
