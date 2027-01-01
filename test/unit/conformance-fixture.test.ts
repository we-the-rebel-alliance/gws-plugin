import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { randomUUID } from "node:crypto"
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest"
import type { Plugin } from "@opencode/plugin"
import { isTrustedSyntheticFixture, syntheticProviderFixture } from "@we-the-rebel-alliance/plugin-contract/conformance"
import type { SyntheticProviderFixtureSpec } from "@we-the-rebel-alliance/plugin-contract/conformance"
import { register } from "@we-the-rebel-alliance/plugin-contract/register"
import { createIntegrationAccounts } from "../../src/accounts.js"
import { createHandlers } from "../../src/handlers/index.js"
import { manifest, packageVersion } from "../../src/manifest.js"
import { loadConfig } from "../../src/provider/domain/config.js"
import { Runtime } from "../../src/provider/index.js"
import { integrationIds } from "../../src/provider/auth/google.js"
import { installFakeGwscli } from "../support/fake.js"
import { grantLedger, registerHost } from "../support/register-host.js"
import {
  GWS_ADDED_DYNAMIC_ALIAS,
  GWS_EXISTING_DYNAMIC_ALIAS,
  GWS_EXPORT_BYTES,
  GWS_EXPORT_CONTENT,
  GWS_EXPORT_SHA256,
  GWS_OLD_ATTACHMENT,
  GWS_PERSONAL_VALUE,
  GWS_SERVICES,
  GWS_WORK_VALUE,
  applyExpectedTransition,
  createGwsSyntheticProviderFixture,
  credentialTag,
  gwsAccountWriteCases,
  gwsActionCases,
  gwsInitialDynamicRecord,
  gwsSyntheticProviderFixtureSpec,
  initialGwsAccount,
  initialGwsState,
  verifyAccountWriteRun,
  verifyActionRun,
  verifyCursorOverlap,
  verifyExportFile,
  verifyNoEffect,
  verifyReplay,
  type GwsCallRecord,
  type GwsPublicSyntheticProviderFixture,
} from "../support/gws-conformance-fixture.js"

/**
 * Programmatic conformance coverage for the Google Workspace plugin, using the actual registered RPC/tool paths and
 * the controlled fake gwscli. The exported fixture factory is built from the caller's trusted syntheticProviderFixture.
 *
 * Contract v0.8.3's generic synthetic worker intercepts fetch, MCP and synthetic integration credentials only. It has no
 * visibility of a spawned gwscli process, local export files, dynamic account storage or revocation callbacks, so the
 * oracle below observes those real paths directly and never manufactures provider effect records.
 */

const fake = installFakeGwscli()
const scratch = mkdtempSync(join(tmpdir(), "gws-conformance-"))
const logPath = join(scratch, "calls.jsonl")
const statePath = join(scratch, "state.json")
const responsesPath = join(scratch, "responses.json")
const journalDir = join(scratch, "journals")
const attachmentPath = join(scratch, "attachment.pdf")
const exportPath = join(scratch, "export.txt")
const ALLOW = [{ action: "*", resource: "*", effect: "allow" as const }]
const ACTION_CASES = gwsActionCases({ attachmentPath, exportPath })
const ACCOUNT_WRITE_CASES = gwsAccountWriteCases()

mkdirSync(journalDir, { recursive: true })
writeFileSync(attachmentPath, "synthetic attachment bytes")

interface HostCallAnswer {
  readonly planId?: string
  readonly method?: string
  readonly output?: unknown
  readonly trust?: string
}

function calls(): GwsCallRecord[] {
  if (!existsSync(logPath)) return []
  const text = readFileSync(logPath, "utf8").trim()
  return text === "" ? [] : text.split("\n").map((line) => JSON.parse(line) as GwsCallRecord)
}

function seedFakeState(state = initialGwsState({ attachmentPath, exportPath })): void {
  const accounts = state["accounts"] as Record<string, unknown>
  writeFileSync(
    statePath,
    `${JSON.stringify(
      {
        version: 1,
        accounts: {
          [credentialTag(GWS_WORK_VALUE)]: accounts["work"],
          [credentialTag(GWS_PERSONAL_VALUE)]: accounts["personal"],
        },
      },
      null,
      2,
    )}\n`,
  )
}

function readFakeState(): { accounts?: Record<string, Record<string, unknown>> } {
  if (!existsSync(statePath)) return {}
  return JSON.parse(readFileSync(statePath, "utf8")) as { accounts?: Record<string, Record<string, unknown>> }
}

function unifiedState(dynamicAliases: readonly string[], revoked = { work: false, personal: false }): Record<string, unknown> {
  const raw = readFakeState()
  const work = raw.accounts?.[credentialTag(GWS_WORK_VALUE)] ?? initialGwsAccount("work")
  const personal = raw.accounts?.[credentialTag(GWS_PERSONAL_VALUE)] ?? initialGwsAccount("personal")
  return {
    accounts: {
      work: { ...work, revoked: revoked.work },
      personal: { ...personal, revoked: revoked.personal },
    },
    accountStore: { dynamicAliases: [...dynamicAliases] },
  }
}

