import { createAccountTelemetry } from "@we-the-rebel-alliance/plugin-contract/accounts"
import {
  CONNECTOR_TOKEN_URL_ENV,
  DEFAULT_CONNECTOR_TOKEN_SYMBOL,
  DEFAULT_RESOURCE_TOKEN_SYMBOL,
} from "@we-the-rebel-alliance/plugin-contract/credentials"
import { describe, expect, it } from "vitest"
import { statusHandler } from "../../src/handlers/status.js"
import { manifest, packageVersion } from "../../src/manifest.js"
import { hasHostBroker } from "../../src/provider/auth/broker-detect.js"
import { loadConfig, resolveDynamicProfile } from "../../src/provider/domain/config.js"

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
    withSymbol(DEFAULT_RESOURCE_TOKEN_SYMBOL, { connectorToken: async () => ({ ok: false }) }, () => {
      expect(hasHostBroker(undefined, {})).toBe(true)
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
      expect(named.accounts.work?.access).toBe("read")
      expect(named.accounts.work?.brokerOrgId).toBeUndefined()

      const dynamic = resolveDynamicProfile("a0123456789ab", {}, config, {})
      expect(dynamic.mode).toBe("broker")
      expect(dynamic.autoBroker).toBe(true)
      expect(dynamic.access).toBe("read")
      expect(dynamic.brokerOrgId).toBeUndefined()

      // Explicit undefined fields do not opt out of auto-broker mode.
      const withUndefined = resolveDynamicProfile("a0123456789ac", { oauthClient: undefined }, { redirect: {} }, {})
      expect(withUndefined.mode).toBe("broker")
      expect(withUndefined.autoBroker).toBe(true)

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
  })
})
