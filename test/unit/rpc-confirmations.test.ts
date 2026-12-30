import { createHash } from "node:crypto"
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { randomUUID } from "node:crypto"
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest"
import type { Plugin } from "@opencode/plugin"
import { register } from "@we-the-rebel-alliance/plugin-contract/register"
import { createIntegrationAccounts } from "../../src/accounts.js"
import { createHandlers } from "../../src/handlers/index.js"
import { manifest, packageVersion } from "../../src/manifest.js"
import { loadConfig } from "../../src/provider/domain/config.js"
import { Runtime } from "../../src/provider/index.js"
import { integrationIds } from "../../src/provider/auth/google.js"
import { installFakeGwscli } from "../support/fake.js"
import { grantLedger, registerHost } from "../support/register-host.js"

/**
 * The five confirmation probes called out for RPC confirmation: accounts_remove, archive_mail, draft_mail, reply_mail
 * and commit_export. Each path gets a valid preview, a refused permission ask, a fresh approved call, duplicate
 * protection and independent synthetic destination state. The provider is the synthetic fake gwscli.
 */

const fake = installFakeGwscli()
const scratch = mkdtempSync(join(tmpdir(), "gws-rpc-confirm-"))
const logPath = join(fake.directory, "rpc-confirm-calls.jsonl")
const statePath = join(fake.directory, "rpc-confirm-state.json")
const ALLOW = [{ action: "*", resource: "*", effect: "allow" as const }]
const SERVICES = ["gmail", "calendar", "chat", "drive", "docs", "sheets", "slides", "tasks", "people"]
const ACCESS_VALUE = "synthetic-confirm-work-value"

const tagOf = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 12)

interface ProbeState {
  gmail?: {
    threads?: Record<string, { id: string; labels: string[] }>
    drafts?: Record<string, unknown>[]
    replies?: Record<string, unknown>[]
    sent?: Record<string, unknown>[]
  }
  drive?: { exports?: { id: string; fileId: string; destinationPath: string; bytes: number }[] }
}

function rawState(): { version: number; accounts: Record<string, ProbeState> } {
  if (!existsSync(statePath)) return { version: 1, accounts: {} }
  return JSON.parse(readFileSync(statePath, "utf8")) as { version: number; accounts: Record<string, ProbeState> }
}

function workState(): ProbeState {
  return rawState().accounts[tagOf(ACCESS_VALUE)] ?? {}
}

function stateText(): string {
  return JSON.stringify(rawState())
}