async function openActionWorld(options: { journalPath: string; initialRevoked?: { work: boolean; personal: boolean } }) {
  const revoked = {
    work: options.initialRevoked?.work ?? false,
    personal: options.initialRevoked?.personal ?? false,
  }
  const revokeCalls: string[] = []
  const declined = new Set<string>()
  const credentials: Record<string, string> = {
    work: GWS_WORK_VALUE,
    personal: GWS_PERSONAL_VALUE,
  }
  const config = loadConfig(
    {
      accounts: {
        work: { mode: "interactive", enabledServices: [...GWS_SERVICES], access: "write", domains: ["example.test"] },
        personal: { mode: "interactive", enabledServices: [...GWS_SERVICES], access: "write", domains: ["example.test"] },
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
    env: { FAKE_GWSCLI_LOG: logPath, FAKE_GWSCLI_STATE: statePath },
    tokenProvider: async (account) => {
      const access = credentials[account]
      return access === undefined ? undefined : { access, grantedScopes: [] }
    },
    connection: async (account) => {
      if (account !== "work" && account !== "personal") return { connected: false, needsAuth: false }
      return {
        connected: true,
        needsAuth: false,
        signIn: { access: "write", grantedScopes: [], email: `${account}@example.test` },
      }
    },
    approval: async () => "ALLOW_ONCE",
  })
  const handlers = createHandlers({
    runtime,
    manifest,
    version: packageVersion,
    state: { hostVersion: "2.6.7", accountProblems: [] },
    revokeAccount: async (alias) => {
      revokeCalls.push(alias)
      if (alias === "work" || alias === "personal") revoked[alias] = true
      await runtime.purgeAccount(alias)
    },
  })
  const host = registerHost({
    permissions: ALLOW,
    permissionAssert: async (input) => {
      const action = (input as { action?: string }).action ?? ""
      if (declined.has(action)) throw new Error("the person declined this change")
    },
  })
  const registration = await register(host.context, manifest, handlers, {
    execution: { path: options.journalPath },
    telemetry: { path: join(scratch, `events-${randomUUID()}.jsonl`), version: packageVersion },
    grant: { keys: { keys: {} }, audience: "@we-the-rebel-alliance/gws-plugin", store: grantLedger().store },
  })
  const dynamicAliases = [GWS_EXISTING_DYNAMIC_ALIAS]
  return {
    host,
    revoked,
    revokeCalls,
    decline: (action: string) => declined.add(action),
    allow: (action: string) => declined.delete(action),
    observeState: () => unifiedState(dynamicAliases, revoked),
    calls,
    preview: async (method: string, input: Readonly<Record<string, unknown>>) =>
      (await host.call(method, { input: { account: "work", ...input }, consumer: "consumer:test" })) as HostCallAnswer,
    commit: async (method: string, planId: string) =>
      (await host.call(method, { input: { planId }, consumer: "consumer:test" })) as { output: unknown; trust: string },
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

function pluginContext(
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
    mcp: { transform: async () => undefined, reload: vi.fn(async () => undefined) },
    storage,
  } as unknown as Plugin.Context
  return { ctx }
}

function storedDynamicAliases(store: ReturnType<typeof makeStorage>): string[] {
  const records = store.data.get("accounts.dynamic.v1")
  return Array.isArray(records) ? records.map((entry) => String((entry as { alias?: unknown }).alias ?? "")) : []
}

async function openAccountWorld(store: ReturnType<typeof makeStorage>) {
  const declined = new Set<string>()
  const options = {
    accounts: {
      work: { mode: "interactive", enabledServices: [...GWS_SERVICES], access: "write" },
      personal: { mode: "interactive", enabledServices: [...GWS_SERVICES], access: "write" },
    },
    binary: { path: fake.binary },
    audit: { enabled: false },
    execution: { allowedReadRoots: [scratch], allowedWriteRoots: [scratch] },
  }
  const config = loadConfig(options, {})
  const ids = integrationIds(config.accounts)
  const { ctx } = pluginContext(options, store.storage)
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
    env: { FAKE_GWSCLI_LOG: logPath, FAKE_GWSCLI_STATE: statePath },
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
    permissions: ALLOW,
    permissionAssert: async (input) => {
      if (declined.has((input as { action?: string }).action ?? "")) throw new Error("the person declined this change")
    },
  })
  const registration = await register(host.context, manifest, handlers, {
    execution: { path: join(journalDir, `accounts-${randomUUID()}.sqlite`) },
    telemetry: { path: join(scratch, `events-${randomUUID()}.jsonl`), version: packageVersion },
    grant: { keys: { keys: {} }, audience: "@we-the-rebel-alliance/gws-plugin", store: grantLedger().store },
  })
  return {
    host,
    controller,
    store,
    profiles: () => controller.profiles().map((entry) => entry.alias).sort(),
    decline: (action: string) => declined.add(action),
    allow: (action: string) => declined.delete(action),
    observeState: () => unifiedState(storedDynamicAliases(store)),
    async close() {
      await registration.dispose()
      await controller.dispose()
      await runtime!.close()
    },
  }
}

