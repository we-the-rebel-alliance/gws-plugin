import type { Plugin } from "@opencode/plugin"
import { createAccountTelemetry } from "@we-the-rebel-alliance/plugin-contract/accounts"
import { DEFAULT_CONNECTOR_TOKEN_SYMBOL } from "@we-the-rebel-alliance/plugin-contract/credentials"
import { describe, expect, it } from "vitest"
import { statusHandler } from "../../src/handlers/status.js"
import { manifest, packageVersion } from "../../src/manifest.js"
import { loadConfig, resolveDynamicProfile } from "../../src/provider/domain/config.js"
import { createQuietToolsGate } from "../../src/quiet-tools.js"

function withConnectorSymbol<T>(fn: () => T): T {
  const store = globalThis as unknown as Record<symbol, unknown>
  const sym = Symbol.for(DEFAULT_CONNECTOR_TOKEN_SYMBOL)
  const previous = store[sym]
  store[sym] = async () => ({ ok: false, code: "NEEDS_SIGN_IN", what: "Not connected", next: "Connect Google Workspace in Settings." })
  try {
    return fn()
  } finally {
    if (previous === undefined) delete store[sym]
    else store[sym] = previous
  }
}

describe("automatic host connector-token mode", () => {
  it("stays interactive when no host bridge exists", () => {
    const config = loadConfig({}, {})
    expect(config.accounts.default?.mode).toBe("interactive")
    expect(config.accounts.default?.autoBroker).toBeUndefined()
  })

  it("selects broker mode without orgId when a host bridge exists and no client or mode is configured", () => {
    withConnectorSymbol(() => {
      const config = loadConfig({}, {})
      expect(config.accounts.default?.mode).toBe("broker")
      expect(config.accounts.default?.autoBroker).toBe(true)
      expect(config.accounts.default?.brokerOrgId).toBeUndefined()

      const named = loadConfig({ accounts: { work: {} } }, {})
      expect(named.accounts.work?.mode).toBe("broker")
      expect(named.accounts.work?.autoBroker).toBe(true)
      expect(named.accounts.work?.brokerOrgId).toBeUndefined()

      const dynamic = resolveDynamicProfile("a0123456789ab", {}, config, {})
      expect(dynamic.mode).toBe("broker")
      expect(dynamic.autoBroker).toBe(true)
      expect(dynamic.brokerOrgId).toBeUndefined()
    })
  })

  it("respects explicit mode, oauthClient, or redirect configuration even when a host bridge exists", () => {
    withConnectorSymbol(() => {
      const client = { clientId: "123-abc.apps.googleusercontent.com", clientSecret: ["placeholder", "value", "1"].join("-") }
      const withTopClient = loadConfig({ oauthClient: client }, {})
      expect(withTopClient.accounts.default?.mode).toBe("interactive")
      expect(withTopClient.accounts.default?.autoBroker).toBeUndefined()

      const withExplicitMode = loadConfig({ accounts: { work: { mode: "interactive" } } }, {})
      expect(withExplicitMode.accounts.work?.mode).toBe("interactive")
      expect(withExplicitMode.accounts.work?.autoBroker).toBeUndefined()

      const withAccountClient = loadConfig({ accounts: { work: { oauthClient: client } } }, {})
      expect(withAccountClient.accounts.work?.mode).toBe("interactive")
      expect(withAccountClient.accounts.work?.autoBroker).toBeUndefined()

      const withRedirect = loadConfig({ accounts: { work: { redirectUri: "https://host.example/return", callbackPort: 4321 } } }, {})
      expect(withRedirect.accounts.work?.mode).toBe("interactive")
      expect(withRedirect.accounts.work?.autoBroker).toBeUndefined()

      const withExplicitBroker = loadConfig({ accounts: { work: { mode: "broker" } } }, {})
      expect(withExplicitBroker.accounts.work?.mode).toBe("broker")
      expect(withExplicitBroker.accounts.work?.autoBroker).toBeUndefined()

      const dynamicWithClient = resolveDynamicProfile("a0123456789ab", { oauthClient: client }, { redirect: {} }, {})
      expect(dynamicWithClient.mode).toBe("interactive")
      expect(dynamicWithClient.autoBroker).toBeUndefined()
    })
  })
})

describe("quiet tools gate", () => {
  it("offers no tools while disconnected and toggles cleanly on connect, disconnect and dispose", async () => {
    let activeCount = 0
    const tool = {
      async transform(callback: (editor: unknown) => void) {
        callback({})
        activeCount += 1
        let disposed = false
        return {
          async dispose() {
            if (!disposed) {
              disposed = true
              activeCount -= 1
            }
          },
        }
      },
    } as unknown as Plugin.Context["tool"]

    const gate = await createQuietToolsGate({ tool, connected: false })
    await gate.tool.transform(() => undefined)
    await gate.tool.transform(() => undefined)
    expect(activeCount).toBe(0)

    await gate.setConnected(true)
    expect(activeCount).toBe(2)

    await gate.setConnected(false)
    expect(activeCount).toBe(0)

    await gate.setConnected(true)
    expect(activeCount).toBe(2)

    await gate.dispose()
    expect(activeCount).toBe(0)

    await gate.setConnected(true)
    expect(activeCount).toBe(0)
  })

  it("notifies onAccountStates when status runs", async () => {
    const seen: boolean[] = []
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
            nextStep: "Connect Google Workspace in Settings to use it.",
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
    expect(out.nextStep).toContain("Connect Google Workspace in Settings")
  })
})
