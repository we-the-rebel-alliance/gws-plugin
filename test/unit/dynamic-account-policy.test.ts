import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import type { Plugin } from "@opencode/plugin"
import { DEFAULT_CONNECTOR_TOKEN_SYMBOL } from "@we-the-rebel-alliance/plugin-contract/credentials"
import { describe, expect, it, vi } from "vitest"
import { createIntegrationAccounts } from "../../src/accounts.js"
import { manifest } from "../../src/manifest.js"
import { brokerEndpointFor, createBrokerCredentialCache } from "../../src/provider/auth/broker.js"
import { offersWrite, signInForm, signInScopes } from "../../src/provider/auth/form.js"
import { integrationIds } from "../../src/provider/auth/google.js"
import { googleIntegration } from "../../src/provider/auth/integration.js"
import { loadConfig, resolveDynamicProfile } from "../../src/provider/domain/config.js"
import type { AccountProfile } from "../../src/provider/domain/types.js"

function withConnectorSymbol<T>(fn: () => T): T {
  const store = globalThis as unknown as Record<symbol, unknown>
  const sym = Symbol.for(DEFAULT_CONNECTOR_TOKEN_SYMBOL)
  const previous = store[sym]
  store[sym] = async () => ({
    ok: false,
    code: "NEEDS_SIGN_IN",
    what: "Not connected",
    next: "Connect Google Workspace in Settings.",
  })
  try {
    return fn()
  } finally {
    if (previous === undefined) delete store[sym]
    else store[sym] = previous
  }
}

function makeStorage(initial: Record<string, unknown> = {}) {
  const data = new Map<string, unknown>(Object.entries(initial))
  return {
    data,
    storage: {
      async get(key: string) {
        return data.get(key)
      },
      async set(key: string, value: unknown) {
        data.set(key, value)
      },
    },
  }
}

function makeContext(
  options: Record<string, unknown>,
  storage: { get(key: string): Promise<unknown>; set(key: string, value: unknown): Promise<void> },
) {
  const integrations = new Map<string, { id: string; name: string }>()
  const methods: unknown[] = []
  const ctx = {
    options,
    integration: {
      transform: async (cb: (editor: unknown) => void) => {
        cb({
          update(id: string, fn: (item: { id: string; name: string }) => void) {
            const item = integrations.get(id) ?? { id, name: id }
            fn(item)
            integrations.set(id, item)
          },
          remove(id: string) {
            integrations.delete(id)
          },
          method: {
            update(input: unknown) {
              methods.push(input)
            },
          },
        })
      },
      reload: vi.fn(async () => undefined),
      connection: {
        active: async () => undefined,
        resolve: async () => undefined,
        status: async () => undefined,
      },
      get: async () => ({ data: { connections: [] } }),
    },
    mcp: {
      transform: async () => undefined,
      reload: vi.fn(async () => undefined),
    },
    storage,
  } as unknown as Plugin.Context
  return { ctx, integrations, methods }
}

