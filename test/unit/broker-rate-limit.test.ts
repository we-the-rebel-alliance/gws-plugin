import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createAccountTelemetry } from "@we-the-rebel-alliance/plugin-contract/accounts"
import { DEFAULT_CONNECTOR_TOKEN_SYMBOL } from "@we-the-rebel-alliance/plugin-contract/credentials"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { eventsListHandler } from "../../src/handlers/events-list.js"
import { readHandler } from "../../src/handlers/read.js"
import { statusHandler } from "../../src/handlers/status.js"
import { manifest, packageVersion } from "../../src/manifest.js"
import { Accounts } from "../../src/provider/accounts.js"
import { Audit } from "../../src/provider/audit.js"
import { createBrokerCredentialCache, isBrokerRateLimited } from "../../src/provider/auth/broker.js"
import { loadConfig } from "../../src/provider/domain/config.js"
import { Runtime } from "../../src/provider/index.js"
import { pluginPaths } from "../../src/provider/process/paths.js"

const connectorOverride = vi.hoisted(() => ({ current: undefined as (() => Promise<unknown>) | undefined }))
vi.mock("@we-the-rebel-alliance/plugin-contract/credentials", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@we-the-rebel-alliance/plugin-contract/credentials")>()
  return {
    ...actual,
    connectorToken: (kind: string, options: Parameters<typeof actual.connectorToken>[1]) =>
      connectorOverride.current ? connectorOverride.current() : actual.connectorToken(kind, options),
  }
})

const RATE_LIMIT_NEXT = "Rate limit reached; wait for the limit window to reset and retry."
const BROKER_URL = "https://broker.example.test/v1/connector-tokens"
const ACCOUNT_PROFILE = { mode: "broker" as const, enabledServices: ["gmail", "calendar"], access: "read" as const, scopes: [] }

let tempDir = ""
let fakeBinary = ""

beforeAll(() => {
  tempDir = mkdtempSync(join(tmpdir(), "gws-broker-rate-limit-"))
  fakeBinary = join(tempDir, "gwscli")
  writeFileSync(
    fakeBinary,
    `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === "version") { console.log("gwscli version 1.0.24.1047115588"); process.exit(0); }
console.log("{}");
`,
    { mode: 0o700 },
  )
  chmodSync(fakeBinary, 0o700)
})

afterAll(() => {
  if (tempDir !== "") rmSync(tempDir, { recursive: true, force: true })
})

function makeCall(account = "work") {
  return {
    account,
    sessionID: "sess-rate-limit",
    agent: "agent-rate-limit",
    signal: new AbortController().signal,
    progress: async () => undefined,
    unguardedAgents: async () => [],
    traceparent: "00-00000000000000000000000000000001-0000000000000001-01",
  }
}

async function makeHttpBrokerRuntime(fetchImpl: typeof globalThis.fetch): Promise<Runtime> {
  const config = loadConfig(
    {
      access: "all",
      accounts: {
        work: {
          mode: "broker",
          enabledServices: ["gmail", "calendar"],
          access: "read",
          broker: { endpoint: BROKER_URL },
        },
      },
      binary: { path: fakeBinary },
      audit: { enabled: false },
    },
    {},
  )
  return Runtime.create(config, {
    pluginVersion: packageVersion,
    projectDirectory: "/home/example/project",
    env: {},
    fetchImpl,
  })
}

async function withMockBridge<T>(handler: (kind: string, req?: Record<string, unknown>) => Promise<unknown>, fn: () => Promise<T>): Promise<T> {
  const sym = Symbol.for(DEFAULT_CONNECTOR_TOKEN_SYMBOL)
  const store = globalThis as unknown as Record<symbol, unknown>
  const previous = store[sym]
  store[sym] = handler
  try {
    return await fn()
  } finally {
    if (previous === undefined) delete store[sym]
    else store[sym] = previous
  }
}

function makeAccountsWithFetch(fetchImpl: typeof globalThis.fetch) {
  const config = loadConfig(
    {
      accounts: {
        work: {
          mode: "broker",
          enabledServices: ["gmail", "calendar"],
          access: "read",
          broker: { endpoint: BROKER_URL },
        },
      },
    },
    {},
  )
  const controller = new AbortController()
  return new Accounts({
    config,
    options: { pluginVersion: packageVersion, env: {}, fetchImpl },
    binary: fakeBinary,
    version: "1.0.24.1047115588",
    requireBinary: () => fakeBinary,
    binaryFor: async () => fakeBinary,
    workDir: tempDir,
    paths: pluginPaths(),
    audit: new Audit({ enabled: false, path: join(tempDir, "audit.jsonl") }, packageVersion),
    signal: controller.signal,
    assertActive: () => undefined,
    wait: (start, signal) => start(signal ?? controller.signal),
    visibleServices: () => new Set(["gmail", "calendar"]),
  })
}

