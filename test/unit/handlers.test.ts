import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import type { MethodCall } from "@we-the-rebel-alliance/plugin-contract/register"
import { createHandlers } from "../../src/handlers/index.js"
import { manifest } from "../../src/manifest.js"
import type { RuntimeStatus } from "../../src/provider/domain/status.js"
import { gmailMcpRemediation } from "../../src/provider/domain/mcp.js"
import { requestedScopes } from "../../src/provider/domain/scopes.js"
import { account, testConfig } from "../support/config.js"

/** The plugin's data root for this file, so no test writes an event into the developer's home. */
const dataRoot = mkdtempSync(join(tmpdir(), "gws-events-"))
beforeAll(() => {
  vi.stubEnv("XDG_DATA_HOME", dataRoot)
})
afterAll(() => {
  vi.unstubAllEnvs()
  rmSync(dataRoot, { recursive: true, force: true })
})

/** Every event the plugin's one log holds, in order. */
function eventLines(): Record<string, unknown>[] {
  try {
    const text = readFileSync(join(dataRoot, "opencode", "plugin-data", "gws", "events.jsonl"), "utf8")
    return text
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line) as Record<string, unknown>)
  } catch {
    return []
  }
}

const status: RuntimeStatus = {
  auditDegraded: false,
  version: "0.0.0",
  binary: { path: "/cache/gws", version: "gws 0.22.5" },
  services: ["gmail"],
  accounts: [
    { alias: "work", mode: "interactive", services: ["gmail"], connected: true, email: "ana@example.test", grantedScopes: ["https://www.googleapis.com/auth/gmail.readonly"] },
    { alias: "personal", mode: "interactive", services: ["drive"], connected: false, needsAuth: true, nextStep: "Sign in again." },
  ],
}

const call = (overrides: Partial<MethodCall> = {}): MethodCall =>
  ({
    sessionID: "session",
    agent: "build",
    messageID: "message",
    id: "call",
    signal: new AbortController().signal,
    progress: async () => undefined,
    account: "work",
    door: "tool",
    traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
    bus: { name: "gws", emit: async () => ({ ok: true }) as const },
    unguardedAgents: async () => ({ ok: true, agents: [] }) as const,
    ...overrides,
  }) as MethodCall

const handlers = (runtime: Record<string, unknown>, state = { hostVersion: "2.6.4", accountProblems: [] as string[] }) =>
  createHandlers({ runtime: { config: testConfig(), ...runtime } as never, manifest, version: "0.0.0", state })

describe("handler table", () => {
  it("has exactly the manifest's register methods, and no pass-through MCP row", () => {
    const declared = Object.keys(manifest.methods).filter((method) => !method.startsWith("mcp:"))
    expect(Object.keys(handlers({})).sort()).toEqual(declared.sort())
  })
})