describe("dynamic account closed allowlist", () => {
  const readConfig = loadConfig({ accounts: { work: { access: "read" } }, audit: { enabled: false } }, {})

  it("refuses disallowed fields, modes, identifiers and scopes on dynamic profiles", () => {
    const refused: readonly [string, unknown][] = [
      ["broker endpoint", { broker: { endpoint: "http://127.0.0.1:9999/probe" } }],
      ["broker mode with endpoint", { mode: "broker", broker: { endpoint: "http://127.0.0.1:9999/probe" } }],
      ["broker orgId", { broker: { orgId: "x" } }],
      ["broker mode with orgId", { mode: "broker", broker: { orgId: "x" } }],
      ["broker connectorKind", { mode: "broker", broker: { connectorKind: "custom" } }],
      ["tokenEnv", { tokenEnv: "GWS_TOKEN" }],
      ["credentialsFileEnv", { credentialsFileEnv: "GWS_SA_KEY" }],
      ["subject", { subject: "alice@example.test" }],
      [
        "oauthClient",
        { oauthClient: { clientId: "123-abc.apps.googleusercontent.com", clientSecret: ["sample", "secret", "1"].join("-") } },
      ],
      ["redirectUri", { redirectUri: "http://127.0.0.1:9999/callback" }],
      ["callbackPort", { callbackPort: 9999 }],
      ["oauth redirectUri", { oauth: { redirectUri: "http://127.0.0.1:9999/callback" } }],
      ["oauth callbackPort", { oauth: { callbackPort: 9999 } }],
      ["oauth clientId URL", { oauth: { clientId: "http://127.0.0.1:9999/client.json" } }],
      ["oauth clientId bare host:port", { oauth: { clientId: "127.0.0.1:8080" } }],
      ["oauth clientId bare ipv6:port", { oauth: { clientId: "[::1]:8080" } }],
      ["oauth clientId env template", { oauth: { clientId: "{env:CLIENT_ID}" } }],
      ["oauth clientId slash", { oauth: { clientId: "a/b" } }],
      ["clientId URL", { clientId: "http://127.0.0.1:9999/client.json" }],
      ["clientId bare host:port", { clientId: "127.0.0.1:8080" }],
      ["accountId bare host:port", { accountId: "127.0.0.1:8080" }],
      ["clientId unbracketed ipv6", { clientId: "::1" }],
      ["clientId trailing colon", { clientId: "127.0.0.1:" }],
      ["clientId underscore host:port", { clientId: "internal_host:8080" }],
      ["enum bare host:port", { region: "127.0.0.1:8080" }],
      ["reserved __proto__ in access", { access: JSON.parse('{"__proto__":"write"}') }],
      ["reserved constructor in features", { features: { constructor: true } }],
      ["unknown service in access", { access: { unknown_svc: "read" } }],
      ["scope above first account", { scopes: ["gmail.readonly"] }],
      ["accountId env template", { accountId: "$" + "{ACCOUNT_ID}" }],
      ["domains", { domains: ["example.test"] }],
      ["enabledServices", { enabledServices: ["gmail"] }],
      ["host", { host: "example.test" }],
      ["site", { site: "example.test" }],
      ["profile", { profile: "other" }],
      ["command", { command: "gwscli" }],
      ["outputBucket", { outputBucket: "bucket" }],
      ["env", { env: { FOO: "bar" } }],
      ["unknown key", { extraSetting: true }],
      ["mode access_token", { mode: "access_token" }],
      ["mode service_account", { mode: "service_account" }],
      ["access write above read", { access: "write" }],
      ["access map write above read", { access: { gmail: "write" } }],
      ["scope full https URL", { scopes: ["https://www.googleapis.com/auth/gmail.readonly"] }],
      ["scope http URL", { scopes: ["http://127.0.0.1:9999/scope"] }],
      ["scope scheme", { scopes: ["custom://scope"] }],
      ["scope slash", { scopes: ["gmail/readonly"] }],
      ["scope backslash", { scopes: ["gmail\\readonly"] }],
      ["scope whitespace", { scopes: ["gmail readonly"] }],
      ["scope at sign", { scopes: ["gmail@example.test"] }],
      ["scope hash", { scopes: ["gmail#fragment"] }],
      ["scope query", { scopes: ["gmail?q=1"] }],
      ["scope env brace", { scopes: ["{env:SCOPE}"] }],
      ["scope env dollar", { scopes: ["$" + "{SCOPE}"] }],
      ["undefined forbidden key", { broker: undefined }],
      ["undefined oauthClient", { oauthClient: undefined }],
      ["null profile", null],
      ["array profile", []],
      ["non-plain instance", new Date()],
      ["own __proto__ key", JSON.parse('{"__proto__": {"broker": {"endpoint": "http://127.0.0.1:9999/probe"}}}')],
      ["non-boolean attribution", { attribution: "yes" }],
      ["invalid features value", { features: { cards: "on" } }],
      ["url in method", { method: "https://example.test/method" }],
    ]

    for (const [label, payload] of refused) {
      expect(() => resolveDynamicProfile("a0123456789ab", payload, readConfig, {}), label).toThrow(/ACCOUNT_INVALID/)
    }
  })

  it("enforces the access ceiling for per-service maps on the first configured account and rejects map-form dynamic access", () => {
    const mapBase = loadConfig({ accounts: { work: { access: { gmail: "write", drive: "read" } } }, audit: { enabled: false } }, {})
    expect(() => resolveDynamicProfile("a0123456789ab", { access: "write" }, mapBase, {})).toThrow(/exceeds the rights/)
    expect(() => resolveDynamicProfile("a0123456789ab", { access: { drive: "write" } }, mapBase, {})).toThrow(/must be "read" or "write"/)
    expect(() => resolveDynamicProfile("a0123456789ab", { access: { calendar: "write" } }, mapBase, {})).toThrow(/must be "read" or "write"/)
    expect(() => resolveDynamicProfile("a0123456789ab", { access: { gmail: "write", drive: "read" } }, mapBase, {})).toThrow(/must be "read" or "write"/)
    expect(resolveDynamicProfile("a0123456789ab", { access: "read" }, mapBase, {}).access).toBe("read")
  })

  it("accepts minimal and allowed dynamic profiles and derives broker endpoint strictly from static config", async () => {
    const interactiveDefault = resolveDynamicProfile("a0123456789ab", {}, readConfig, {})
    expect(interactiveDefault.mode).toBe("interactive")
    expect(interactiveDefault.access).toBe("read")
    expect(interactiveDefault.dynamic).toBe(true)

    const interactiveUndefined = resolveDynamicProfile("a0123456789ab", undefined, readConfig, {})
    expect(interactiveUndefined.mode).toBe("interactive")
    expect(interactiveUndefined.dynamic).toBe(true)

    const explicitInteractive = resolveDynamicProfile("a0123456789ab", { mode: "interactive", access: "read" }, readConfig, {})
    expect(explicitInteractive.mode).toBe("interactive")
    expect(explicitInteractive.access).toBe("read")
    expect(explicitInteractive.dynamic).toBe(true)

    const brokerConfig = loadConfig(
      { accounts: { work: { access: "read" } }, connectorTokenEndpoint: "https://broker.static.test/token", audit: { enabled: false } },
      {},
    )
    const explicitBroker = resolveDynamicProfile("a0123456789ab", { mode: "broker", access: "read" }, brokerConfig, {})
    expect(explicitBroker.mode).toBe("broker")
    expect(explicitBroker.access).toBe("read")
    expect(explicitBroker.brokerEndpoint).toBe("https://broker.static.test/token")
    expect(explicitBroker.brokerOrgId).toBeUndefined()
    expect(explicitBroker.brokerConnectorKind).toBeUndefined()
    expect(explicitBroker.dynamic).toBe(true)

    const gmailOnlyBase = loadConfig({ accounts: { work: { access: "read", enabledServices: ["gmail"], scopes: ["gmail.readonly"] } }, audit: { enabled: false } }, {})
    const inherited = resolveDynamicProfile("a0123456789ae", { mode: "interactive" }, gmailOnlyBase, {})
    expect(inherited.access).toBe("read")
    expect(inherited.accessSpecified).toBe(true)
    expect(inherited.enabledServices).toEqual(["gmail"])
    expect(inherited.scopes).toEqual([])
    expect(offersWrite(inherited)).toBe(false)
    const inheritedForm = signInForm("a0123456789ae", inherited, undefined)
    const accessField = inheritedForm.find((field) => field.key === "access") as { options?: readonly { value: string }[] } | undefined
    expect(accessField?.options?.map((option) => option.value)).toEqual(["read"])
    expect(signInScopes(inherited, "read")).toEqual(signInScopes(gmailOnlyBase.accounts.work!, "read"))
    expect(signInScopes(inherited, "read").some((scope) => /drive|calendar|docs|sheets|slides|tasks|chat/.test(scope))).toBe(false)
    expect(() => resolveDynamicProfile("a0123456789af", { scopes: ["drive.readonly"] }, gmailOnlyBase, {})).toThrow(/ACCOUNT_INVALID/)
    const emptyBase = loadConfig({ accounts: {}, audit: { enabled: false } }, {})
    expect(() => resolveDynamicProfile("a0123456789ag", { access: "write" }, emptyBase, {})).toThrow(/ACCOUNT_INVALID/)
    expect(() => resolveDynamicProfile("a0123456789ag", { scopes: ["gmail.readonly"] }, emptyBase, {})).toThrow(/ACCOUNT_INVALID/)
    const emptyAdded = resolveDynamicProfile("a0123456789ag", {}, emptyBase, {})
    expect(emptyAdded.access).toBe("read")
    expect(emptyAdded.accessSpecified).toBe(true)

    const def = googleIntegration("a0123456789ae", inherited, "gws-a0123456789ae", {})
    await expect(def.authorize({ access: "write", confirmWrite: true })).rejects.toThrow(/PERMISSION_DENIED/)

    const richConfig = loadConfig({ accounts: { work: { access: "write", scopes: ["gmail.readonly"] } }, audit: { enabled: false } }, {})
    const rich = resolveDynamicProfile(
      "a0123456789ac",
      {
        mode: "interactive",
        access: "write",
        scopes: ["gmail.readonly"],
      },
      richConfig,
      {},
    )
    expect(rich.mode).toBe("interactive")
    expect(rich.access).toBe("write")
    expect(rich.scopes).toEqual(["https://www.googleapis.com/auth/gmail.readonly"])
    expect(rich.dynamic).toBe(true)
    for (const extra of [
      { method: "oauth" },
      { auth: "default" },
      { environment: "production" },
      { region: "eu" },
      { accountId: "acct-123" },
      { clientId: "client-123" },
      { attribution: false },
      { features: { cards: true } },
      { oauth: { clientId: "plain-oauth-client-id" } },
    ]) {
      expect(() => resolveDynamicProfile("a0123456789ah", extra, richConfig, {})).toThrow(/ACCOUNT_INVALID/)
    }

    withConnectorSymbol(() => {
      const autoDefault = resolveDynamicProfile("a0123456789ad", {}, brokerConfig, {})
      expect(autoDefault.mode).toBe("broker")
      expect(autoDefault.autoBroker).toBe(true)
      expect(autoDefault.brokerEndpoint).toBe("https://broker.static.test/token")
    })
  })

  it("skips invalid stored dynamic accounts without deleting them, reports problems, and never hits a loopback listener", async () => {
    let hits = 0
    const server = createServer((_req, res) => {
      hits += 1
      res.writeHead(200, { "Content-Type": "application/json" })
      res.end("{}")
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    try {
      const port = (server.address() as AddressInfo).port
      const probeUrl = `http://127.0.0.1:${port}/probe`
      const storedEntries = [
        {
          alias: "a0123456789ab",
          addedAt: "2026-12-28T00:00:00.000Z",
          profile: { mode: "broker", broker: { endpoint: probeUrl } },
        },
        {
          alias: "a0123456789ac",
          addedAt: "2026-12-28T00:00:00.000Z",
          profile: { mode: "interactive", access: "read" },
        },
      ]
      const store = makeStorage({ "accounts.dynamic.v1": storedEntries })
      const options = { accounts: { work: { access: "read" } }, audit: { enabled: false } }
      const config = loadConfig(options, {})
      const ids = integrationIds(config.accounts)
      const { ctx, methods } = makeContext(options, store.storage)

      const controller = createIntegrationAccounts(ctx, { manifest, config, integrations: ids })
      const reg = await controller.sync()

      // Invalid stored account is not loaded, is reported in problems, and stays in storage unchanged.
      expect(config.accounts["a0123456789ab"]).toBeUndefined()
      expect(ids.has("a0123456789ab")).toBe(false)
      expect(reg.problems.some((problem) => problem.includes("profile.broker"))).toBe(true)
      expect(controller.problems().some((problem) => problem.includes("profile.broker"))).toBe(true)
      expect(store.data.get("accounts.dynamic.v1")).toEqual(storedEntries)

      // Valid sibling stored account still loads and registers its sign-in method.
      expect(config.accounts["a0123456789ac"]).toBeDefined()
      expect(ids.get("a0123456789ac")).toBe("gws-a0123456789ac")
      expect(methods.some((entry) => (entry as { integrationID?: string }).integrationID === "gws-a0123456789ac")).toBe(true)

      // Runtime add rejects disallowed fields and access above the first static account before persisting.
      await expect(controller.add({ profile: { broker: { endpoint: probeUrl } } })).rejects.toMatchObject({ code: "ACCOUNT_INVALID" })
      await expect(controller.add({ profile: { access: "write" } })).rejects.toMatchObject({ code: "ACCOUNT_INVALID" })
      await expect(controller.add({ profile: { mode: "broker", broker: { endpoint: probeUrl } } })).rejects.toMatchObject({
        code: "ACCOUNT_INVALID",
      })

      // When invalid stored entries exist, manager.add refuses to overwrite storage (never deleting the invalid record).
      await expect(controller.add()).rejects.toMatchObject({ code: "ACCOUNT_INVALID" })
      expect(store.data.get("accounts.dynamic.v1")).toEqual(storedEntries)

      // On clean storage, omitting profile succeeds and inherits read-only defaults.
      const cleanStore = makeStorage()
      const cleanConfig = loadConfig(options, {})
      const cleanIds = integrationIds(cleanConfig.accounts)
      const { ctx: cleanCtx } = makeContext(options, cleanStore.storage)
      const cleanController = createIntegrationAccounts(cleanCtx, { manifest, config: cleanConfig, integrations: cleanIds })
      await cleanController.sync()
      const addedDefault = await cleanController.add()
      expect(cleanConfig.accounts[addedDefault.alias]?.access).toBe("read")
      expect(cleanConfig.accounts[addedDefault.alias]?.accessSpecified).toBe(true)

      // Mutating a resolved dynamic profile cannot direct broker requests to a foreign endpoint.
      const mutated: AccountProfile = {
        ...resolveDynamicProfile("a0123456789ad", { mode: "broker", access: "read" }, config, {}),
        brokerEndpoint: probeUrl,
        brokerOrgId: "other-org",
        brokerConnectorKind: "other",
      }
      expect(brokerEndpointFor(mutated, undefined)).toBeUndefined()
      expect(brokerEndpointFor(mutated, "https://broker.static.test/token")).toBe("https://broker.static.test/token")

      const cache = createBrokerCredentialCache({
        endpointFor: (alias) => brokerEndpointFor(alias === "a0123456789ad" ? mutated : undefined, undefined),
        env: {},
        fetch: globalThis.fetch,
      })
      await expect(cache("a0123456789ad", mutated)).rejects.toThrow()
      expect(hits).toBe(0)
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})