describe("isBrokerRateLimited", () => {
  it("recognises RATE_LIMITED, HTTP 429 and explicit rate-limit phrases", () => {
    expect(isBrokerRateLimited("RATE_LIMITED", "any message")).toBe(true)
    expect(isBrokerRateLimited("UNAVAILABLE", "the host connector token endpoint answered 429")).toBe(true)
    expect(
      isBrokerRateLimited(
        "UNAVAILABLE",
        "the host connector token endpoint answered 429: identity host connector token rate limit reached",
      ),
    ).toBe(true)
    expect(isBrokerRateLimited("UNAVAILABLE", "HTTP 429: slow down")).toBe(true)
    expect(isBrokerRateLimited("UNAVAILABLE", "status 429")).toBe(true)
    expect(isBrokerRateLimited("UNAVAILABLE", "connector token rate-limited")).toBe(true)
    expect(isBrokerRateLimited("UNAVAILABLE", "rate limit exceeded")).toBe(true)
    expect(isBrokerRateLimited("UNAVAILABLE", "hourly host token ceiling reached")).toBe(true)
    expect(isBrokerRateLimited("UNAVAILABLE", "hourly host token ceiling exceeded")).toBe(true)
  })

  it("keeps non-rate-limit failures false", () => {
    expect(isBrokerRateLimited("UNAVAILABLE", "the host connector token endpoint answered 500")).toBe(false)
    expect(isBrokerRateLimited("UNAVAILABLE", "the host connector token endpoint answered 502")).toBe(false)
    expect(isBrokerRateLimited("UNAVAILABLE", "the host connector token endpoint answered 503")).toBe(false)
    expect(isBrokerRateLimited("NEEDS_SIGN_IN", "the host could not authenticate the request for gws")).toBe(false)
    expect(isBrokerRateLimited("NEEDS_SIGN_IN", "identity host connector token rate limit reached")).toBe(false)
    expect(isBrokerRateLimited("PERMISSION_DENIED", "HTTP 403 forbidden")).toBe(false)
    expect(isBrokerRateLimited("INPUT_INVALID", "HTTP 400 bad request")).toBe(false)
    expect(isBrokerRateLimited("UNAVAILABLE", "getaddrinfo ENOTFOUND broker.example.test")).toBe(false)
    expect(isBrokerRateLimited("UNAVAILABLE", "broker request timed out")).toBe(false)
    expect(isBrokerRateLimited("UNAVAILABLE", "rate limit configuration is invalid")).toBe(false)
    expect(isBrokerRateLimited("UNAVAILABLE", "hourly host token ceiling configuration is invalid")).toBe(false)
    expect(isBrokerRateLimited("UNAVAILABLE", "could not connect to port 4290")).toBe(false)
    expect(isBrokerRateLimited("UNAVAILABLE", "HTTP 4290")).toBe(false)
  })
})