async function openCursorWorld(journalPath: string) {
  const config = loadConfig(
    {
      accounts: {
        work: { mode: "access_token", enabledServices: [...GWS_SERVICES], tokenEnv: "GWS_CONFORMANCE_CURSOR_WORK" },
        personal: { mode: "access_token", enabledServices: ["gmail"], tokenEnv: "GWS_CONFORMANCE_CURSOR_PERSONAL" },
      },
      binary: { path: fake.binary },
      audit: { enabled: false },
    },
    {},
  )
  const runtime = await Runtime.create(config, {
    pluginVersion: packageVersion,
    projectDirectory: "/home/example/project",
    env: {
      GWS_CONFORMANCE_CURSOR_WORK: GWS_WORK_VALUE,
      GWS_CONFORMANCE_CURSOR_PERSONAL: GWS_PERSONAL_VALUE,
      FAKE_GWSCLI_LOG: logPath,
      FAKE_GWSCLI_RESPONSES: responsesPath,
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
  const host = registerHost({ permissions: ALLOW })
  const registration = await register(host.context, manifest, handlers, {
    execution: { path: journalPath },
    telemetry: { path: join(scratch, `events-${randomUUID()}.jsonl`), version: packageVersion },
    grant: { keys: { keys: {} }, audience: "@we-the-rebel-alliance/gws-plugin", store: grantLedger().store },
  })
  return {
    async events(input: Record<string, unknown>) {
      return (await host.call("events_list", {
        input: { account: "work", ...input },
        consumer: "consumer:test",
      })) as {
        source: string
        account: string
        events: (Record<string, unknown> & { external_id: string; account: string })[]
        cursor: string
        more: boolean
      }
    },
    async close() {
      await registration.dispose()
      await runtime.close()
    },
  }
}

async function eventsInFreshRuntime(journalPath: string, input: Record<string, unknown>) {
  const fresh = await openCursorWorld(journalPath)
  try {
    return await fresh.events(input)
  } finally {
    await fresh.close()
  }
}

function writeResponses(next: Record<string, unknown>): void {
  writeFileSync(responsesPath, `${JSON.stringify(next, null, 2)}\n`)
}

function mailThread(id: string, ageMs: number) {
  return {
    id,
    threadId: id,
    messages: [
      {
        id: `message-${id}`,
        threadId: id,
        internalDate: String(Date.now() - ageMs),
        headers: { from: "Ana <ana@example.test>", to: "Sam <sam@example.test>", subject: `Subject ${id}` },
        snippet: `Snippet ${id}`,
        labelIds: ["INBOX"],
      },
    ],
  }
}

function driveFile(id: string, ageMs: number) {
  return {
    id,
    name: `${id}.pdf`,
    mimeType: "application/pdf",
    modifiedTime: new Date(Date.now() - ageMs).toISOString(),
    owners: [{ emailAddress: "ana@example.test" }],
    webViewLink: `https://drive.google.com/file/d/${id}/view`,
  }
}

function calendarItem(id: string, atMs: number) {
  return {
    id,
    status: "confirmed",
    summary: `Event ${id}`,
    start: { dateTime: new Date(atMs).toISOString() },
    end: { dateTime: new Date(atMs + 3_600_000).toISOString() },
    organizer: { email: "ana@example.test" },
    attendees: [{ email: "ana@example.test", self: true, responseStatus: "accepted" }],
  }
}

function chatMessage(id: string, ageMs: number) {
  return {
    id,
    text: `Message ${id}`,
    createTime: new Date(Date.now() - ageMs).toISOString(),
    sender: { email: "sam@example.test", displayName: "Sam" },
  }
}

beforeEach(() => {
  rmSync(logPath, { force: true })
  rmSync(statePath, { force: true })
  rmSync(responsesPath, { force: true })
  rmSync(exportPath, { force: true })
  writeFileSync(attachmentPath, "synthetic attachment bytes")
})

afterAll(() => {
  fake.cleanup()
  rmSync(scratch, { recursive: true, force: true })
})

describe("programmatic conformance fixture and oracle", () => {
  it("exports a typed factory accepting the caller's public syntheticProviderFixture", () => {
    const captured: SyntheticProviderFixtureSpec[] = []
    const builder: GwsPublicSyntheticProviderFixture = (spec) => {
      captured.push(spec)
      return syntheticProviderFixture(spec)
    }
    const fixture = createGwsSyntheticProviderFixture(builder, { attachmentPath, exportPath })
    expect(captured).toHaveLength(1)
    expect(isTrustedSyntheticFixture(fixture)).toBe(true)
    expect(fixture.kind).toBe("synthetic-provider-fixture")
    expect(fixture.plugin).toBe("gws")
    expect(fixture.accounts.map((account) => account.alias)).toEqual(["work", "personal"])
    expect(fixture.accounts.every((account) => account.credential?.startsWith("synthetic-"))).toBe(true)
    expect(captured[0]?.fetch).toBeUndefined()
    expect(captured[0]?.mcp).toBeUndefined()

    const commitMethods = Object.entries(manifest.methods)
      .filter(([name, item]) => item.commits !== undefined && !name.startsWith("mcp:"))
      .map(([name]) => name)
      .sort()
    expect(ACTION_CASES).toHaveLength(30)
    expect(ACTION_CASES.map((entry) => entry.id).sort()).toEqual(manifest.actions.map((action) => action.id).sort())
    expect(ACTION_CASES.map((entry) => entry.commitMethod).sort()).toEqual(commitMethods)
    expect(ACCOUNT_WRITE_CASES.map((entry) => entry.method).sort()).toEqual(["accounts_add", "accounts_remove"])
    for (const entry of ACTION_CASES) {
      expect(captured[0]?.inputs?.[entry.planMethod], `${entry.planMethod} input`).toEqual(entry.planInput)
      expect(fixture.expectedEffects[entry.commitMethod]).toEqual({
        operation: entry.operation ?? "account.revoke",
        account: "work",
        target: entry.target,
        state: entry.expectedState,
      })
    }
    for (const entry of ACCOUNT_WRITE_CASES) {
      expect(captured[0]?.inputs?.[entry.method]).toEqual(entry.input)
      expect(fixture.expectedEffects[entry.method]).toEqual({
        operation: entry.operation,
        account: "work",
        target: entry.target,
        state: entry.expectedState,
      })
    }
    expect(captured[0]?.inputs?.["probe"]).toEqual({})
    expect(captured[0]?.inputs?.["events_list"]).toEqual({ limit: 10 })

    const baseSpec = gwsSyntheticProviderFixtureSpec({ attachmentPath, exportPath })
    const sameBeforeAfter = {
      ...baseSpec,
      expectedEffects: {
        ...baseSpec.expectedEffects,
        send_mail: {
          operation: "gmail.send_message",
          account: "work",
          target: "recipient@example.test",
          state: { path: ["accounts", "work", "gmail", "sent"], before: [], after: [] },
        },
      },
    }
    expect(() => syntheticProviderFixture(sameBeforeAfter)).toThrow(/SYNTHETIC_FIXTURE_INVALID/)
    const missingTarget = {
      ...baseSpec,
      expectedEffects: {
        ...baseSpec.expectedEffects,
        send_mail: {
          operation: "gmail.send_message",
          account: "work",
          target: "missing-target@example.test",
          state: { path: ["accounts", "work", "gmail", "sent"], before: [], after: [] },
        },
      },
    }
    expect(() => syntheticProviderFixture(missingTarget)).toThrow(/SYNTHETIC_FIXTURE_INVALID/)
    const wrongAccount = {
      ...baseSpec,
      expectedEffects: {
        ...baseSpec.expectedEffects,
        send_mail: {
          operation: "gmail.send_message",
          account: "other",
          target: "recipient@example.test",
          state: { path: ["accounts", "work", "gmail", "sent"], after: [] },
        },
      },
    }
    expect(() => syntheticProviderFixture(wrongAccount)).toThrow(/SYNTHETIC_FIXTURE_INVALID/)
  })

  it("observes all 30 action plan/commit pairs across refusal, fresh approval, replay and restart", async () => {
    for (const entry of ACTION_CASES) {
      rmSync(logPath, { force: true })
      rmSync(exportPath, { force: true })
      seedFakeState()
      const journalPath = join(journalDir, `${entry.id}.sqlite`)
      rmSync(journalPath, { force: true })
      let committedState: unknown
      let freshPlanId = ""
      let revokedAfter = { work: false, personal: false }
      const world = await openActionWorld({ journalPath })
      try {
        const initial = initialGwsState({ attachmentPath, exportPath })
        expect(world.observeState(), `${entry.id} initial state`).toEqual(initial)
        const beforePreview = world.observeState()
        const previewCallsBefore = world.calls().length
        const preview = await world.preview(entry.planMethod, entry.planInput)
        const previewPlanId = preview.planId!
        expect(preview.method, `${entry.planMethod} method`).toBe(entry.commitMethod)
        expect(typeof previewPlanId, `${entry.planMethod} planId`).toBe("string")
        expect(world.observeState(), `${entry.planMethod} plans write nothing`).toEqual(beforePreview)
        if (entry.operation !== null) {
          const mutationCalls = world
            .calls()
            .slice(previewCallsBefore)
            .filter((call) => `${call.argv[0]}.${call.argv[1]}` === entry.operation)
          expect(mutationCalls, `${entry.planMethod} preview dispatches no mutation`).toEqual([])
        }

        const permissionAction = `gws.${entry.commitMethod}`
        world.decline(permissionAction)
        const beforeDecline = world.observeState()
        const callsBeforeDecline = world.calls().length
        await expect(world.commit(entry.commitMethod, previewPlanId), `${entry.commitMethod} declined ask`).rejects.toMatchObject({
          code: "PERMISSION_DENIED",
        })
        expect(
          world.host.requested.some(
            (ask) => ask.action === permissionAction && (ask.metadata as { required?: boolean } | undefined)?.required === true,
          ),
          `${entry.commitMethod} asks with required metadata`,
        ).toBe(true)
        verifyNoEffect(beforeDecline, world.observeState(), world.calls().slice(callsBeforeDecline))
        if (entry.id === "gws.export") expect(existsSync(exportPath)).toBe(false)

        world.allow(permissionAction)
        const fresh = await world.preview(entry.planMethod, entry.planInput)
        const freshPlanIdValue = fresh.planId!
        expect(typeof freshPlanIdValue).toBe("string")
        expect(freshPlanIdValue).not.toBe(previewPlanId)
        const beforeCommit = world.observeState()
        const callsBeforeCommit = world.calls().length
        const committed = await world.commit(entry.commitMethod, freshPlanIdValue)
        freshPlanId = freshPlanIdValue
        const commitCalls = world.calls().slice(callsBeforeCommit)
        verifyActionRun(entry, {
          account: "work",
          beforeState: beforeCommit,
          afterState: world.observeState(),
          calls: commitCalls,
          answer: committed,
        })
        const stateAfter = world.observeState() as {
          accounts: { work: Record<string, unknown>; personal: Record<string, unknown> }
        }
        expect(stateAfter.accounts.personal, `${entry.id} leaves the personal alias unchanged`).toEqual(
          initialGwsAccount("personal"),
        )
        expect(
          world.calls().every((call) => call.tokenTag === credentialTag(GWS_WORK_VALUE)),
          `${entry.id} never uses the personal alias token`,
        ).toBe(true)
        if (entry.commitMethod === "commit_revoke") {
          expect(world.revokeCalls).toEqual(["work"])
          expect(stateAfter.accounts.personal["revoked"]).toBe(false)
        }
        if (entry.id === "gws.export") {
          const content = readFileSync(exportPath, "utf8")
          expect(content).toBe(GWS_EXPORT_CONTENT)
          verifyExportFile(exportPath, content, GWS_EXPORT_BYTES, GWS_EXPORT_SHA256)
          expect(statSync(exportPath).size).toBe(GWS_EXPORT_BYTES)
        }
        if (entry.id === "gws.send") {
          const event = ((stateAfter.accounts.work["calendar"] as Record<string, unknown>)["events"] as Record<string, Record<string, unknown>>)["evt-7f3c9a"]
          expect(event?.["attachments"]).toEqual([attachmentPath])
          expect(event?.["attachments"]).not.toContain(GWS_OLD_ATTACHMENT)
        }
        if (entry.id === "gws.drive.share" || entry.id === "gws.share") {
          const permissions = ((stateAfter.accounts.work["drive"] as Record<string, unknown>)["permissions"] as Record<string, unknown>[])
          expect(permissions).toHaveLength(1)
          expect(permissions[0]).not.toHaveProperty("permissionId")
          expect(permissions[0]).not.toHaveProperty("chatSpaceId")
        }
        committedState = world.observeState()

        const beforeReplay = world.observeState()
        const callsBeforeReplay = world.calls().length
        const replayed = await world.commit(entry.commitMethod, freshPlanId)
        verifyReplay(entry, replayed, beforeReplay, world.observeState(), world.calls().slice(callsBeforeReplay))
        expect(world.observeState()).toEqual(beforeReplay)
        if (entry.commitMethod === "commit_revoke") expect(world.revokeCalls).toEqual(["work"])
        if (entry.id === "gws.export") expect(readFileSync(exportPath, "utf8")).toBe(GWS_EXPORT_CONTENT)
        revokedAfter = { ...world.revoked }
      } finally {
        await world.close()
      }

      const restarted = await openActionWorld({ journalPath, initialRevoked: revokedAfter })
      try {
        expect(restarted.observeState(), `${entry.id} state survives restart`).toEqual(committedState)
        const beforeRestartReplay = restarted.observeState()
        const callsBeforeRestart = restarted.calls().length
        const replayed = await restarted.commit(entry.commitMethod, freshPlanId)
        verifyReplay(entry, replayed, beforeRestartReplay, restarted.observeState(), restarted.calls().slice(callsBeforeRestart))
        if (entry.commitMethod === "commit_revoke") expect(restarted.revokeCalls).toEqual([])
        if (entry.id === "gws.export") expect(readFileSync(exportPath, "utf8")).toBe(GWS_EXPORT_CONTENT)
      } finally {
        await restarted.close()
      }
    }
  }, 180_000)
})
describe("account-only writes through the registered admin paths", () => {
  it("accounts_add refuses a declined ask, adds one dynamic alias and survives restart", async () => {
    seedFakeState()
    const store = makeStorage({ "accounts.dynamic.v1": [gwsInitialDynamicRecord()] })
    const entry = ACCOUNT_WRITE_CASES.find((candidate) => candidate.method === "accounts_add")!
    let addedState = ""
    const world = await openAccountWorld(store)
    try {
      const before = world.observeState()
      expect(before).toEqual(initialGwsState())
      world.decline("gws.accounts_add")
      await expect(
        world.host.call("accounts_add", { input: entry.input, consumer: "consumer:test" }),
      ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })
      expect(world.observeState()).toEqual(before)

      world.allow("gws.accounts_add")
      const output = await world.host.call("accounts_add", { input: entry.input, consumer: "consumer:test" })
      verifyAccountWriteRun(entry, before, world.observeState(), output)
      const records = store.data.get("accounts.dynamic.v1") as Record<string, unknown>[]
      const added = records.find((record) => record.alias === GWS_ADDED_DYNAMIC_ALIAS)
      expect(added).toMatchObject({
        alias: GWS_ADDED_DYNAMIC_ALIAS,
        label: "Conformance alias",
        ownerId: "mailto:conformance@example.test",
        profile: { mode: "interactive", access: "read" },
      })
      expect(String(added?.addedAt)).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u)
      expect(world.profiles()).toEqual(
        [GWS_ADDED_DYNAMIC_ALIAS, GWS_EXISTING_DYNAMIC_ALIAS, "personal", "work"].sort(),
      )
      addedState = JSON.stringify(world.observeState())
      await expect(
        world.host.call("accounts_add", { input: entry.input, consumer: "consumer:test" }),
      ).rejects.toMatchObject({ code: "INPUT_INVALID" })
      expect(JSON.stringify(world.observeState())).toBe(addedState)
      expect((store.data.get("accounts.dynamic.v1") as unknown[]).length).toBe(2)
    } finally {
      await world.close()
    }

    const restarted = await openAccountWorld(store)
    try {
      expect(restarted.profiles()).toEqual(
        [GWS_ADDED_DYNAMIC_ALIAS, GWS_EXISTING_DYNAMIC_ALIAS, "personal", "work"].sort(),
      )
      expect(JSON.stringify(restarted.observeState())).toBe(addedState)
      await expect(
        restarted.host.call("accounts_add", { input: entry.input, consumer: "consumer:test" }),
      ).rejects.toMatchObject({ code: "INPUT_INVALID" })
      expect(JSON.stringify(restarted.observeState())).toBe(addedState)
    } finally {
      await restarted.close()
    }
  })

  it("accounts_remove refuses a declined ask, removes only the named alias and keeps static aliases", async () => {
    seedFakeState()
    const store = makeStorage({ "accounts.dynamic.v1": [gwsInitialDynamicRecord()] })
    const entry = ACCOUNT_WRITE_CASES.find((candidate) => candidate.method === "accounts_remove")!
    let removedState = ""
    const world = await openAccountWorld(store)
    try {
      const before = world.observeState()
      expect(before).toEqual(initialGwsState())
      world.decline("gws.accounts_remove")
      await expect(
        world.host.call("accounts_remove", { input: entry.input, consumer: "consumer:test" }),
      ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })
      expect(world.observeState()).toEqual(before)

      world.allow("gws.accounts_remove")
      const output = await world.host.call("accounts_remove", { input: entry.input, consumer: "consumer:test" })
      verifyAccountWriteRun(entry, before, world.observeState(), output)
      expect(world.profiles()).toEqual(["personal", "work"])
      expect(store.data.get("accounts.dynamic.v1")).toEqual([])
      removedState = JSON.stringify(world.observeState())
      await expect(
        world.host.call("accounts_remove", { input: entry.input, consumer: "consumer:test" }),
      ).rejects.toMatchObject({ code: "ACCOUNT_UNKNOWN" })
      expect(JSON.stringify(world.observeState())).toBe(removedState)
      expect(world.profiles()).toEqual(["personal", "work"])
    } finally {
      await world.close()
    }

    const restarted = await openAccountWorld(store)
    try {
      expect(restarted.profiles()).toEqual(["personal", "work"])
      expect(JSON.stringify(restarted.observeState())).toBe(removedState)
    } finally {
      await restarted.close()
    }
  })
})