describe("status", () => {
  it("answers the contract's shape, one entry per alias, with the agents that lack the rules", async () => {
    const table = handlers({ status: async () => status })
    const answer = (await table.status.run({}, call({ unguardedAgents: async () => ({ ok: true, agents: ["build"] }) as const }))) as Record<string, unknown>
    expect(answer).toMatchObject({ name: "gws", version: "0.0.0", state: "needs_sign_in", unguardedAgents: ["build"] })
    expect(answer["accounts"]).toEqual([
      { alias: "work", state: "ready", owner: { id: "mailto:ana@example.test", label: "ana@example.test" } },
      { alias: "personal", state: "needs_sign_in", reason: "Sign in again." },
    ])
  })

  it("reports a registration problem as an error with its next step", async () => {
    const table = handlers({ status: async () => status }, { hostVersion: "2.6.4", accountProblems: ["accounts.work: the integration could not be registered"] })
    const answer = (await table.status.run({}, call())) as Record<string, unknown>
    expect(answer).toMatchObject({ state: "error", nextStep: "accounts.work: the integration could not be registered" })
  })

  it("lists a ready account's shortfalls against the declared methods, and none for one that needs a sign-in", async () => {
    const config = testConfig({
      accounts: {
        work: account({ services: ["gmail", "calendar"] }),
        personal: account({ services: ["gmail", "calendar"], access: { gmail: "write" } }),
      },
    })
    const live: RuntimeStatus = {
      ...status,
      accounts: [
        { alias: "work", mode: "interactive", services: ["gmail", "calendar"], connected: true, email: "ana@example.test", grantedScopes: requestedScopes(["gmail", "calendar"], "read") },
        {
          alias: "personal",
          mode: "interactive",
          services: ["gmail", "calendar"],
          connected: true,
          email: "sam@example.test",
          grantedScopes: requestedScopes(["gmail", "calendar"], { gmail: "write" }),
        },
      ],
    }
    const answer = (await handlers({ status: async () => live, config }).status.run({}, call())) as { accounts: Array<{ alias: string; shortfalls?: unknown }> }
    expect(answer.accounts.find((entry) => entry.alias === "work")?.shortfalls).toEqual(
      expect.arrayContaining([{ what: "Google Calendar: change your events", fix: "sign_in", signIn: { access: "write" } }]),
    )
    expect(answer.accounts.find((entry) => entry.alias === "personal")?.shortfalls).toEqual(
      expect.arrayContaining([{ what: "Google Calendar: change your events", fix: "settings" }]),
    )
  })

  it("warns a ready Gmail account when its Gmail MCP server is not connected, with bounded actionable wording", async () => {
    const config = testConfig({ accounts: { work: account({ services: ["gmail"] }) } })
    const grantedScopes = requestedScopes(["gmail"], "read")
    const cases = [
      ["failed", "settings", ["AI-powered agent", "Google Auth Platform", "gmailmcp.googleapis.com", "gmail.googleapis.com"]],
      ["needs_auth", "sign_in", ["/connect"]],
      ["pending", "none", ["status", "reload"]],
      ["disabled", "none", ["status", "reload"]],
      ["missing", "none", ["status", "reload"]],
    ] as const
    const rawError = "HTTP 403 raw catalogue body"
    for (const [gmailMcp, fix, phrases] of cases) {
      const accountView = {
        alias: "work",
        mode: "interactive" as const,
        services: ["gmail"],
        connected: true,
        email: "ana@example.test",
        grantedScopes,
        gmailMcp,
        rawError,
      }
      const live: RuntimeStatus = { ...status, accounts: [accountView] }
      const answer = (await handlers({ status: async () => live, config }).status.run({}, call())) as {
        accounts: Array<{ alias: string; state: string; shortfalls?: Array<{ what: string; fix: string; signIn?: unknown }> }>
      }
      const entry = answer.accounts.find((account) => account.alias === "work")
      expect(entry?.state, gmailMcp).toBe("ready")
      const expected = gmailMcpRemediation(gmailMcp)
      const warning = entry?.shortfalls?.find((item) => item.what === expected)
      expect(warning, gmailMcp).toEqual({ what: expected, fix })
      expect(warning?.what.length, gmailMcp).toBeLessThanOrEqual(160)
      expect(warning?.what, gmailMcp).not.toMatch(/\bgws_/)
      for (const phrase of phrases) expect(warning?.what, gmailMcp).toContain(phrase)
      expect(JSON.stringify(answer)).not.toContain(rawError)
    }
  })

  it("adds no Gmail MCP warning when connected, unset, headless or Gmail is not enabled", async () => {
    const mcpWarning = gmailMcpRemediation("failed")
    const cases: Array<{ config: ReturnType<typeof testConfig>; account: RuntimeStatus["accounts"][number] }> = [
      {
        config: testConfig({ accounts: { work: account({ services: ["gmail"] }) } }),
        account: { alias: "work", mode: "interactive", services: ["gmail"], connected: true, grantedScopes: requestedScopes(["gmail"], "read"), gmailMcp: "connected" },
      },
      {
        config: testConfig({ accounts: { work: account({ services: ["gmail"] }) } }),
        account: { alias: "work", mode: "interactive", services: ["gmail"], connected: true, grantedScopes: requestedScopes(["gmail"], "read") },
      },
      {
        config: testConfig({ accounts: { work: { mode: "access_token", enabledServices: ["gmail"], tokenEnv: "GWS_TEST_TOKEN" } } }),
        account: { alias: "work", mode: "access_token", services: ["gmail"], connected: true, gmailMcp: "failed" },
      },
      {
        config: testConfig({ accounts: { work: account({ services: ["drive"] }) } }),
        account: { alias: "work", mode: "interactive", services: ["drive"], connected: true, grantedScopes: requestedScopes(["drive"], "read"), gmailMcp: "failed" },
      },
    ]
    for (const [index, { config, account }] of cases.entries()) {
      const live: RuntimeStatus = { ...status, accounts: [account] }
      const answer = (await handlers({ status: async () => live, config }).status.run({}, call())) as {
        accounts: Array<{ alias: string; state: string; shortfalls?: Array<{ what: string }> }>
      }
      const entry = answer.accounts[0]
      expect(entry?.state, String(index)).toBe("ready")
      expect(Boolean(entry?.shortfalls?.some((item) => item.what === mcpWarning)), String(index)).toBe(false)
    }
  })
})