describe("broker HTTP 429 and bridge rate-limit mapping", () => {
  it("maps HTTP 429 overloaded JSON body across status, events_list (1 broker call) and read", async () => {
    let brokerCalls = 0
    const fetchImpl: typeof globalThis.fetch = async () => {
      brokerCalls += 1
      return new Response(
        JSON.stringify({
          code: "overloaded",
          message: "identity host connector token rate limit reached",
          retryable: true,
        }),
        { status: 429, headers: { "content-type": "application/json" } },
      )
    }

    const runtime = await makeHttpBrokerRuntime(fetchImpl)
    try {
      const status = statusHandler({
        manifest,
        version: packageVersion,
        state: { hostVersion: "2.6.7", accountProblems: [] },
        runtimeStatus: (sessionID) => runtime.status(undefined, sessionID),
        accountTelemetry: createAccountTelemetry(manifest, { version: packageVersion }),
      })
      const statusAnswer = (await status.run({}, makeCall() as never)) as {
        state: string
        accounts: { alias: string; state: string; reason?: string }[]
      }
      expect(statusAnswer.state).toBe("error")
      expect(statusAnswer.accounts[0]?.state).toBe("error")
      expect(statusAnswer.accounts[0]?.reason).toBe(RATE_LIMIT_NEXT)
      expect(statusAnswer.accounts[0]?.reason?.toLowerCase()).not.toContain("could not be reached")
      expect(statusAnswer.accounts[0]?.reason?.toLowerCase()).not.toContain("sign in again")

      brokerCalls = 0
      const events = eventsListHandler(runtime)
      await expect(events.run({ source: "gmail", limit: 10 }, makeCall() as never)).rejects.toMatchObject({
        refusal: {
          code: "RATE_LIMITED",
          next: RATE_LIMIT_NEXT,
        },
      })
      expect(brokerCalls).toBe(1)

      brokerCalls = 0
      const read = readHandler(runtime)
      await expect(read.run({ operation: "gmail.search_threads", input: { query: "in:inbox" } }, makeCall() as never)).rejects.toMatchObject({
        refusal: {
          code: "RATE_LIMITED",
          next: RATE_LIMIT_NEXT,
        },
      })
      expect(brokerCalls).toBe(1)
    } finally {
      await runtime.close()
    }
  })

  it("maps HTTP 429 with empty body to RATE_LIMITED", async () => {
    const cache = createBrokerCredentialCache({
      env: {},
      endpointFor: () => BROKER_URL,
      fetch: async () => new Response("", { status: 429 }),
    })
    await expect(cache("work", ACCOUNT_PROFILE)).rejects.toThrow(`RATE_LIMITED: the host connector token endpoint answered 429. Next step: ${RATE_LIMIT_NEXT}`)
  })

  it("maps connectorToken RATE_LIMITED and bridge UNAVAILABLE HTTP 429 responses to RATE_LIMITED", async () => {
    // plugin-contract v0.0.0-beta.8 drops unknown bridge codes (including RATE_LIMITED) before returning to callers,
    // so exercise the direct RATE_LIMITED contract result that a newer plugin-contract release will pass through.
    connectorOverride.current = async () => ({
      ok: false,
      code: "RATE_LIMITED",
      what: "identity host connector token rate limit reached.",
      next: "Wait a moment and retry.",
    })
    try {
      const cache = createBrokerCredentialCache({ env: {} })
      await expect(cache("work", ACCOUNT_PROFILE)).rejects.toThrow(
        `RATE_LIMITED: identity host connector token rate limit reached. Next step: ${RATE_LIMIT_NEXT}`,
      )
    } finally {
      connectorOverride.current = undefined
    }

    await withMockBridge(
      async () => ({
        ok: false,
        code: "UNAVAILABLE",
        message: "HTTP 429: slow down",
      }),
      async () => {
        const cache = createBrokerCredentialCache({ env: {} })
        await expect(cache("work", ACCOUNT_PROFILE)).rejects.toThrow(`RATE_LIMITED: HTTP 429: slow down. Next step: ${RATE_LIMIT_NEXT}`)
      },
    )
  })

  it("leaves HTTP 503, HTTP 500, network failure, port 4290 and invalid rate-limit config as GWS_UNAVAILABLE", async () => {
    const cases: { name: string; fetchImpl: typeof globalThis.fetch }[] = [
      { name: "HTTP 503", fetchImpl: async () => new Response("service unavailable", { status: 503 }) },
      { name: "HTTP 500", fetchImpl: async () => new Response("internal error", { status: 500 }) },
      {
        name: "network failure",
        fetchImpl: async () => {
          throw new TypeError("fetch failed")
        },
      },
      { name: "port 4290", fetchImpl: async () => new Response("connect failed on port 4290", { status: 502 }) },
      {
        name: "rate limit config invalid",
        fetchImpl: async () => new Response(JSON.stringify({ message: "rate limit configuration is invalid" }), { status: 500 }),
      },
    ]

    for (const testCase of cases) {
      const cache = createBrokerCredentialCache({
        env: {},
        endpointFor: () => BROKER_URL,
        fetch: testCase.fetchImpl,
      })
      await expect(cache("work", ACCOUNT_PROFILE), testCase.name).rejects.toThrow(/^GWS_UNAVAILABLE:/u)
    }
  })

  it("re-throws RATE_LIMITED from Accounts.ownerOf in broker mode and swallows non-rate-limit failures", async () => {
    let rateLimitCalls = 0
    const rateLimitedAccounts = makeAccountsWithFetch(async () => {
      rateLimitCalls += 1
      return new Response(
        JSON.stringify({ message: "identity host connector token rate limit reached" }),
        { status: 429, headers: { "content-type": "application/json" } },
      )
    })
    await expect(rateLimitedAccounts.ownerOf("work", { sessionId: "sess-rate-limit" })).rejects.toThrow(
      `RATE_LIMITED: the host connector token endpoint answered 429: identity host connector token rate limit reached. Next step: ${RATE_LIMIT_NEXT}`,
    )
    expect(rateLimitCalls).toBe(1)

    const unavailableAccounts = makeAccountsWithFetch(async () => new Response("down", { status: 503 }))
    await expect(unavailableAccounts.ownerOf("work", { sessionId: "sess-rate-limit" })).resolves.toBeUndefined()
  })
})