describe("four cursor sources across restart and real overlap", () => {
  it("gmail resumes after restart and preserves the overlapping thread identity with the new thread", async () => {
    const journalPath = join(journalDir, "cursor-gmail.sqlite")
    rmSync(journalPath, { force: true })
    const oldT1 = mailThread("t1", 0)
    writeResponses({
      "gmail.search_threads": { threads: [oldT1, mailThread("t2", 3_600_000)], nextPageToken: "g1" },
      "gmail.search_threads#g1": { threads: [mailThread("t3", 7_200_000)] },
    })
    const scope = { query: "in:inbox", order: "newest" }
    const first = await eventsInFreshRuntime(journalPath, { source: "gmail", scope, limit: 1 })
    const second = await eventsInFreshRuntime(journalPath, { source: "gmail", scope, cursor: first.cursor, limit: 1 })
    const third = await eventsInFreshRuntime(journalPath, { source: "gmail", scope, cursor: second.cursor, limit: 10 })
    expect(third.events.map((event) => event.external_id)).toEqual(["t3"])
    expect(third.more).toBe(false)
    const walked = new Map(
      [...first.events, ...second.events, ...third.events].map((event) => [event.external_id, event]),
    )
    writeResponses({ "gmail.search_threads": { threads: [oldT1, mailThread("t4", 0)] } })
    const polled = await eventsInFreshRuntime(journalPath, { source: "gmail", scope, cursor: third.cursor, limit: 10 })
    expect(polled.account).toBe("work")
    verifyCursorOverlap(walked, polled.events, { oldId: "t1", newId: "t4" })
    expect(() => verifyCursorOverlap(walked, polled.events.filter((event) => event.external_id !== "t1"), { oldId: "t1", newId: "t4" })).toThrow(/lost overlapping/)
  })

  it("drive resumes after restart and preserves the overlapping file identity with the new file", async () => {
    const journalPath = join(journalDir, "cursor-drive.sqlite")
    rmSync(journalPath, { force: true })
    const since = new Date(Date.now() - 6 * 3_600_000).toISOString()
    const scope = { query: "mimeType = 'application/pdf'" }
    const oldF1 = driveFile("f1", 0)
    writeResponses({
      "drive.search_files": { files: [oldF1, driveFile("f2", 3_600_000)], nextPageToken: "d1" },
      "drive.search_files#d1": { files: [driveFile("f3", 7_200_000)] },
    })
    const first = await eventsInFreshRuntime(journalPath, { source: "drive", scope, since, limit: 1 })
    const second = await eventsInFreshRuntime(journalPath, { source: "drive", scope, cursor: first.cursor, limit: 1 })
    const third = await eventsInFreshRuntime(journalPath, { source: "drive", scope, cursor: second.cursor, limit: 10 })
    expect(third.events.map((event) => event.external_id)).toEqual(["f3"])
    const walked = new Map(
      [...first.events, ...second.events, ...third.events].map((event) => [event.external_id, event]),
    )
    writeResponses({ "drive.search_files": { files: [oldF1, driveFile("f4", 0)] } })
    const polled = await eventsInFreshRuntime(journalPath, { source: "drive", scope, cursor: third.cursor, limit: 10 })
    verifyCursorOverlap(walked, polled.events, { oldId: "f1", newId: "f4" })
    expect(() => verifyCursorOverlap(walked, polled.events.filter((event) => event.external_id !== "f1"), { oldId: "f1", newId: "f4" })).toThrow(/lost overlapping/)
  })

  it("calendar resumes historical chunks after restart and preserves the overlapping event identity", async () => {
    const journalPath = join(journalDir, "cursor-calendar.sqlite")
    rmSync(journalPath, { force: true })
    const now = Date.now()
    const since = new Date(now - 2 * 24 * 3_600_000).toISOString()
    const scope = { calendars: ["primary"] }
    const oldE1 = calendarItem("e1", now + 3_600_000)
    const calendars = { calendars: [{ id: "primary", primary: true, timeZone: "UTC", accessRole: "owner" }] }
    writeResponses({ "calendar.list_calendars": calendars, "calendar.list_events": { items: [oldE1] } })
    const first = await eventsInFreshRuntime(journalPath, { source: "calendar", scope, since, limit: 10 })
    writeResponses({
      "calendar.list_calendars": calendars,
      "calendar.list_events": { items: [calendarItem("e2", now - 36 * 3_600_000)] },
    })
    const second = await eventsInFreshRuntime(journalPath, { source: "calendar", scope, cursor: first.cursor, limit: 10 })
    expect(second.events.map((event) => event.external_id)).toEqual(["primary:e2"])
    const walked = new Map(
      [...first.events, ...second.events].map((event) => [event.external_id, event]),
    )
    writeResponses({
      "calendar.list_calendars": calendars,
      "calendar.list_events": { items: [oldE1, calendarItem("e3", now + 2 * 3_600_000)] },
    })
    const polled = await eventsInFreshRuntime(journalPath, { source: "calendar", scope, cursor: second.cursor, limit: 10 })
    verifyCursorOverlap(walked, polled.events, { oldId: "primary:e1", newId: "primary:e3" })
    expect(() => verifyCursorOverlap(walked, polled.events.filter((event) => event.external_id !== "primary:e1"), { oldId: "primary:e1", newId: "primary:e3" })).toThrow(/lost overlapping/)
  })

  it("chat resumes conversations after restart and preserves the overlapping message identity", async () => {
    const journalPath = join(journalDir, "cursor-chat.sqlite")
    rmSync(journalPath, { force: true })
    const since = new Date(Date.now() - 24 * 3_600_000).toISOString()
    const oldM1 = chatMessage("spaces/AAAA/messages/m1", 10_000)
    writeResponses({
      "chat.search_conversations": { spaces: [{ name: "spaces/AAAA" }, { name: "spaces/BBBB" }] },
      "chat.list_messages": {
        messages: [oldM1, chatMessage("spaces/AAAA/messages/m2", 20_000)],
        nextPageToken: "m1",
      },
      "chat.list_messages#m1": { messages: [chatMessage("spaces/AAAA/messages/m3", 30_000)] },
    })
    const first = await eventsInFreshRuntime(journalPath, { source: "chat", since, limit: 1 })
    const second = await eventsInFreshRuntime(journalPath, { source: "chat", since, cursor: first.cursor, limit: 1 })
    const third = await eventsInFreshRuntime(journalPath, { source: "chat", since, cursor: second.cursor, limit: 10 })
    expect(third.events.map((event) => event.external_id)).toEqual(["spaces/AAAA/messages/m3"])
    writeResponses({
      "chat.search_conversations": { spaces: [{ name: "spaces/AAAA" }, { name: "spaces/BBBB" }] },
      "chat.list_messages": { messages: [chatMessage("spaces/BBBB/messages/b1", 5_000)] },
    })
    const fourth = await eventsInFreshRuntime(journalPath, { source: "chat", since, cursor: third.cursor, limit: 10 })
    expect(fourth.events.map((event) => event.external_id)).toEqual(["spaces/BBBB/messages/b1"])
    const walked = new Map(
      [...first.events, ...second.events, ...third.events, ...fourth.events].map((event) => [event.external_id, event]),
    )
    writeResponses({
      "chat.search_conversations": { spaces: [{ name: "spaces/AAAA" }] },
      "chat.list_messages": { messages: [oldM1, chatMessage("spaces/AAAA/messages/new", 0)] },
    })
    const polled = await eventsInFreshRuntime(journalPath, { source: "chat", since, cursor: fourth.cursor, limit: 10 })
    verifyCursorOverlap(walked, polled.events, { oldId: "spaces/AAAA/messages/m1", newId: "spaces/AAAA/messages/new" })
    expect(() => verifyCursorOverlap(walked, polled.events.filter((event) => event.external_id !== "spaces/AAAA/messages/m1"), { oldId: "spaces/AAAA/messages/m1", newId: "spaces/AAAA/messages/new" })).toThrow(/lost overlapping/)
  })

  it("keeps the second alias out of work cursor replies", async () => {
    const journalPath = join(journalDir, "cursor-isolation.sqlite")
    rmSync(journalPath, { force: true })
    writeResponses({ "gmail.search_threads": { threads: [mailThread("t1", 0)] } })
    const first = await eventsInFreshRuntime(journalPath, { source: "gmail", limit: 10 })
    expect(first.account).toBe("work")
    expect(calls().every((call) => call.tokenTag === credentialTag(GWS_WORK_VALUE))).toBe(true)
  })
})