describe("status account events", () => {
  const event = (line: Record<string, unknown>) => {
    const data = line["data"] as Record<string, unknown>
    return { type: line["type"], source: line["source"], account: data["account"], state: data["state"] }
  }

  it("writes one event per account whose state changed, in the contract's envelope, and nothing when it has not", async () => {
    let live = status
    const table = handlers({ status: async () => live })
    const from = eventLines().length

    await table.status.run({}, call())
    expect(eventLines().slice(from).map(event)).toEqual([
      { type: "account.signed_in@1", source: "plugin://gws/0.0.0", account: "work", state: "ready" },
      { type: "account.needs_sign_in@1", source: "plugin://gws/0.0.0", account: "personal", state: "needs_sign_in" },
    ])

    await table.status.run({}, call())
    expect(eventLines()).toHaveLength(from + 2)

    live = {
      ...status,
      accounts: [
        { alias: "work", mode: "interactive", services: ["gmail"], connected: false, needsAuth: true },
        { alias: "personal", mode: "interactive", services: ["drive"], connected: true, email: "sam@example.test" },
      ],
    }
    await table.status.run({}, call())
    expect(eventLines().slice(from + 2).map(event)).toEqual([
      { type: "account.signed_out@1", source: "plugin://gws/0.0.0", account: "work", state: "needs_sign_in" },
      { type: "account.signed_in@1", source: "plugin://gws/0.0.0", account: "personal", state: "ready" },
    ])
  })
})

describe("probe", () => {
  it("names the owner and the source's scopes, and reads no content", async () => {
    const table = handlers({ status: async () => status })
    const answer = (await table.probe.run({ source: "gmail" }, call())) as Record<string, unknown>
    expect(answer).toMatchObject({ source: "gmail", account: "work", owner: { id: "mailto:ana@example.test", label: "ana@example.test" }, trust: "untrusted" })
    expect(answer["scopes"]).toEqual(["https://www.googleapis.com/auth/gmail.readonly"])
  })

  it("refuses an unknown source and an account with no verified sign-in", async () => {
    const table = handlers({ status: async () => status })
    await expect(table.probe.run({ source: "nope" }, call())).rejects.toThrow(/^SOURCE_UNKNOWN: /)
    await expect(table.probe.run({ source: "sheets" }, call())).rejects.toThrow(/^SOURCE_UNKNOWN: /)
    await expect(table.probe.run({ source: "gmail" }, call({ account: "personal" }))).rejects.toThrow(/^NEEDS_SIGN_IN: /)
  })

  it("emits broker connector remediation without /connect for disconnected broker accounts", async () => {
    const signInUrl = "https://id.example.test/v1/connectors/gws/authorize?account=corp"
    const brokerStatus: RuntimeStatus = {
      ...status,
      accounts: [
        { alias: "corp", mode: "broker", services: ["gmail"], connected: false, needsAuth: true, nextStep: `Open ${signInUrl} to authorise.` },
        { alias: "fallback", mode: "broker", services: ["gmail"], connected: false, needsAuth: true },
      ],
    }
    const table = handlers({ status: async () => brokerStatus })
    const errWithUrl = await table.probe.run({ source: "gmail" }, call({ account: "corp" })).then(
      () => undefined,
      (error: Error) => error,
    )
    expect(errWithUrl?.message).toMatch(/^NEEDS_SIGN_IN: /)
    expect(errWithUrl?.message).toContain(signInUrl)
    expect(errWithUrl?.message).not.toMatch(/\/connect\b/)

    const errFallback = await table.probe.run({ source: "gmail" }, call({ account: "fallback" })).then(
      () => undefined,
      (error: Error) => error,
    )
    expect(errFallback?.message).toMatch(/^NEEDS_SIGN_IN: /)
    expect(errFallback?.message).toContain("Authorise Google Workspace for 'fallback'")
    expect(errFallback?.message).not.toContain("/connect")
  })
})