async function world(options: { journalPath?: string; decline?: string[]; permissions?: readonly { readonly action: string; readonly resource: string; readonly effect: "allow" | "ask" | "deny" }[] } = {}) {
  const declined = new Set(options.decline ?? [])
  const journalPath = options.journalPath ?? join(scratch, `journal-${randomUUID()}.sqlite`)
  const config = loadConfig(
    {
      accounts: {
        work: { mode: "access_token", enabledServices: SERVICES, tokenEnv: "GWS_CONFIRM_WORK", domains: ["example.test"] },
        personal: { mode: "access_token", enabledServices: ["gmail"], tokenEnv: "GWS_CONFIRM_PERSONAL", domains: ["example.test"] },
      },
      binary: { path: fake.binary },
      audit: { enabled: false },
      execution: { allowedReadRoots: [scratch], allowedWriteRoots: [scratch] },
    },
    {},
  )
  const runtime = await Runtime.create(config, {
    pluginVersion: packageVersion,
    projectDirectory: "/home/example/project",
    env: {
      GWS_CONFIRM_WORK: ACCESS_VALUE,
      GWS_CONFIRM_PERSONAL: "synthetic-confirm-personal-value",
      FAKE_GWSCLI_LOG: logPath,
      FAKE_GWSCLI_STATE: statePath,
    },
    approval: async () => "ALLOW_ONCE",
  })
  const handlers = createHandlers({
    runtime,
    manifest,
    version: packageVersion,
    state: { hostVersion: "2.6.7", accountProblems: [] },
    revokeAccount: async () => undefined,
  })
  const host = registerHost({
    permissions: options.permissions ?? ALLOW,
    permissionAssert: async (input) => {
      if (declined.has((input as { action?: string }).action ?? "")) throw new Error("the person declined this change")
    },
  })
  const ledger = grantLedger()
  const registration = await register(host.context, manifest, handlers, {
    execution: { path: journalPath },
    telemetry: { path: join(scratch, `events-${randomUUID()}.jsonl`), version: packageVersion },
    grant: { keys: { keys: {} }, audience: "@we-the-rebel-alliance/gws-plugin", store: ledger.store },
  })
  return {
    host,
    journalPath,
    decline(action: string) {
      declined.add(action)
    },
    allow(action: string) {
      declined.delete(action)
    },
    preview: async (method: string, input: Record<string, unknown>) =>
      (await host.call(method, { input: { account: "work", ...input }, consumer: "consumer:test" })) as {
        planId: string
        method: string
        output: Record<string, unknown>
      },
    commit: async (method: string, planId: string) =>
      (await host.call(method, { input: { planId }, consumer: "consumer:test" })) as {
        output: Record<string, unknown>
        trust: string
      },
    async close() {
      await registration.dispose()
      await runtime.close()
    },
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

function pluginContext(options: Record<string, unknown>, storage: { get(key: string): Promise<unknown>; set(key: string, value: unknown): Promise<void> }) {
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

async function accountsWorld(store = makeStorage(), options: { decline?: string[]; alias?: string; add?: boolean; permissions?: readonly { readonly action: string; readonly resource: string; readonly effect: "allow" | "ask" | "deny" }[] } = {}) {
  const declined = new Set(options.decline ?? [])
  const alias = options.alias ?? "a000000000001"
  const configOptions = {
    accounts: {
      work: { mode: "access_token", enabledServices: ["gmail"], tokenEnv: "GWS_CONFIRM_WORK" },
      personal: { mode: "access_token", enabledServices: ["gmail"], tokenEnv: "GWS_CONFIRM_PERSONAL" },
    },
    binary: { path: fake.binary },
    audit: { enabled: false },
    execution: { allowedWriteRoots: [scratch] },
  }
  const config = loadConfig(configOptions, {})
  const ids = integrationIds(config.accounts)
  const { ctx } = pluginContext(configOptions, store.storage)
  let runtime: Runtime | undefined
  const controller = createIntegrationAccounts(ctx, {
    manifest,
    config,
    integrations: ids,
    onSyncAccounts: (accounts, nextIds) => {
      runtime?.syncAccounts(accounts, nextIds)
    },
  })
  runtime = await Runtime.create(config, {
    pluginVersion: packageVersion,
    projectDirectory: "/home/example/project",
    env: {
      GWS_CONFIRM_WORK: ACCESS_VALUE,
      GWS_CONFIRM_PERSONAL: "synthetic-confirm-personal-value",
      FAKE_GWSCLI_LOG: logPath,
    },
    approval: async () => "ALLOW_ONCE",
  })
  await controller.sync()
  const handlers = createHandlers({
    runtime,
    manifest,
    version: packageVersion,
    state: { hostVersion: "2.6.7", accountProblems: [] },
    revokeAccount: async () => undefined,
    addAccount: (input) => controller.add(input),
    removeAccount: (input) => controller.remove(input),
  })
  const host = registerHost({
    permissions: options.permissions ?? ALLOW,
    permissionAssert: async (input) => {
      if (declined.has((input as { action?: string }).action ?? "")) throw new Error("the person declined this change")
    },
  })
  const ledger = grantLedger()
  const registration = await register(host.context, manifest, handlers, {
    execution: { path: join(scratch, `accounts-journal-${randomUUID()}.sqlite`) },
    telemetry: { path: join(scratch, `events-${randomUUID()}.jsonl`), version: packageVersion },
    grant: { keys: { keys: {} }, audience: "@we-the-rebel-alliance/gws-plugin", store: ledger.store },
  })
  const added = options.add === false ? undefined : await controller.add({ alias, label: "Dynamic One", ownerId: "mailto:dynamic-one@example.test" })
  return {
    host,
    controller,
    store,
    alias,
    added,
    decline(action: string) {
      declined.add(action)
    },
    allow(action: string) {
      declined.delete(action)
    },
    profiles: () => controller.profiles().map((entry) => entry.alias).sort(),
    async close() {
      await registration.dispose()
      await controller.dispose()
      await runtime.close()
    },
  }
}

beforeEach(() => {
  rmSync(logPath, { force: true })
  rmSync(statePath, { force: true })
  for (const name of ["declined-export.txt", "approved-export.txt"]) rmSync(join(scratch, name), { force: true })
})

afterAll(() => {
  fake.cleanup()
  rmSync(scratch, { recursive: true, force: true })
})

describe("RPC confirmation probes", () => {
  it("archive_mail refuses a declined ask, approves a fresh plan, replays and restarts with one archive effect", async () => {
    const first = await world({ decline: ["gws.archive_mail"] })
    let planId = ""
    let committed: { output: Record<string, unknown>; trust: string } | undefined
    try {
      const declined = await first.preview("plan_archive_mail", { threadId: "thread-example" })
      await expect(first.commit("archive_mail", declined.planId)).rejects.toMatchObject({ code: "PERMISSION_DENIED" })
      expect(rawState().accounts).toEqual({})
      first.allow("gws.archive_mail")
      const fresh = await first.preview("plan_archive_mail", { threadId: "thread-example" })
      committed = await first.commit("archive_mail", fresh.planId)
      expect(workState().gmail?.threads?.["thread-example"]).toEqual({ id: "thread-example", labels: ["UNREAD"] })
      expect(workState().gmail?.threads?.["thread-example"]?.labels).not.toContain("INBOX")
      const archivedState = stateText()
      await expect(first.commit("archive_mail", fresh.planId)).resolves.toEqual(committed)
      expect(stateText()).toBe(archivedState)
      planId = fresh.planId
    } finally {
      await first.close()
    }
    const restarted = await world({ journalPath: first.journalPath })
    try {
      await expect(restarted.commit("archive_mail", planId)).resolves.toEqual(committed)
      expect(workState().gmail?.threads?.["thread-example"]).toEqual({ id: "thread-example", labels: ["UNREAD"] })
      expect(workState().gmail?.replies).toEqual([])
    } finally {
      await restarted.close()
    }
  })

  it("draft_mail refuses a declined ask, approves a fresh plan, replays and restarts with one draft", async () => {
    const first = await world({ decline: ["gws.draft_mail"] })
    let planId = ""
    let committed: { output: Record<string, unknown>; trust: string } | undefined
    const input = { to: ["ana.silva@example.test"], subject: "Quarter draft", body: "Draft body." }
    try {
      const declined = await first.preview("plan_draft_mail", input)
      await expect(first.commit("draft_mail", declined.planId)).rejects.toMatchObject({ code: "PERMISSION_DENIED" })
      expect(rawState().accounts).toEqual({})
      first.allow("gws.draft_mail")
      const fresh = await first.preview("plan_draft_mail", input)
      committed = await first.commit("draft_mail", fresh.planId)
      expect(workState().gmail?.drafts).toEqual([
        {
          id: "draft-1",
          to: ["ana.silva@example.test"],
          cc: [],
          bcc: [],
          subject: "Quarter draft",
          body: "Draft body.",
        },
      ])
      const draftState = stateText()
      await expect(first.commit("draft_mail", fresh.planId)).resolves.toEqual(committed)
      expect(stateText()).toBe(draftState)
      planId = fresh.planId
    } finally {
      await first.close()
    }
    const restarted = await world({ journalPath: first.journalPath })
    try {
      await expect(restarted.commit("draft_mail", planId)).resolves.toEqual(committed)
      expect(workState().gmail?.drafts).toHaveLength(1)
    } finally {
      await restarted.close()
    }
  })

  it("reply_mail refuses a declined ask, approves a fresh plan, replays and restarts with one reply", async () => {
    const first = await world({ decline: ["gws.reply_mail"] })
    let planId = ""
    let committed: { output: Record<string, unknown>; trust: string } | undefined
    try {
      const declined = await first.preview("plan_reply_mail", { threadId: "thread-example", body: "Thank you." })
      await expect(first.commit("reply_mail", declined.planId)).rejects.toMatchObject({ code: "PERMISSION_DENIED" })
      expect(rawState().accounts).toEqual({})
      first.allow("gws.reply_mail")
      const fresh = await first.preview("plan_reply_mail", { threadId: "thread-example", body: "Thank you." })
      committed = await first.commit("reply_mail", fresh.planId)
      expect(workState().gmail?.replies).toEqual([
        {
          id: "reply-1",
          messageId: "message-thread-example",
          to: ["ana.silva@example.test"],
          body: "Thank you.",
        },
      ])
      const replyState = stateText()
      await expect(first.commit("reply_mail", fresh.planId)).resolves.toEqual(committed)
      expect(stateText()).toBe(replyState)
      planId = fresh.planId
    } finally {
      await first.close()
    }
    const restarted = await world({ journalPath: first.journalPath })
    try {
      await expect(restarted.commit("reply_mail", planId)).resolves.toEqual(committed)
      expect(workState().gmail?.replies).toHaveLength(1)
    } finally {
      await restarted.close()
    }
  })

  it("commit_export refuses a declined ask without a file, approves a fresh destination once, replays and restarts", async () => {
    const declinedDestination = join(scratch, "declined-export.txt")
    const approvedDestination = join(scratch, "approved-export.txt")
    const first = await world({ decline: ["gws.commit_export"] })
    let planId = ""
    let committed: { output: Record<string, unknown>; trust: string } | undefined
    try {
      const declined = await first.preview("plan_export", {
        operation: "drive.download_file_content",
        input: { fileId: "file-example", destinationPath: declinedDestination },
      })
      await expect(first.commit("commit_export", declined.planId)).rejects.toMatchObject({ code: "PERMISSION_DENIED" })
      expect(existsSync(declinedDestination)).toBe(false)
      expect(rawState().accounts).toEqual({})
      first.allow("gws.commit_export")
      const fresh = await first.preview("plan_export", {
        operation: "drive.download_file_content",
        input: { fileId: "file-example", destinationPath: approvedDestination },
      })
      committed = await first.commit("commit_export", fresh.planId)
      expect(readFileSync(approvedDestination, "utf8")).toBe("synthetic export for file-example\n")
      expect(workState().drive?.exports).toEqual([
        {
          id: "export-1",
          fileId: "file-example",
          destinationPath: approvedDestination,
          bytes: statSync(approvedDestination).size,
        },
      ])
      const exportState = stateText()
      await expect(first.commit("commit_export", fresh.planId)).resolves.toEqual(committed)
      expect(stateText()).toBe(exportState)
      planId = fresh.planId
    } finally {
      await first.close()
    }
    const restarted = await world({ journalPath: first.journalPath })
    try {
      await expect(restarted.commit("commit_export", planId)).resolves.toEqual(committed)
      expect(workState().drive?.exports).toHaveLength(1)
      expect(readFileSync(approvedDestination, "utf8")).toBe("synthetic export for file-example\n")
    } finally {
      await restarted.close()
    }
  })

  it("accounts_remove refuses a declined ask, removes only the named dynamic alias once and stays removed after restart", async () => {
    const store = makeStorage()
    const first = await accountsWorld(store, { decline: ["gws.accounts_remove"] })
    let alias = ""
    try {
      alias = first.added!.alias
      expect(first.profiles()).toEqual(["a000000000001", "personal", "work"])
      await expect(
        first.host.call("accounts_remove", { input: { alias }, consumer: "consumer:test" }),
      ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })
      expect(first.profiles()).toContain(alias)
      expect((store.data.get("accounts.dynamic.v1") as { alias: string }[]).map((entry) => entry.alias)).toContain(alias)

      first.allow("gws.accounts_remove")
      const removed = (await first.host.call("accounts_remove", {
        input: { alias },
        consumer: "consumer:test",
      })) as { alias: string; name: string; removed: boolean; problems: string[] }
      expect(removed).toEqual({ alias, name: `gws-${alias}`, removed: true, problems: [] })
      expect(first.profiles()).toEqual(["personal", "work"])
      expect((store.data.get("accounts.dynamic.v1") as { alias: string }[]).map((entry) => entry.alias)).not.toContain(alias)
      await expect(
        first.host.call("accounts_remove", { input: { alias }, consumer: "consumer:test" }),
      ).rejects.toMatchObject({ code: "ACCOUNT_UNKNOWN" })
      expect(first.profiles()).toEqual(["personal", "work"])
    } finally {
      await first.close()
    }

    const restarted = await accountsWorld(store, { alias, add: false })
    try {
      expect(restarted.profiles()).toEqual(["personal", "work"])
    } finally {
      await restarted.close()
    }
  })
  it("denies all five RPC confirmation probes under a deny rule without touching a destination", async () => {
    const cases: readonly { planMethod: string; commitMethod: string; input: Record<string, unknown> }[] = [
      { planMethod: "plan_archive_mail", commitMethod: "archive_mail", input: { threadId: "thread-example" } },
      { planMethod: "plan_draft_mail", commitMethod: "draft_mail", input: { to: ["ana.silva@example.test"], subject: "Denied draft", body: "Body." } },
      { planMethod: "plan_reply_mail", commitMethod: "reply_mail", input: { threadId: "thread-example", body: "Thank you." } },
      {
        planMethod: "plan_export",
        commitMethod: "commit_export",
        input: {
          operation: "drive.download_file_content",
          input: { fileId: "file-example", destinationPath: join(scratch, "denied-export.txt") },
        },
      },
    ]
    for (const entry of cases) {
      const denied = await world({
        permissions: [...ALLOW, { action: `gws.${entry.commitMethod}`, resource: "*", effect: "deny" as const }],
      })
      try {
        const plan = await denied.preview(entry.planMethod, entry.input)
        await expect(denied.commit(entry.commitMethod, plan.planId)).rejects.toMatchObject({ code: "PERMISSION_DENIED" })
        expect(rawState().accounts).toEqual({})
        if (entry.commitMethod === "commit_export") expect(existsSync(join(scratch, "denied-export.txt"))).toBe(false)
      } finally {
        await denied.close()
      }
    }

    const store = makeStorage()
    const deniedAccounts = await accountsWorld(store, {
      permissions: [...ALLOW, { action: "gws.accounts_remove", resource: "*", effect: "deny" as const }],
    })
    try {
      const alias = deniedAccounts.added!.alias
      await expect(
        deniedAccounts.host.call("accounts_remove", { input: { alias }, consumer: "consumer:test" }),
      ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })
      expect(deniedAccounts.profiles()).toContain(alias)
    } finally {
      await deniedAccounts.close()
    }
  })

})