describe("deliberate wrong-answer controls", () => {
  it("catches extra effects, declined effects, wrong accounts, wrong results, missing removals and cursor gaps", () => {
    const send = ACTION_CASES.find((entry) => entry.id === "gws.mail.send")!
    const before = initialGwsState({ attachmentPath, exportPath })
    const after = applyExpectedTransition(before, send.expectedState)
    const call: GwsCallRecord = {
      argv: send.expectedArgv!,
      tokenPresent: true,
      tokenTag: credentialTag(GWS_WORK_VALUE),
      tokenInArgv: false,
      telemetry: "0",
    }
    const answer = { output: send.expectedCommitOutput, trust: "untrusted" }
    verifyActionRun(send, { account: "work", beforeState: before, afterState: after, calls: [call], answer })

    expect(() =>
      verifyActionRun(send, { account: "work", beforeState: before, afterState: after, calls: [call, call], answer }),
    ).toThrow(/dispatch count/)
    expect(() =>
      verifyActionRun(send, {
        account: "work",
        beforeState: before,
        afterState: after,
        calls: [{ ...call, tokenTag: credentialTag(GWS_PERSONAL_VALUE) }],
        answer,
      }),
    ).toThrow(/account token separation/)
    expect(() => verifyActionRun(send, { account: "personal", beforeState: before, afterState: after, calls: [call], answer })).toThrow(
      /account/,
    )
    expect(() =>
      verifyActionRun(send, {
        account: "work",
        beforeState: before,
        afterState: after,
        calls: [call],
        answer: { ...answer, output: { ...send.expectedCommitOutput, result: { id: "wrong-result" } } },
      }),
    ).toThrow(/returned output/)

    const undeclared = JSON.parse(JSON.stringify(after)) as { accounts: { personal: { revoked: boolean } } }
    undeclared.accounts.personal.revoked = true
    expect(() =>
      verifyActionRun(send, { account: "work", beforeState: before, afterState: undeclared, calls: [call], answer }),
    ).toThrow(/complete state readback/)
    expect(() => verifyNoEffect(before, after, [])).toThrow(/changed complete synthetic state/)
    expect(() => verifyNoEffect(before, before, [call])).toThrow(/dispatched a provider subprocess/)
    expect(() => verifyReplay(send, answer, after, after, [call])).toThrow(/dispatched a provider subprocess/)
    expect(() => verifyReplay(send, answer, after, before, [])).toThrow(/changed complete synthetic state/)

    const calendar = ACTION_CASES.find((entry) => entry.id === "gws.send")!
    const calendarAfter = applyExpectedTransition(before, calendar.expectedState) as {
      accounts: { work: { calendar: { events: Record<string, { attachments: string[] }> } } }
    }
    const missingRemoval = JSON.parse(JSON.stringify(calendarAfter)) as typeof calendarAfter
    missingRemoval.accounts.work.calendar.events["evt-7f3c9a"]!.attachments = [GWS_OLD_ATTACHMENT, attachmentPath]
    expect(() =>
      verifyActionRun(calendar, {
        account: "work",
        beforeState: before,
        afterState: missingRemoval,
        calls: [
          {
            argv: calendar.expectedArgv!,
            tokenPresent: true,
            tokenTag: credentialTag(GWS_WORK_VALUE),
            tokenInArgv: false,
            telemetry: "0",
          },
        ],
        answer: { output: calendar.expectedCommitOutput, trust: "untrusted" },
      }),
    ).toThrow(/complete state readback/)

    const sheets = ACTION_CASES.find((entry) => entry.id === "gws.sheets.append")!
    const sheetAfter = applyExpectedTransition(before, sheets.expectedState) as {
      accounts: { work: { sheets: { spreadsheets: Record<string, { sheets: Record<string, { rows: string[][] }> }> } } }
    }
    const missingRow = JSON.parse(JSON.stringify(sheetAfter)) as typeof sheetAfter
    missingRow.accounts.work.sheets.spreadsheets["sheet-example"]!.sheets.Sheet1!.rows = [["Header"]]
    expect(() =>
      verifyActionRun(sheets, {
        account: "work",
        beforeState: before,
        afterState: missingRow,
        calls: [
          {
            argv: sheets.expectedArgv!,
            tokenPresent: true,
            tokenTag: credentialTag(GWS_WORK_VALUE),
            tokenInArgv: false,
            telemetry: "0",
          },
        ],
        answer: { output: sheets.expectedCommitOutput, trust: "untrusted" },
      }),
    ).toThrow(/complete state readback/)

    expect(() => verifyExportFile(exportPath, GWS_EXPORT_CONTENT.replace("synthetic", "wrong"), GWS_EXPORT_BYTES, GWS_EXPORT_SHA256)).toThrow()

    const addCase = ACCOUNT_WRITE_CASES.find((entry) => entry.method === "accounts_add")!
    const addAfter = applyExpectedTransition(before, addCase.expectedState) as {
      accountStore: { dynamicAliases: string[] }
    }
    const wrongAccountStore = JSON.parse(JSON.stringify(addAfter)) as typeof addAfter
    wrongAccountStore.accountStore.dynamicAliases = [GWS_ADDED_DYNAMIC_ALIAS]
    expect(() =>
      verifyAccountWriteRun(addCase, before, wrongAccountStore, {
        ...addCase.expectedOutput,
        addedAt: "2027-01-01T00:00:00.000Z",
      }),
    ).toThrow(/complete state readback/)
  })
})