describe("plan and commit", () => {
  const plan = {
    planId: "gws-plan-1",
    expiresAt: "2026-11-20T09:15:00.000Z",
    category: "send",
    preview: { method: "gmail +send", params: { to: ["sam@example.test"] }, recipients: ["sam@example.test"], account: "work", category: "send" },
    dryRun: { ok: true },
  }
  const runtime = {
    inspect: () => ({ account: "work", operation: "gmail.send", service: "gmail", category: "send" }),
    gmailOnMcp: () => false,
    plan: async () => plan,
    commit: async () => ({ ok: true, planId: plan.planId, category: "send", operation: "gmail.send", result: { id: "m1" } }),
  }

  it("refuses an operation whose effective category is another plan's class", async () => {
    const table = handlers(runtime)
    await expect(table.plan_write.run({ operation: "gmail.send" }, call())).rejects.toThrow(/^PLAN_INVALID: plan_write: plan_write plans only write operations/)
  })

  it("hands a covered Gmail operation to the server's tool when the Gmail MCP server is connected", async () => {
    const table = handlers({ ...runtime, gmailOnMcp: () => true, visibleServices: () => new Set(["gmail"]) })
    await expect(table.plan_send.run({ operation: "gmail.send" }, call())).rejects.toThrow(/^UNAVAILABLE: plan_send: .*gws-work_send_message/)
    await expect(table.plan_send.run({ operation: "gmail.users.messages.send" }, call())).rejects.toThrow(/^UNAVAILABLE: plan_send: .*gws-work_send_message/)
    await expect(table.read.run({ operation: "gmail.users.messages.list" }, call())).rejects.toThrow(/^UNAVAILABLE: read: .*gws-work_search_threads/)
    const hidden = (await table.catalog.run({ query: "gmail messages list", include: ["methods"] }, call())) as { entries: Array<{ id: string }> }
    expect(hidden.entries.some((entry) => entry.id === "gmail.users.messages.list")).toBe(false)
  })

  it("keeps covered Gmail operations on the plugin pipeline and in the catalog when the Gmail MCP server is not connected", async () => {
    const reads: string[] = []
    const fallback = {
      ...runtime,
      gmailOnMcp: () => false,
      visibleServices: () => new Set(["gmail"]),
      inspect: (request: { operation: string }) => ({ account: "work", operation: request.operation, service: "gmail", category: "send" }),
      read: async (request: { operation: string }) => {
        reads.push(request.operation)
        return { ok: true, operation: request.operation, category: "read", data: { messages: [] }, truncated: false, trust: "untrusted" }
      },
    }
    const table = handlers(fallback)
    await expect(table.read.run({ operation: "gmail.users.messages.list", fields: "messages(id)" }, call())).resolves.toMatchObject({
      ok: true,
      operation: "gmail.users.messages.list",
    })
    expect(reads).toEqual(["gmail.users.messages.list"])
    await expect(
      table.plan_send.run({ operation: "gmail.users.messages.send", input: { to: "sam@example.test", subject: "s", body: "b" } }, call()),
    ).resolves.toMatchObject({ method: "send", gwsPlanId: "gws-plan-1" })
    const listed = (await table.catalog.run({ query: "gmail messages list", include: ["methods"] }, call())) as { entries: Array<{ id: string }> }
    expect(listed.entries.some((entry) => entry.id === "gmail.users.messages.list")).toBe(true)
  })

  it("plans with the committing method and a preview, and keeps the gws plan id private", async () => {
    const table = handlers(runtime)
    const answer = (await table.plan_send.run({ operation: "gmail.send", input: { to: "sam@example.test", subject: "s", body: "b" } }, call())) as Record<string, unknown>
    expect(answer).toMatchObject({ method: "send", trust: "untrusted", gwsPlanId: "gws-plan-1" })
    expect(answer["reaches"]).toEqual([{ id: "sam@example.test" }])
    expect(JSON.stringify(answer)).not.toContain("planId")
  })

  it("commits the plan and nudges the Gmail source it changes", async () => {
    const emit = vi.fn(async () => ({ ok: true }) as const)
    const table = handlers(runtime)
    const answer = (await table.send.run({}, call({ plan: { gwsPlanId: "gws-plan-1" }, bus: { name: "gws", emit } }))) as Record<string, unknown>
    expect(answer).toEqual({ ok: true, category: "send", operation: "gmail.send", result: { id: "m1" }, trust: "untrusted" })
    expect(emit).toHaveBeenCalledExactlyOnceWith("changed", { capability: "gws.gmail", account: "work", reason: "write" })
  })

  it("emits no nudge when no declared source changes", async () => {
    const emit = vi.fn(async () => ({ ok: true }) as const)
    const table = handlers({ ...runtime, commit: async () => ({ ok: true, planId: "p", category: "write", operation: "drive.files.update", result: {} }) })
    await table.write.run({}, call({ plan: { gwsPlanId: "p" }, bus: { name: "gws", emit } }))
    expect(emit).not.toHaveBeenCalled()
  })

  it("does not nudge a declared source for a Gmail or Calendar settings write", async () => {
    const emit = vi.fn(async () => ({ ok: true }) as const)
    const table = handlers({ ...runtime, commit: async () => ({ ok: true, planId: "p", category: "write", operation: "gmail.users.settings.updateVacation", result: {} }) })
    await table.write.run({}, call({ plan: { gwsPlanId: "p" }, bus: { name: "gws", emit } }))
    expect(emit).not.toHaveBeenCalled()
    const calendar = handlers({ ...runtime, commit: async () => ({ ok: true, planId: "p", category: "write", operation: "calendar.settings.watch", result: {} }) })
    await calendar.write.run({}, call({ plan: { gwsPlanId: "p" }, bus: { name: "gws", emit } }))
    expect(emit).not.toHaveBeenCalled()
  })

  it("emits no nudge for an export of a declared source", async () => {
    const emit = vi.fn(async () => ({ ok: true }) as const)
    const table = handlers({ ...runtime, commit: async () => ({ ok: true, planId: "p", category: "export", operation: "calendar.events.list", result: {} }) })
    await table.export.run({}, call({ plan: { gwsPlanId: "p" }, bus: { name: "gws", emit } }))
    expect(emit).not.toHaveBeenCalled()
  })

  it("refuses a plan whose private id is missing", async () => {
    const table = handlers(runtime)
    await expect(table.send.run({}, call({ plan: {} }))).rejects.toThrow(/^PLAN_INVALID: /)
  })
})

describe("accounts_list and revoke", () => {
  it("lists connected accounts with email, name, scopes and active state, omitting signed-out aliases", async () => {
    const table = handlers({
      status: async () => ({
        ...status,
        accounts: [
          {
            alias: "work",
            mode: "interactive",
            services: ["gmail", "drive"],
            connected: true,
            email: "ana@example.test",
            name: "Ana Work",
            grantedScopes: ["https://www.googleapis.com/auth/gmail.readonly"],
          },
          { alias: "personal", mode: "interactive", services: ["drive"], connected: false, needsAuth: true, nextStep: "Sign in again." },
        ],
      }),
    })
    const listed = await table.accounts_list.run({}, call())
    expect(listed).toEqual({
      accounts: [
        {
          account: "work",
          email: "ana@example.test",
          name: "Ana Work",
          scopes: ["https://www.googleapis.com/auth/gmail.readonly"],
          active: true,
        },
      ],
      trust: "untrusted",
    })
  })

  it("plan_revoke and revoke only clear the targeted alias", async () => {
    const revoked: string[] = []
    const table = createHandlers({
      runtime: { config: testConfig() } as never,
      manifest,
      version: "0.0.0",
      state: { hostVersion: "2.6.4", accountProblems: [] },
      revokeAccount: async (alias) => {
        revoked.push(alias)
      },
    })
    const preview = await table.plan_revoke.run({}, call({ account: "work" }))
    const answer = await table.revoke.run({ planId: "plan_revoke_1" }, call({ account: "work", plan: preview }))
    expect(answer).toEqual({ output: { account: "work", revoked: true }, trust: "untrusted" })
    expect(revoked).toEqual(["work"])
    await expect(table.revoke.run({ planId: "plan_revoke_1" }, call({ account: "personal", plan: preview }))).rejects.toThrow(/^PLAN_INVALID:/)
  })
})
