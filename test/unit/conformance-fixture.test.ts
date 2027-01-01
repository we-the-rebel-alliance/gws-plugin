import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { isTrustedSyntheticFixture, syntheticProviderFixture } from "@we-the-rebel-alliance/plugin-contract/conformance"
import type { SyntheticProviderFixtureSpec } from "@we-the-rebel-alliance/plugin-contract/conformance"
import { makeEvent } from "@we-the-rebel-alliance/plugin-contract/events"
import { register } from "@we-the-rebel-alliance/plugin-contract/register"
import { createFixture } from "../conformance/synthetic-fixture.js"
import { installFakeGwscli } from "../support/fake.js"
import { grantLedger, registerHost } from "../support/register-host.js"
import {
  GWS_ADDED_AT,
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
  credentialTag,
  gwsAccountWriteCases,
  gwsActionCases,
  gwsAddedDynamicRecord,
  gwsInitialDynamicRecord,
  gwsSyntheticProviderFixtureSpec,
  initialGwsAccount,
  initialGwsState,
  verifyAccountWriteRun,
  verifyActionRun,
  verifyCursorPage,
  verifyCursorWalk,
  verifyExportFile,
  verifyNoEffect,
  verifyReplay,
  verifySubprocessAttempts,
  type GwsCallRecord,
  type GwsCursorPageExpectation,
  type GwsPublicSyntheticProviderFixture,
} from "../support/gws-conformance-fixture.js"

/**
 * Programmatic conformance coverage for the Google Workspace plugin, using the actual registered RPC/tool paths and
 * the controlled fake gwscli. The exported fixture factory is built from the caller's public syntheticProviderFixture.
 *
 * Contract v0.8.3's generic synthetic worker intercepts fetch, MCP and synthetic integration credentials only. It has no
 * visibility of a spawned gwscli process, local export files, dynamic account storage or revocation callbacks, so the
 * oracle below observes those real paths directly and never manufactures provider effect records.
 */

const ROOT = join(import.meta.dirname, "..", "..")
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
const PROMPTING_OPERATIONS = new Set(["gmail.send_message", "gmail.reply", "gmail.forward"])
const ENV_KEYS = ["FAKE_GWSCLI_LOG", "FAKE_GWSCLI_STATE", "FAKE_GWSCLI_RESPONSES"] as const

mkdirSync(journalDir, { recursive: true })
writeFileSync(attachmentPath, "synthetic attachment bytes")

interface HostConnection {
  status: "ready" | "needs_auth"
  email: string
}

interface PackedPluginDefinition {
  readonly id: string
  setup(context: unknown, hostRegister?: unknown): Promise<((() => Promise<void>) | undefined) | (() => Promise<void>)>
}

let packed: { readonly plugin: PackedPluginDefinition; readonly entry: string; readonly sha256: string }

interface MethodRegistration {
  readonly integrationID: string
  readonly keys: readonly string[]
  readonly methodId: unknown
  readonly methodType: unknown
  readonly methodLabel: unknown
  readonly methodKeys: readonly string[]
}

interface PermissionExpectation {
  readonly action: string
  readonly decision: "approve" | "deny"
  readonly required?: boolean
}

interface PermissionEvaluation {
  readonly action: string
  readonly resources: readonly string[]
  readonly metadata?: unknown
  readonly save?: readonly string[]
  readonly source?: unknown
  readonly required: boolean
  readonly expected: PermissionExpectation | null
  readonly decision: "approve" | "deny" | "missing"
}

interface FormRecord {
  readonly id: string
  readonly sessionID: string
  readonly title: string
  readonly metadata?: unknown
  readonly fields: readonly unknown[]
  decision: string | null
  gets: number
  cancelCalls: number
}

interface PermissionsHarness {
  mark(): number
  expect(action: string, decision: "approve" | "deny", options?: { required?: boolean }): void
  assertPhase(mark: number, expected: readonly PermissionExpectation[]): void
  assertMissing(mark: number, action: string): void
  pending(): number
}

interface FormHarness {
  mark(): number
  expect(decision: string): void
  assertPhase(mark: number, expected: readonly string[]): void
  assertMissing(mark: number): void
  pending(): number
}

interface CallsSlice {
  readonly calls: readonly GwsCallRecord[]
  readonly network: readonly { readonly url: string; readonly method: string }[]
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function networkOf(): readonly { readonly url: string; readonly method: string }[] {
  return networkAttempts
}

const networkAttempts: { readonly url: string; readonly method: string }[] = []
const originalFetch = globalThis.fetch

function calls(): GwsCallRecord[] {
  if (!existsSync(logPath)) return []
  const text = readFileSync(logPath, "utf8").trim()
  return text === "" ? [] : text.split("\n").map((line) => JSON.parse(line) as GwsCallRecord)
}

function seedFakeState(state = initialGwsState({ attachmentPath, exportPath })): void {
  const accounts = state["accounts"] as Record<string, Record<string, unknown>>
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

function readFakeAccountsExact(): { work: Record<string, unknown>; personal: Record<string, unknown> } {
  assert.equal(existsSync(statePath), true, "fake gwscli state file exists")
  const raw = JSON.parse(readFileSync(statePath, "utf8")) as Record<string, unknown>
  assert.deepStrictEqual(Object.keys(raw).sort(), ["accounts", "version"], "fake state has no unexpected top-level keys")
  assert.equal(raw["version"], 1, "fake state version")
  const accounts = raw["accounts"]
  assert.equal(typeof accounts === "object" && accounts !== null && !Array.isArray(accounts), true, "fake state accounts shape")
  const map = accounts as Record<string, unknown>
  const workKey = credentialTag(GWS_WORK_VALUE)
  const personalKey = credentialTag(GWS_PERSONAL_VALUE)
  assert.deepStrictEqual(Object.keys(map).sort(), [workKey, personalKey].sort(), "fake state has exactly the sibling account records")
  const work = map[workKey]
  const personal = map[personalKey]
  assert.equal(typeof work === "object" && work !== null && !Array.isArray(work), true, "work account record exists")
  assert.equal(typeof personal === "object" && personal !== null && !Array.isArray(personal), true, "personal account record exists")
  return { work: cloneJson(work as Record<string, unknown>), personal: cloneJson(personal as Record<string, unknown>) }
}

function makeStorage(initial: Record<string, unknown> = { "accounts.dynamic.v1": [gwsInitialDynamicRecord()] }) {
  const data = new Map<string, unknown>(Object.entries(initial).map(([key, value]) => [key, cloneJson(value)]))
  return {
    data,
    storage: {
      async get(key: string) {
        return cloneJson(data.get(key))
      },
      async set(key: string, value: unknown) {
        data.set(key, cloneJson(value))
      },
      async delete(key: string) {
        data.delete(key)
      },
      async list(prefix = "") {
        return [...data.keys()].filter((key) => key.startsWith(prefix))
      },
    },
  }
}

function readStorageRecordsExact(store: ReturnType<typeof makeStorage>): Record<string, unknown>[] {
  assert.deepStrictEqual([...store.data.keys()].sort(), ["accounts.dynamic.v1"], "account storage has no unexpected keys")
  const raw = store.data.get("accounts.dynamic.v1")
  assert.equal(Array.isArray(raw), true, "dynamic account storage is an array")
  return cloneJson(raw as Record<string, unknown>[])
}

function defaultHostConnections(): Map<string, HostConnection> {
  return new Map<string, HostConnection>([
    ["work", { status: "ready", email: "work@example.test" }],
    ["personal", { status: "ready", email: "personal@example.test" }],
  ])
}

function createIntegrationHarness(connections: Map<string, HostConnection>) {
  const integrations = new Map<string, { id: string; name: string }>()
  const methods = new Map<string, MethodRegistration>()
  const statusCalls: { alias: string; status: string | null }[] = []
  const reloadCalls: number[] = []
  const aliasOfId = (integrationID: string): string => (integrationID.startsWith("gws-") ? integrationID.slice("gws-".length) : integrationID)
  const ensureConnection = (alias: string): void => {
    if (!connections.has(alias)) connections.set(alias, { status: "ready", email: `${alias}@example.test` })
  }
  const context = {
    async transform(callback: (editor: unknown) => void) {
      callback({
        update(id: string, mutate: (item: { id: string; name: string }) => void) {
          const item = integrations.get(id) ?? { id, name: id }
          mutate(item)
          integrations.set(id, item)
          ensureConnection(aliasOfId(id))
        },
        remove(id: string) {
          integrations.delete(id)
          methods.delete(id)
        },
        method: {
          update(input: Record<string, unknown>) {
            const integrationID = String(input["integrationID"])
            const method = input["method"] as Record<string, unknown> | undefined
            methods.set(integrationID, {
              integrationID,
              keys: Object.keys(input).sort(),
              methodId: method?.["id"],
              methodType: method?.["type"],
              methodLabel: method?.["label"],
              methodKeys: method === undefined ? [] : Object.keys(method).sort(),
            })
          },
        },
      })
      return { dispose: async () => undefined }
    },
    reload: vi.fn(async () => {
      reloadCalls.push(integrations.size)
    }),
    connection: {
      async active(integrationID: string) {
        if (!integrations.has(integrationID)) return undefined
        const alias = aliasOfId(integrationID)
        const connection = connections.get(alias)
        if (connection === undefined) return undefined
        return { id: `connection-${alias}`, integrationID, type: "credential" as const, status: connection.status }
      },
      async resolve(connection: unknown) {
        const record = connection as { integrationID?: string } | null
        const integrationID = typeof record?.integrationID === "string" ? record.integrationID : ""
        const alias = aliasOfId(integrationID)
        const state = connections.get(alias)
        if (state === undefined) return undefined
        const access = alias === "work" ? GWS_WORK_VALUE : alias === "personal" ? GWS_PERSONAL_VALUE : `synthetic-gws-${alias}-value-236`
        return {
          type: "oauth" as const,
          methodID: "google",
          refresh: "",
          access,
          expires: Date.now() + 3_600_000,
          metadata: {
            access: "write",
            requestedScopes: [],
            grantedScopes: [],
            email: state.email,
            domain: "example.test",
          },
        }
      },
      async status(input: { integrationID: string; status?: { status: string; message?: string } }) {
        const alias = aliasOfId(input.integrationID)
        const connection = connections.get(alias)
        if (connection === undefined) return undefined
        if (input.status?.status === "needs_auth") connection.status = "needs_auth"
        else if (input.status === undefined) connection.status = "ready"
        statusCalls.push({ alias, status: input.status?.status ?? null })
        return undefined
      },
    },
    async get(input: { integrationID: string }) {
      const alias = aliasOfId(input.integrationID)
      const connection = connections.get(alias)
      if (connection === undefined) return { data: { connections: [] } }
      return {
        data: {
          connections: [
            {
              type: "credential",
              id: `connection-${alias}`,
              label: connection.email,
              status: { status: connection.status === "needs_auth" ? "needs_auth" : "ready" },
            },
          ],
        },
      }
    },
  }
  return { context, integrations, methods, statusCalls, reloadCalls }
}

function createPermissionHarness(): { harness: PermissionsHarness; assertPermission: (input: unknown) => void } {
  const queue: PermissionExpectation[] = []
  const evaluations: PermissionEvaluation[] = []
  const assertPermission = (raw: unknown): void => {
    const input = raw as {
      readonly action: string
      readonly resources: readonly string[]
      readonly metadata?: { readonly required?: unknown }
      readonly save?: readonly string[]
      readonly source?: unknown
    }
    const required = input.metadata?.required === true
    const expected = queue.shift()
    if (expected === undefined) {
      evaluations.push({
        action: input.action,
        resources: [...input.resources],
        ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
        ...(input.save === undefined ? {} : { save: input.save }),
        ...(input.source === undefined ? {} : { source: input.source }),
        required,
        expected: null,
        decision: "missing",
      })
      throw new Error(`no approval decision was evaluated for ${input.action}`)
    }
    evaluations.push({
      action: input.action,
      resources: [...input.resources],
      ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
      ...(input.save === undefined ? {} : { save: input.save }),
      ...(input.source === undefined ? {} : { source: input.source }),
      required,
      expected,
      decision: expected.decision,
    })
    assert.equal(input.action, expected.action, `permission action ${input.action} matches the recorded approval`)
    if (expected.required !== undefined) {
      assert.equal(required, expected.required, `permission action ${input.action} required metadata`)
    }
    assert.ok(input.resources.length > 0 && input.resources.every((resource) => typeof resource === "string" && resource !== ""), "permission resources are nonempty")
    if (expected.decision === "deny") throw new Error("the person declined this change")
  }
  const harness: PermissionsHarness = {
    mark: () => evaluations.length,
    expect(action, decision, options = {}) {
      queue.push({ action, decision, ...(options.required === undefined ? {} : { required: options.required }) })
    },
    assertPhase(mark, expected) {
      const actual = evaluations.slice(mark).map((entry) => ({
        action: entry.action,
        decision: entry.decision,
        required: entry.required,
        save: entry.save,
      }))
      const wanted = expected.map((entry) => ({
        action: entry.action,
        decision: entry.decision,
        required: entry.required ?? false,
        save: undefined,
      }))
      assert.deepStrictEqual(actual, wanted, "evaluated permission asks and decisions match this phase")
      assert.equal(queue.length, 0, "no unused approval decision remains after the phase")
    },
    assertMissing(mark, action) {
      const actual = evaluations.slice(mark).map((entry) => ({
        action: entry.action,
        decision: entry.decision,
        required: entry.required,
        save: entry.save,
        hasExpected: entry.expected !== null,
      }))
      assert.deepStrictEqual(actual, [{ action, decision: "missing", required: true, save: undefined, hasExpected: false }], "missing approval was evaluated and failed closed")
      assert.equal(queue.length, 0, "no unused approval decision remains after the phase")
    },
    pending: () => queue.length,
  }
  return { harness, assertPermission }
}

function createFormHarness(): { harness: FormHarness; form: Record<string, unknown> } {
  const decisions: string[] = []
  const records: FormRecord[] = []
  const form = {
    async create(input: { sessionID: string; title: string; metadata?: unknown; fields?: readonly unknown[] }) {
      const id = `form-${records.length + 1}`
      const decision = decisions.shift()
      const record: FormRecord = {
        id,
        sessionID: input.sessionID,
        title: input.title,
        ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
        fields: input.fields ?? [],
        decision: decision ?? null,
        gets: 0,
        cancelCalls: 0,
      }
      records.push(record)
      if (decision === undefined) throw new Error("no gwscli approval decision was recorded for this invocation")
      return { id, ...input }
    },
    async get(input: { formID: string }) {
      const record = records.find((candidate) => candidate.id === input.formID)
      if (record === undefined) throw new Error("approval form not found")
      record.gets += 1
      if (record.decision === "cancelled") return { id: record.id, state: { status: "cancelled" } }
      return { id: record.id, state: { status: "answered", answer: { approval_choice: record.decision } } }
    },
    async cancel(input: { formID: string }) {
      const record = records.find((candidate) => candidate.id === input.formID)
      if (record !== undefined) record.cancelCalls += 1
      return undefined
    },
  }
  const harness: FormHarness = {
    mark: () => records.length,
    expect(decision) {
      decisions.push(decision)
    },
    assertPhase(mark, expected) {
      const actual = records.slice(mark).map((record) => ({ title: record.title, decision: record.decision, gets: record.gets > 0, cancelCalls: record.cancelCalls }))
      const wanted = expected.map((decision) => ({ title: "Google Workspace approval required", decision, gets: true, cancelCalls: 0 }))
      assert.deepStrictEqual(actual, wanted, "evaluated gwscli approval forms and once decisions match this phase")
      for (const record of records.slice(mark)) {
        assert.deepStrictEqual(Object.keys(record.fields[0] as Record<string, unknown>).sort(), ["description", "key", "options", "required", "title", "type"])
        const field = record.fields[0] as { key?: unknown; required?: unknown; options?: { value?: unknown }[] }
        assert.equal(field.key, "approval_choice")
        assert.equal(field.required, true)
        assert.deepStrictEqual(field.options?.map((option) => option.value), ["ALLOW_ONCE", "ALLOW_TOOL_ALWAYS", "DENY_ONCE"])
      }
      assert.equal(decisions.length, 0, "no unused gwscli approval decision remains after the phase")
    },
    assertMissing(mark) {
      const actual = records.slice(mark).map((record) => ({ title: record.title, decision: record.decision, gets: record.gets, cancelCalls: record.cancelCalls }))
      assert.deepStrictEqual(actual, [{ title: "Google Workspace approval required", decision: null, gets: 0, cancelCalls: 0 }], "missing gwscli approval failed closed without an answer")
      assert.equal(decisions.length, 0, "no unused gwscli approval decision remains after the phase")
    },
    pending: () => decisions.length,
  }
  return { harness, form }
}

function assertRegistrations(
  integration: ReturnType<typeof createIntegrationHarness>,
  aliases: readonly string[],
): void {
  const expectedIds = aliases.map((alias) => `gws-${alias}`).sort()
  assert.deepStrictEqual([...integration.integrations.keys()].sort(), expectedIds, "registered integration ids are exact")
  for (const alias of aliases) {
    const id = `gws-${alias}`
    const item = integration.integrations.get(id)
    assert.deepStrictEqual(item, { id, name: `Google Workspace (${alias})` }, `integration ${id} has exact name and keys`)
    const method = integration.methods.get(id)
    assert.deepStrictEqual(method, {
      integrationID: id,
      keys: ["authorize", "integrationID", "label", "method", "refresh", "revoke"],
      methodId: "google",
      methodType: "oauth",
      methodLabel: "Sign in with Google",
      methodKeys: ["form", "id", "label", "type"],
    }, `integration ${id} method registration has exact shape`)
  }
  assert.deepStrictEqual([...integration.methods.keys()].sort(), expectedIds, "registered integration methods are exact")
}

async function accountsListExact(world: Awaited<ReturnType<typeof openGwsWorld>>, aliases: readonly string[]) {
  const mark = world.permissions.mark()
  world.permissions.expect("gws.accounts_list", "approve", { required: false })
  const output = await world.host.call("accounts_list", { input: {}, consumer: "consumer:test" })
  world.permissions.assertPhase(mark, [{ action: "gws.accounts_list", decision: "approve", required: false }])
  const emails: Record<string, string> = {
    work: "work@example.test",
    personal: "personal@example.test",
    [GWS_EXISTING_DYNAMIC_ALIAS]: `${GWS_EXISTING_DYNAMIC_ALIAS}@example.test`,
    [GWS_ADDED_DYNAMIC_ALIAS]: `${GWS_ADDED_DYNAMIC_ALIAS}@example.test`,
  }
  const expected = {
    accounts: aliases.map((alias) => ({
      account: alias,
      email: emails[alias],
      name: `Google Workspace (${alias})`,
      scopes: [],
      active: true,
    })),
    trust: "untrusted",
  }
  assert.deepStrictEqual(output, expected, "registered accounts_list exact response")
}

async function openGwsWorld(input: {
  readonly journalPath: string
  readonly store: ReturnType<typeof makeStorage>
  readonly hostConnections: Map<string, HostConnection>
  readonly env?: { readonly responses?: boolean }
}) {
  const previousEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]))
  process.env["FAKE_GWSCLI_LOG"] = logPath
  process.env["FAKE_GWSCLI_STATE"] = statePath
  if (input.env?.responses === true) process.env["FAKE_GWSCLI_RESPONSES"] = responsesPath
  else delete process.env["FAKE_GWSCLI_RESPONSES"]
  const integration = createIntegrationHarness(input.hostConnections)
  const permission = createPermissionHarness()
  const form = createFormHarness()
  const skills: unknown[] = []
  const commands: unknown[] = []
  const host = registerHost({
    permissions: ALLOW,
    permissionAssert: permission.assertPermission,
  })
  const base = host.context as unknown as {
    options: Record<string, unknown>
    app: unknown
    location: unknown
    storage: unknown
    integration: unknown
    mcp: unknown
    skill: unknown
    command: unknown
    session: Record<string, unknown>
  }
  const options = {
    access: "ask-changes",
    accounts: {
      work: { mode: "interactive", enabledServices: [...GWS_SERVICES], access: "write" },
      personal: { mode: "interactive", enabledServices: [...GWS_SERVICES], access: "write" },
    },
    binary: { path: fake.binary },
    audit: { enabled: false },
    execution: { allowedReadRoots: [scratch], allowedWriteRoots: [scratch] },
  }
  base.options = options
  base.app = { version: "2.6.7" }
  base.location = { directory: scratch }
  base.storage = input.store.storage
  base.integration = integration.context
  base.mcp = {
    list: async () => ({ data: [] }),
    transform: async () => ({ dispose: async () => undefined }),
    reload: async () => undefined,
  }
  base.skill = {
    transform: async (callback: (editor: { add(item: unknown): void }) => void) => {
      callback({ add(item) { skills.push(item) } })
      return { dispose: async () => undefined }
    },
  }
  base.command = {
    transform: async (callback: (editor: { add(item: unknown): void }) => void) => {
      callback({ add(item) { commands.push(item) } })
      return { dispose: async () => undefined }
    },
  }
  base.session = {
    ...base.session,
    form: form.form,
    synthetic: async () => undefined,
  }
  const hostRegister = async (_ctx: unknown, manifest: unknown, handlers: unknown, wiring: Record<string, unknown> | undefined) => {
    const given = wiring ?? {}
    return register(host.context, manifest as Parameters<typeof register>[1], handlers as Parameters<typeof register>[2], {
      ...given,
      execution: { path: input.journalPath },
      telemetry: { ...(typeof given["telemetry"] === "object" && given["telemetry"] !== null ? given["telemetry"] : {}), path: join(scratch, `events-${randomUUID()}.jsonl`) },
      grant: { keys: { keys: {} }, audience: "@we-the-rebel-alliance/gws-plugin", store: grantLedger().store },
    })
  }
  let disposed = false
  let dispose: (() => Promise<void>) | undefined
  try {
    dispose = await packed.plugin.setup(host.context, hostRegister)
  } catch (error) {
    for (const key of ENV_KEYS) {
      const value = previousEnv[key]
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    throw error
  }
  const world = {
    host,
    integration,
    permissions: permission.harness,
    forms: form.harness,
    skills,
    commands,
    store: input.store,
    hostConnections: input.hostConnections,
    calls,
    network: networkOf,
    observeState(): Record<string, unknown> {
      const accounts = readFakeAccountsExact()
      const workStatus = input.hostConnections.get("work")?.status
      const personalStatus = input.hostConnections.get("personal")?.status
      assert.ok(workStatus === "ready" || workStatus === "needs_auth", "work connection status is recorded")
      assert.ok(personalStatus === "ready" || personalStatus === "needs_auth", "personal connection status is recorded")
      return {
        accounts: {
          work: { ...accounts.work, revoked: workStatus === "needs_auth" },
          personal: { ...accounts.personal, revoked: personalStatus === "needs_auth" },
        },
        accountStore: { records: readStorageRecordsExact(input.store) },
      }
    },
    async preview(method: string, planInput: Readonly<Record<string, unknown>>) {
      return (await host.call(method, { input: { account: "work", ...planInput }, consumer: "consumer:test" })) as {
        planId?: string
        method?: string
        output?: unknown
        trust?: string
      }
    },
    async commit(method: string, planId: string) {
      return (await host.call(method, { input: { planId }, consumer: "consumer:test" })) as { output: unknown; trust: string }
    },
    async close() {
      if (disposed) return
      disposed = true
      await dispose?.()
      for (const key of ENV_KEYS) {
        const value = previousEnv[key]
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    },
  }
  return world
}

async function openActionWorld(input: {
  readonly journalPath: string
  readonly store: ReturnType<typeof makeStorage>
  readonly hostConnections: Map<string, HostConnection>
}) {
  return openGwsWorld(input)
}

function markCalls(world: Awaited<ReturnType<typeof openGwsWorld>>) {
  return { calls: world.calls().length, network: world.network().length }
}

function callsSince(world: Awaited<ReturnType<typeof openGwsWorld>>, mark: { readonly calls: number; readonly network: number }): CallsSlice {
  return { calls: world.calls().slice(mark.calls), network: world.network().slice(mark.network) }
}

function expectedPreviewAttempts(entry: (typeof ACTION_CASES)[number]) {
  return (entry.expectedPreviewReads ?? []).map((argv) => ({ argv, account: "work" as const }))
}

async function expectFreshEventsPage(
  journalPath: string,
  account: "work" | "personal",
  input: Readonly<Record<string, unknown>>,
  expected: GwsCursorPageExpectation,
): Promise<Record<string, unknown>> {
  const world = await openGwsWorld({
    journalPath,
    store: makeStorage(),
    hostConnections: defaultHostConnections(),
    env: { responses: true },
  })
  try {
    const mark = world.permissions.mark()
    world.permissions.expect("gws.events_list", "approve", { required: false })
    const page = (await world.host.call("events_list", {
      input: { account, ...input },
      consumer: "consumer:test",
    })) as Record<string, unknown>
    world.permissions.assertPhase(mark, [{ action: "gws.events_list", decision: "approve", required: false }])
    verifyCursorPage(page, expected)
    const token = credentialTag(account === "work" ? GWS_WORK_VALUE : GWS_PERSONAL_VALUE)
    assert.ok(world.calls().every((call) => call.tokenTag === token), "every cursor page subprocess uses the requested account token")
    return page
  } finally {
    await world.close()
  }
}

async function expectCursorRefusal(
  input: {
    readonly journalPath: string
    readonly hostConnections?: Map<string, HostConnection>
  },
  account: "work" | "personal",
  request: Readonly<Record<string, unknown>>,
  reason: string,
): Promise<void> {
  const world = await openGwsWorld({
    journalPath: input.journalPath,
    store: makeStorage(),
    hostConnections: input.hostConnections ?? defaultHostConnections(),
    env: { responses: true },
  })
  try {
    const mark = world.permissions.mark()
    const callMark = markCalls(world)
    world.permissions.expect("gws.events_list", "approve", { required: false })
    await expect(
      world.host.call("events_list", { input: { account, ...request }, consumer: "consumer:test" }),
      reason,
    ).rejects.toMatchObject({ code: "CURSOR_INVALID" })
    world.permissions.assertPhase(mark, [{ action: "gws.events_list", decision: "approve", required: false }])
    const slice = callsSince(world, callMark)
    assert.deepStrictEqual(slice.calls, [], `${reason} dispatches no provider subprocess`)
  } finally {
    await world.close()
  }
}

function tamperCursor(cursor: string): string {
  const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as Record<string, unknown>
  parsed["h"] = "0000000000000000"
  return Buffer.from(JSON.stringify(parsed), "utf8").toString("base64url")
}

function writeResponses(next: Record<string, unknown>): void {
  writeFileSync(responsesPath, `${JSON.stringify(next, null, 2)}\n`)
}

function mailThread(id: string, ageMs: number, baseNow: number) {
  return {
    id,
    threadId: id,
    messages: [
      {
        id: `message-${id}`,
        threadId: id,
        internalDate: String(baseNow - ageMs),
        headers: { from: "Ana <ana@example.test>", to: "Sam <sam@example.test>", subject: `Subject ${id}` },
        snippet: `Snippet ${id}`,
        labelIds: ["INBOX"],
      },
    ],
  }
}

function driveFile(id: string, ageMs: number, baseNow: number) {
  return {
    id,
    name: `${id}.pdf`,
    mimeType: "application/pdf",
    modifiedTime: new Date(baseNow - ageMs).toISOString(),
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

function chatMessage(id: string, ageMs: number, baseNow: number) {
  return {
    id,
    text: `Message ${id}`,
    createTime: new Date(baseNow - ageMs).toISOString(),
    sender: { email: "sam@example.test", displayName: "Sam" },
  }
}

function expectedGmailEvent(id: string, ageMs: number, baseNow: number, account: "work" | "personal"): Record<string, unknown> {
  return makeEvent({
    source: "gmail",
    account,
    external_id: id,
    kind: "message",
    occurred_at: new Date(baseNow - ageMs),
    thread: `gmail-thread:${encodeURIComponent(id)}`,
    actors: [
      { role: "from", id: "mailto:ana@example.test" },
      { role: "to", id: "mailto:sam@example.test" },
    ],
    title: `Subject ${id}`,
    text: `Snippet ${id}`,
    url: `https://mail.google.com/mail/u/0/#all/${encodeURIComponent(id)}`,
    labels: ["inbox"],
    ids: { threadId: id, messageId: `message-${id}` },
  }) as unknown as Record<string, unknown>
}

function expectedDriveEvent(id: string, ageMs: number, baseNow: number, account: "work" | "personal"): Record<string, unknown> {
  return makeEvent({
    source: "drive",
    account,
    external_id: id,
    kind: "file",
    occurred_at: new Date(baseNow - ageMs),
    thread: null,
    actors: [{ role: "owner", id: "mailto:ana@example.test" }],
    title: `${id}.pdf`,
    text: "",
    url: `https://drive.google.com/file/d/${id}/view`,
    labels: ["application-pdf"],
    ids: { fileId: id },
  }) as unknown as Record<string, unknown>
}

function expectedCalendarEvent(id: string, atMs: number, account: "work" | "personal"): Record<string, unknown> {
  return makeEvent({
    source: "calendar",
    account,
    external_id: `primary:${id}`,
    kind: "event",
    occurred_at: new Date(atMs),
    thread: null,
    actors: [
      { role: "organizer", id: "mailto:ana@example.test" },
      { role: "self", id: "mailto:ana@example.test" },
    ],
    title: `Event ${id}`,
    text: "",
    url: null,
    labels: ["confirmed", "accepted"],
    ids: { calendarId: "primary", eventId: id },
  }) as unknown as Record<string, unknown>
}

function expectedChatEvent(id: string, ageMs: number, baseNow: number, account: "work" | "personal"): Record<string, unknown> {
  const conversation = id.split("/messages/")[0] ?? "spaces/AAAA"
  return makeEvent({
    source: "chat",
    account,
    external_id: id,
    kind: "message",
    occurred_at: new Date(baseNow - ageMs),
    thread: `chat-space:${conversation}`,
    actors: [{ role: "from", id: "mailto:sam@example.test", name: "Sam" }],
    title: "",
    text: `Message ${id}`,
    url: null,
    labels: [],
    ids: { space: conversation, thread: conversation },
  }) as unknown as Record<string, unknown>
}

const WORK_OWNER = { id: "mailto:work@example.test", label: "work@example.test" }
const PERSONAL_OWNER = { id: "mailto:personal@example.test", label: "personal@example.test" }

beforeAll(async () => {
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
    networkAttempts.push({ url, method: init?.method ?? "GET" })
    throw new Error(`network disabled in conformance test: ${url}`)
  }) as typeof fetch
  const packDir = mkdtempSync(join(scratch, "pack-"))
  const output = execFileSync("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", packDir], {
    cwd: ROOT,
    encoding: "utf8",
    env: { ...process.env, npm_config_offline: "true" },
  })
  const [packedInfo] = JSON.parse(output) as { filename: string }[]
  const tarball = join(packDir, packedInfo!.filename)
  const extractDir = join(packDir, "extract")
  mkdirSync(extractDir)
  execFileSync("tar", ["-xzf", tarball, "-C", extractDir])
  const packageRoot = join(extractDir, "package")
  const entry = join(packageRoot, "dist", "index.js")
  const packedEntryBytes = readFileSync(entry)
  const repoEntryBytes = readFileSync(join(ROOT, "dist", "index.js"))
  if (!packedEntryBytes.equals(repoEntryBytes)) throw new Error("packed dist/index.js bytes differ from the repository dist/index.js")
  const packedPackageBytes = readFileSync(join(packageRoot, "package.json"))
  const repoPackageBytes = readFileSync(join(ROOT, "package.json"))
  if (!packedPackageBytes.equals(repoPackageBytes)) throw new Error("packed package.json bytes differ from the repository package.json")
  const sha256 = createHash("sha256").update(packedEntryBytes).digest("hex")
  const module = (await import(pathToFileURL(entry).href)) as { default?: PackedPluginDefinition }
  const plugin = module.default
  if (plugin === undefined || plugin.id !== "gws" || typeof plugin.setup !== "function") throw new Error("packed entry does not export the gws plugin definition")
  packed = { plugin, entry, sha256 }
})

beforeEach(() => {
  rmSync(logPath, { force: true })
  rmSync(statePath, { force: true })
  rmSync(responsesPath, { force: true })
  rmSync(exportPath, { force: true })
  writeFileSync(attachmentPath, "synthetic attachment bytes")
  networkAttempts.length = 0
})

afterAll(() => {
  globalThis.fetch = originalFetch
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
    const fixture = createFixture(builder, { attachmentPath, exportPath })
    expect(captured).toHaveLength(1)
    expect(isTrustedSyntheticFixture(fixture)).toBe(true)
    expect(fixture.kind).toBe("synthetic-provider-fixture")
    expect(fixture.plugin).toBe("gws")
    expect(fixture.accounts.map((account) => account.alias)).toEqual(["work", "personal"])
    expect(fixture.accounts.every((account) => account.credential?.startsWith("synthetic-"))).toBe(true)
    expect(captured[0]?.fetch).toBeUndefined()
    expect(captured[0]?.mcp).toBeUndefined()
    const defaultFixture = createFixture(undefined, { attachmentPath, exportPath })
    expect(isTrustedSyntheticFixture(defaultFixture)).toBe(true)
    expect(defaultFixture.state).toEqual(fixture.state)
    expect(defaultFixture.expectedEffects).toEqual(fixture.expectedEffects)

    const commitMethods = Object.entries(manifestMethods())
      .filter(([name, item]) => item.commits !== undefined && !name.startsWith("mcp:"))
      .map(([name]) => name)
      .sort()
    expect(ACTION_CASES).toHaveLength(30)
    expect(ACTION_CASES.map((entry) => entry.id).sort()).toEqual(manifestActionIds().sort())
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
        account: entry.account,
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
    expect(packed.sha256).toMatch(/^[0-9a-f]{64}$/u)
    for (const entry of ACTION_CASES) {
      rmSync(logPath, { force: true })
      rmSync(exportPath, { force: true })
      seedFakeState()
      const journalPath = join(journalDir, `${entry.id}.sqlite`)
      rmSync(journalPath, { force: true })
      let committedState: unknown
      let freshPlanId = ""
      const store = makeStorage()
      const hostConnections = defaultHostConnections()
      const world = await openActionWorld({ journalPath, store, hostConnections })
      try {
        expect(world.observeState(), `${entry.id} initial state`).toEqual(initialGwsState({ attachmentPath, exportPath }))
        await accountsListExact(world, ["work", "personal", GWS_EXISTING_DYNAMIC_ALIAS])
        assertRegistrations(world.integration, ["work", "personal", GWS_EXISTING_DYNAMIC_ALIAS])
        expect(world.skills.map((skill) => (skill as { id?: unknown }).id)).toEqual(["gws", "gws-recipes"])
        expect(world.commands.map((command) => (command as { name?: unknown }).name)).toEqual(["gws-install"])
        const beforePreview = world.observeState()
        const previewMark = markCalls(world)
        const previewPermissionMark = world.permissions.mark()
        world.permissions.expect(`gws.${entry.planMethod}`, "approve", { required: false })
        const preview = await world.preview(entry.planMethod, entry.planInput)
        const previewPlanId = preview.planId!
        expect(preview.method, `${entry.planMethod} method`).toBe(entry.commitMethod)
        expect(typeof previewPlanId, `${entry.planMethod} planId`).toBe("string")
        expect(world.observeState(), `${entry.planMethod} plans write nothing`).toEqual(beforePreview)
        assert.deepStrictEqual(callsSince(world, previewMark).calls.length, expectedPreviewAttempts(entry).length, `${entry.planMethod} preview counts every attempt`)
        verifySubprocessAttempts(`${entry.planMethod} preview`, callsSince(world, previewMark).calls, expectedPreviewAttempts(entry))
        assert.deepStrictEqual(callsSince(world, previewMark).network, [], `${entry.planMethod} preview makes no network call`)
        world.permissions.assertPhase(previewPermissionMark, [{ action: `gws.${entry.planMethod}`, decision: "approve", required: false }])

        const permissionAction = `gws.${entry.commitMethod}`
        const declineMark = markCalls(world)
        const declinePermissionMark = world.permissions.mark()
        const declineFormMark = world.forms.mark()
        world.permissions.expect(permissionAction, "deny", { required: true })
        const beforeDecline = world.observeState()
        await expect(world.commit(entry.commitMethod, previewPlanId), `${entry.commitMethod} declined ask`).rejects.toMatchObject({
          code: "PERMISSION_DENIED",
        })
        verifyNoEffect(beforeDecline, world.observeState(), callsSince(world, declineMark).calls)
        assert.deepStrictEqual(callsSince(world, declineMark).calls, [], `${entry.commitMethod} declined ask dispatches no provider subprocess`)
        assert.deepStrictEqual(callsSince(world, declineMark).network, [], `${entry.commitMethod} declined ask makes no network call`)
        world.permissions.assertPhase(declinePermissionMark, [{ action: permissionAction, decision: "deny", required: true }])
        world.forms.assertPhase(declineFormMark, [])
        if (entry.id === "gws.export") expect(existsSync(exportPath)).toBe(false)

        const freshPreviewState = world.observeState()
        const freshPreviewMark = markCalls(world)
        const freshPreviewPermissionMark = world.permissions.mark()
        world.permissions.expect(`gws.${entry.planMethod}`, "approve", { required: false })
        const fresh = await world.preview(entry.planMethod, entry.planInput)
        const freshPlanIdValue = fresh.planId!
        expect(typeof freshPlanIdValue).toBe("string")
        expect(freshPlanIdValue).not.toBe(previewPlanId)
        expect(world.observeState(), `${entry.planMethod} second preview plans write nothing`).toEqual(freshPreviewState)
        assert.deepStrictEqual(callsSince(world, freshPreviewMark).calls.length, expectedPreviewAttempts(entry).length, `${entry.planMethod} second preview counts every attempt`)
        verifySubprocessAttempts(`${entry.planMethod} second preview`, callsSince(world, freshPreviewMark).calls, expectedPreviewAttempts(entry))
        assert.deepStrictEqual(callsSince(world, freshPreviewMark).network, [], `${entry.planMethod} second preview makes no network call`)
        world.permissions.assertPhase(freshPreviewPermissionMark, [{ action: `gws.${entry.planMethod}`, decision: "approve", required: false }])

        const commitMark = markCalls(world)
        const commitPermissionMark = world.permissions.mark()
        const commitFormMark = world.forms.mark()
        world.permissions.expect(permissionAction, "approve", { required: true })
        const prompts = entry.operation !== null && PROMPTING_OPERATIONS.has(entry.operation)
        if (prompts) world.forms.expect("ALLOW_ONCE")
        const beforeCommit = world.observeState()
        const committed = await world.commit(entry.commitMethod, freshPlanIdValue)
        freshPlanId = freshPlanIdValue
        const commitCalls = callsSince(world, commitMark).calls
        verifyActionRun(entry, {
          account: "work",
          beforeState: beforeCommit,
          afterState: world.observeState(),
          calls: commitCalls,
          answer: committed,
        })
        world.permissions.assertPhase(commitPermissionMark, [{ action: permissionAction, decision: "approve", required: true }])
        world.forms.assertPhase(commitFormMark, prompts ? ["ALLOW_ONCE"] : [])
        const commitNetwork = callsSince(world, commitMark).network
        if (entry.commitMethod === "commit_revoke") {
          assert.deepStrictEqual(commitNetwork, [{ url: "https://oauth2.googleapis.com/revoke", method: "POST" }], "revoke attempts only the Google revoke endpoint")
        } else {
          assert.deepStrictEqual(commitNetwork, [], `${entry.id} commit makes no network call`)
        }
        const stateAfter = world.observeState() as {
          accounts: { work: Record<string, unknown>; personal: Record<string, unknown> }
        }
        expect(stateAfter.accounts.personal, `${entry.id} leaves the personal alias unchanged`).toEqual(initialGwsAccount("personal"))
        expect(
          world.calls().every((call) => call.tokenTag === credentialTag(GWS_WORK_VALUE)),
          `${entry.id} never uses the personal alias token`,
        ).toBe(true)
        if (entry.commitMethod === "commit_revoke") {
          expect(stateAfter.accounts.personal["revoked"]).toBe(false)
          expect(world.integration.statusCalls).toEqual([{ alias: "work", status: "needs_auth" }])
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
        await accountsListExact(
          world,
          entry.commitMethod === "commit_revoke"
            ? ["personal", GWS_EXISTING_DYNAMIC_ALIAS]
            : ["work", "personal", GWS_EXISTING_DYNAMIC_ALIAS],
        )
        assertRegistrations(world.integration, ["work", "personal", GWS_EXISTING_DYNAMIC_ALIAS])
        committedState = world.observeState()

        const replayMark = markCalls(world)
        const replayPermissionMark = world.permissions.mark()
        const replayFormMark = world.forms.mark()
        world.permissions.expect(permissionAction, "approve", { required: true })
        const beforeReplay = world.observeState()
        const replayed = await world.commit(entry.commitMethod, freshPlanId)
        verifyReplay(entry, replayed, beforeReplay, world.observeState(), callsSince(world, replayMark).calls)
        assert.deepStrictEqual(callsSince(world, replayMark).calls, [], `${entry.id} replay dispatches no provider subprocess`)
        assert.deepStrictEqual(callsSince(world, replayMark).network, [], `${entry.id} replay makes no network call`)
        world.permissions.assertPhase(replayPermissionMark, [{ action: permissionAction, decision: "approve", required: true }])
        world.forms.assertPhase(replayFormMark, [])
        expect(world.observeState()).toEqual(beforeReplay)
        expect(world.integration.statusCalls).toEqual(
          entry.commitMethod === "commit_revoke" ? [{ alias: "work", status: "needs_auth" }] : [{ alias: "work", status: null }],
        )
        if (entry.id === "gws.export") expect(readFileSync(exportPath, "utf8")).toBe(GWS_EXPORT_CONTENT)
      } finally {
        await world.close()
      }

      const permissionAction = `gws.${entry.commitMethod}`
      const restarted = await openActionWorld({ journalPath, store, hostConnections })
      try {
        expect(restarted.observeState(), `${entry.id} state survives restart`).toEqual(committedState)
        await accountsListExact(
          restarted,
          entry.commitMethod === "commit_revoke"
            ? ["personal", GWS_EXISTING_DYNAMIC_ALIAS]
            : ["work", "personal", GWS_EXISTING_DYNAMIC_ALIAS],
        )
        assertRegistrations(restarted.integration, ["work", "personal", GWS_EXISTING_DYNAMIC_ALIAS])
        const restartMark = markCalls(restarted)
        const restartPermissionMark = restarted.permissions.mark()
        const restartFormMark = restarted.forms.mark()
        restarted.permissions.expect(permissionAction, "approve", { required: true })
        const beforeRestartReplay = restarted.observeState()
        const replayed = await restarted.commit(entry.commitMethod, freshPlanId)
        verifyReplay(entry, replayed, beforeRestartReplay, restarted.observeState(), callsSince(restarted, restartMark).calls)
        assert.deepStrictEqual(callsSince(restarted, restartMark).calls, [], `${entry.id} restart replay dispatches no provider subprocess`)
        assert.deepStrictEqual(callsSince(restarted, restartMark).network, [], `${entry.id} restart replay makes no network call`)
        restarted.permissions.assertPhase(restartPermissionMark, [{ action: permissionAction, decision: "approve", required: true }])
        restarted.forms.assertPhase(restartFormMark, [])
        expect(restarted.integration.statusCalls).toEqual([])
        if (entry.id === "gws.export") expect(readFileSync(exportPath, "utf8")).toBe(GWS_EXPORT_CONTENT)
      } finally {
        await restarted.close()
      }
    }
  }, 180_000)

  it("fails closed on a missing host approval or a missing gwscli form decision", async () => {
    const entry = ACTION_CASES.find((candidate) => candidate.id === "gws.mail.reply")!
    seedFakeState()
    const journalPath = join(journalDir, "missing-approval.sqlite")
    rmSync(journalPath, { force: true })
    const store = makeStorage()
    const hostConnections = defaultHostConnections()
    const world = await openActionWorld({ journalPath, store, hostConnections })
    try {
      const initial = world.observeState()
      const plan = async () => {
        const mark = world.permissions.mark()
        world.permissions.expect(`gws.${entry.planMethod}`, "approve", { required: false })
        const preview = await world.preview(entry.planMethod, entry.planInput)
        world.permissions.assertPhase(mark, [{ action: `gws.${entry.planMethod}`, decision: "approve", required: false }])
        return preview.planId!
      }

      const firstPlanId = await plan()
      const missingHostMark = markCalls(world)
      const missingHostPermissionMark = world.permissions.mark()
      const missingHostFormMark = world.forms.mark()
      await expect(world.commit(entry.commitMethod, firstPlanId), "commit without host approval").rejects.toMatchObject({
        code: "PERMISSION_DENIED",
      })
      expect(world.observeState()).toEqual(initial)
      assert.deepStrictEqual(callsSince(world, missingHostMark).calls, [], "missing host approval dispatches no subprocess")
      assert.deepStrictEqual(callsSince(world, missingHostMark).network, [], "missing host approval makes no network call")
      world.permissions.assertMissing(missingHostPermissionMark, `gws.${entry.commitMethod}`)
      world.forms.assertPhase(missingHostFormMark, [])

      const secondPlanId = await plan()
      const missingFormMark = markCalls(world)
      const missingFormPermissionMark = world.permissions.mark()
      const missingFormDecisionMark = world.forms.mark()
      world.permissions.expect(`gws.${entry.commitMethod}`, "approve", { required: true })
      await expect(world.commit(entry.commitMethod, secondPlanId), "commit with no gwscli form answer").rejects.toMatchObject({
        code: "PERMISSION_DENIED",
      })
      expect(world.observeState()).toEqual(initial)
      verifySubprocessAttempts("missing gwscli form decision", callsSince(world, missingFormMark).calls, [{ argv: entry.expectedArgv!, account: "work" }])
      assert.deepStrictEqual(callsSince(world, missingFormMark).network, [], "missing gwscli approval makes no network call")
      world.permissions.assertPhase(missingFormPermissionMark, [{ action: `gws.${entry.commitMethod}`, decision: "approve", required: true }])
      world.forms.assertMissing(missingFormDecisionMark)

      const thirdPlanId = await plan()
      const freshMark = markCalls(world)
      const freshPermissionMark = world.permissions.mark()
      const freshFormMark = world.forms.mark()
      world.permissions.expect(`gws.${entry.commitMethod}`, "approve", { required: true })
      world.forms.expect("ALLOW_ONCE")
      const before = world.observeState()
      const committed = await world.commit(entry.commitMethod, thirdPlanId)
      verifyActionRun(entry, {
        account: "work",
        beforeState: before,
        afterState: world.observeState(),
        calls: callsSince(world, freshMark).calls,
        answer: committed,
      })
      world.permissions.assertPhase(freshPermissionMark, [{ action: `gws.${entry.commitMethod}`, decision: "approve", required: true }])
      world.forms.assertPhase(freshFormMark, ["ALLOW_ONCE"])
    } finally {
      await world.close()
    }
  })
})

describe("account-only writes through the registered admin paths", () => {
  it("accounts_add refuses a declined ask, adds one dynamic alias and survives restart", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(new Date(GWS_ADDED_AT))
    try {
      seedFakeState()
      const store = makeStorage()
      const hostConnections = defaultHostConnections()
      const entry = ACCOUNT_WRITE_CASES.find((candidate) => candidate.method === "accounts_add")!
      let addedState = ""
      const journalPath = join(journalDir, "accounts-add.sqlite")
      rmSync(journalPath, { force: true })
      const world = await openActionWorld({ journalPath, store, hostConnections })
      try {
        const before = world.observeState()
        expect(before).toEqual(initialGwsState({ attachmentPath, exportPath }))
        await accountsListExact(world, ["work", "personal", GWS_EXISTING_DYNAMIC_ALIAS])
        assertRegistrations(world.integration, ["work", "personal", GWS_EXISTING_DYNAMIC_ALIAS])

        const declineMark = markCalls(world)
        const declinePermissionMark = world.permissions.mark()
        const declineFormMark = world.forms.mark()
        world.permissions.expect("gws.accounts_add", "deny", { required: true })
        await expect(
          world.host.call("accounts_add", { input: entry.input, consumer: "consumer:test" }),
        ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })
        expect(world.observeState()).toEqual(before)
        verifyNoEffect(before, world.observeState(), callsSince(world, declineMark).calls)
        assert.deepStrictEqual(callsSince(world, declineMark).calls, [], "declined accounts_add dispatches no subprocess")
        assert.deepStrictEqual(callsSince(world, declineMark).network, [], "declined accounts_add makes no network call")
        world.permissions.assertPhase(declinePermissionMark, [{ action: "gws.accounts_add", decision: "deny", required: true }])
        world.forms.assertPhase(declineFormMark, [])
        assertRegistrations(world.integration, ["work", "personal", GWS_EXISTING_DYNAMIC_ALIAS])

        const addMark = markCalls(world)
        const addPermissionMark = world.permissions.mark()
        const addFormMark = world.forms.mark()
        world.permissions.expect("gws.accounts_add", "approve", { required: true })
        const output = await world.host.call("accounts_add", { input: entry.input, consumer: "consumer:test" })
        verifyAccountWriteRun(entry, before, world.observeState(), output)
        assert.deepStrictEqual(callsSince(world, addMark).calls, [], "approved accounts_add dispatches no subprocess")
        assert.deepStrictEqual(callsSince(world, addMark).network, [], "approved accounts_add makes no network call")
        world.permissions.assertPhase(addPermissionMark, [{ action: "gws.accounts_add", decision: "approve", required: true }])
        world.forms.assertPhase(addFormMark, [])
        const records = readStorageRecordsExact(store)
        expect(records).toEqual([gwsInitialDynamicRecord(), gwsAddedDynamicRecord()])
        expect(records[0]).toEqual(gwsInitialDynamicRecord())
        expect(records[1]).toEqual({
          alias: GWS_ADDED_DYNAMIC_ALIAS,
          profile: { mode: "interactive", access: "read" },
          label: "Conformance alias",
          ownerId: "mailto:conformance@example.test",
          addedAt: GWS_ADDED_AT,
        })
        expect(world.hostConnections.get(GWS_ADDED_DYNAMIC_ALIAS)).toEqual({
          status: "ready",
          email: `${GWS_ADDED_DYNAMIC_ALIAS}@example.test`,
        })
        await accountsListExact(world, ["work", "personal", GWS_EXISTING_DYNAMIC_ALIAS, GWS_ADDED_DYNAMIC_ALIAS])
        assertRegistrations(world.integration, ["work", "personal", GWS_EXISTING_DYNAMIC_ALIAS, GWS_ADDED_DYNAMIC_ALIAS])
        addedState = JSON.stringify(world.observeState())

        const duplicateMark = markCalls(world)
        const duplicatePermissionMark = world.permissions.mark()
        const duplicateFormMark = world.forms.mark()
        world.permissions.expect("gws.accounts_add", "approve", { required: true })
        await expect(
          world.host.call("accounts_add", { input: entry.input, consumer: "consumer:test" }),
        ).rejects.toMatchObject({ code: "INPUT_INVALID" })
        expect(JSON.stringify(world.observeState())).toBe(addedState)
        assert.deepStrictEqual(callsSince(world, duplicateMark).calls, [], "duplicate accounts_add dispatches no subprocess")
        assert.deepStrictEqual(callsSince(world, duplicateMark).network, [], "duplicate accounts_add makes no network call")
        world.permissions.assertPhase(duplicatePermissionMark, [{ action: "gws.accounts_add", decision: "approve", required: true }])
        world.forms.assertPhase(duplicateFormMark, [])
        expect(readStorageRecordsExact(store)).toEqual([gwsInitialDynamicRecord(), gwsAddedDynamicRecord()])
        await accountsListExact(world, ["work", "personal", GWS_EXISTING_DYNAMIC_ALIAS, GWS_ADDED_DYNAMIC_ALIAS])
        assertRegistrations(world.integration, ["work", "personal", GWS_EXISTING_DYNAMIC_ALIAS, GWS_ADDED_DYNAMIC_ALIAS])
      } finally {
        await world.close()
      }

      const restarted = await openActionWorld({ journalPath, store, hostConnections })
      try {
        expect(JSON.stringify(restarted.observeState())).toBe(addedState)
        await accountsListExact(restarted, ["work", "personal", GWS_EXISTING_DYNAMIC_ALIAS, GWS_ADDED_DYNAMIC_ALIAS])
        assertRegistrations(restarted.integration, ["work", "personal", GWS_EXISTING_DYNAMIC_ALIAS, GWS_ADDED_DYNAMIC_ALIAS])
        const restartMark = markCalls(restarted)
        const restartPermissionMark = restarted.permissions.mark()
        const restartFormMark = restarted.forms.mark()
        restarted.permissions.expect("gws.accounts_add", "approve", { required: true })
        await expect(
          restarted.host.call("accounts_add", { input: entry.input, consumer: "consumer:test" }),
        ).rejects.toMatchObject({ code: "INPUT_INVALID" })
        expect(JSON.stringify(restarted.observeState())).toBe(addedState)
        assert.deepStrictEqual(callsSince(restarted, restartMark).calls, [], "restart duplicate accounts_add dispatches no subprocess")
        assert.deepStrictEqual(callsSince(restarted, restartMark).network, [], "restart duplicate accounts_add makes no network call")
        restarted.permissions.assertPhase(restartPermissionMark, [{ action: "gws.accounts_add", decision: "approve", required: true }])
        restarted.forms.assertPhase(restartFormMark, [])
        expect(readStorageRecordsExact(store)).toEqual([gwsInitialDynamicRecord(), gwsAddedDynamicRecord()])
      } finally {
        await restarted.close()
      }
    } finally {
      vi.useRealTimers()
    }
  })

  it("accounts_remove refuses a declined ask, removes only the named alias and keeps static aliases", async () => {
    seedFakeState()
    const store = makeStorage()
    const hostConnections = defaultHostConnections()
    const entry = ACCOUNT_WRITE_CASES.find((candidate) => candidate.method === "accounts_remove")!
    let removedState = ""
    const journalPath = join(journalDir, "accounts-remove.sqlite")
    rmSync(journalPath, { force: true })
    const world = await openActionWorld({ journalPath, store, hostConnections })
    try {
      const before = world.observeState()
      expect(before).toEqual(initialGwsState({ attachmentPath, exportPath }))
      await accountsListExact(world, ["work", "personal", GWS_EXISTING_DYNAMIC_ALIAS])
      assertRegistrations(world.integration, ["work", "personal", GWS_EXISTING_DYNAMIC_ALIAS])

      const declineMark = markCalls(world)
      const declinePermissionMark = world.permissions.mark()
      const declineFormMark = world.forms.mark()
      world.permissions.expect("gws.accounts_remove", "deny", { required: true })
      await expect(
        world.host.call("accounts_remove", { input: entry.input, consumer: "consumer:test" }),
      ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })
      expect(world.observeState()).toEqual(before)
      verifyNoEffect(before, world.observeState(), callsSince(world, declineMark).calls)
      assert.deepStrictEqual(callsSince(world, declineMark).calls, [], "declined accounts_remove dispatches no subprocess")
      assert.deepStrictEqual(callsSince(world, declineMark).network, [], "declined accounts_remove makes no network call")
      world.permissions.assertPhase(declinePermissionMark, [{ action: "gws.accounts_remove", decision: "deny", required: true }])
      world.forms.assertPhase(declineFormMark, [])
      assertRegistrations(world.integration, ["work", "personal", GWS_EXISTING_DYNAMIC_ALIAS])

      const removeMark = markCalls(world)
      const removePermissionMark = world.permissions.mark()
      const removeFormMark = world.forms.mark()
      world.permissions.expect("gws.accounts_remove", "approve", { required: true })
      const output = await world.host.call("accounts_remove", { input: entry.input, consumer: "consumer:test" })
      verifyAccountWriteRun(entry, before, world.observeState(), output)
      assert.deepStrictEqual(callsSince(world, removeMark).calls, [], "approved accounts_remove dispatches no subprocess")
      assert.deepStrictEqual(callsSince(world, removeMark).network, [], "approved accounts_remove makes no network call")
      world.permissions.assertPhase(removePermissionMark, [{ action: "gws.accounts_remove", decision: "approve", required: true }])
      world.forms.assertPhase(removeFormMark, [])
      expect(readStorageRecordsExact(store)).toEqual([])
      expect((world.observeState()["accounts"] as Record<string, unknown>)["work"]).toEqual(initialGwsAccount("work"))
      expect((world.observeState()["accounts"] as Record<string, unknown>)["personal"]).toEqual(initialGwsAccount("personal"))
      await accountsListExact(world, ["work", "personal"])
      assertRegistrations(world.integration, ["work", "personal"])
      expect(world.hostConnections.has("work")).toBe(true)
      expect(world.hostConnections.has("personal")).toBe(true)
      removedState = JSON.stringify(world.observeState())

      const unknownMark = markCalls(world)
      const unknownPermissionMark = world.permissions.mark()
      const unknownFormMark = world.forms.mark()
      world.permissions.expect("gws.accounts_remove", "approve", { required: true })
      await expect(
        world.host.call("accounts_remove", { input: entry.input, consumer: "consumer:test" }),
      ).rejects.toMatchObject({ code: "ACCOUNT_UNKNOWN" })
      expect(JSON.stringify(world.observeState())).toBe(removedState)
      assert.deepStrictEqual(callsSince(world, unknownMark).calls, [], "unknown accounts_remove dispatches no subprocess")
      assert.deepStrictEqual(callsSince(world, unknownMark).network, [], "unknown accounts_remove makes no network call")
      world.permissions.assertPhase(unknownPermissionMark, [{ action: "gws.accounts_remove", decision: "approve", required: true }])
      world.forms.assertPhase(unknownFormMark, [])
      expect(readStorageRecordsExact(store)).toEqual([])
      await accountsListExact(world, ["work", "personal"])
      assertRegistrations(world.integration, ["work", "personal"])
    } finally {
      await world.close()
    }

    const restarted = await openActionWorld({ journalPath, store, hostConnections })
    try {
      expect(JSON.stringify(restarted.observeState())).toBe(removedState)
      await accountsListExact(restarted, ["work", "personal"])
      assertRegistrations(restarted.integration, ["work", "personal"])
      expect(readStorageRecordsExact(store)).toEqual([])
    } finally {
      await restarted.close()
    }
  })
})

describe("four cursor sources across restart and real overlap", () => {
  it("gmail resumes after restart and preserves the overlapping thread identity with the new thread", async () => {
    const baseNow = Date.now()
    const journalPath = join(journalDir, "cursor-gmail.sqlite")
    rmSync(journalPath, { force: true })
    const oldT1 = mailThread("t1", 0, baseNow)
    const t2 = mailThread("t2", 3_600_000, baseNow)
    const t3 = mailThread("t3", 7_200_000, baseNow)
    writeResponses({
      "gmail.search_threads": { threads: [oldT1, t2], nextPageToken: "g1" },
      "gmail.search_threads#g1": { threads: [t3] },
    })
    const scope = { query: "in:inbox", order: "newest" }
    const eT2 = expectedGmailEvent("t2", 3_600_000, baseNow, "work")
    const eT1 = expectedGmailEvent("t1", 0, baseNow, "work")
    const eT3 = expectedGmailEvent("t3", 7_200_000, baseNow, "work")
    const first = await expectFreshEventsPage(journalPath, "work", { source: "gmail", scope, limit: 1 }, {
      source: "gmail",
      account: "work",
      owner: WORK_OWNER,
      events: [eT2],
      more: true,
      scope,
    })
    const second = await expectFreshEventsPage(journalPath, "work", { source: "gmail", scope, cursor: first["cursor"] as string, limit: 1 }, {
      source: "gmail",
      account: "work",
      owner: WORK_OWNER,
      events: [eT1],
      more: true,
      scope,
    })
    const third = await expectFreshEventsPage(journalPath, "work", { source: "gmail", scope, cursor: second["cursor"] as string, limit: 10 }, {
      source: "gmail",
      account: "work",
      owner: WORK_OWNER,
      events: [eT3],
      more: false,
      scope,
    })
    const walked = new Map<string, Record<string, unknown>>([
      ...(first["events"] as Record<string, unknown>[]).map((event) => [String(event["external_id"]), event] as const),
      ...(second["events"] as Record<string, unknown>[]).map((event) => [String(event["external_id"]), event] as const),
      ...(third["events"] as Record<string, unknown>[]).map((event) => [String(event["external_id"]), event] as const),
    ])
    verifyCursorWalk(walked, [first, second, third])
    expect([...walked.keys()]).toEqual(["t2", "t1", "t3"])
    const t4 = mailThread("t4", 0, baseNow)
    writeResponses({ "gmail.search_threads": { threads: [oldT1, t4] } })
    const eT4 = expectedGmailEvent("t4", 0, baseNow, "work")
    const polled = await expectFreshEventsPage(journalPath, "work", { source: "gmail", scope, cursor: third["cursor"] as string, limit: 10 }, {
      source: "gmail",
      account: "work",
      owner: WORK_OWNER,
      events: [eT1, eT4],
      more: false,
      scope,
    })
    expect((polled["events"] as Record<string, unknown>[]).find((event) => event["external_id"] === "t1")).toEqual(walked.get("t1"))
    await expectCursorRefusal({ journalPath, hostConnections: new Map([["work", { status: "ready", email: "changed@example.test" }]]) }, "work", { source: "gmail", scope, cursor: third["cursor"] as string, limit: 10 }, "changed owner")
    await expectCursorRefusal({ journalPath }, "personal", { source: "gmail", scope, cursor: third["cursor"] as string, limit: 10 }, "wrong alias")
    await expectCursorRefusal({ journalPath }, "work", { source: "gmail", scope, cursor: tamperCursor(third["cursor"] as string), limit: 10 }, "tampered cursor")
  })

  it("drive resumes after restart and preserves the overlapping file identity with the new file", async () => {
    const baseNow = Date.now()
    const journalPath = join(journalDir, "cursor-drive.sqlite")
    rmSync(journalPath, { force: true })
    const since = new Date(baseNow - 6 * 3_600_000).toISOString()
    const scope = { query: "mimeType = 'application/pdf'" }
    const oldF1 = driveFile("f1", 0, baseNow)
    const f2 = driveFile("f2", 3_600_000, baseNow)
    const f3 = driveFile("f3", 7_200_000, baseNow)
    writeResponses({
      "drive.search_files": { files: [oldF1, f2], nextPageToken: "d1" },
      "drive.search_files#d1": { files: [f3] },
    })
    const eF2 = expectedDriveEvent("f2", 3_600_000, baseNow, "work")
    const eF1 = expectedDriveEvent("f1", 0, baseNow, "work")
    const eF3 = expectedDriveEvent("f3", 7_200_000, baseNow, "work")
    const first = await expectFreshEventsPage(journalPath, "work", { source: "drive", scope, since, limit: 1 }, {
      source: "drive",
      account: "work",
      owner: WORK_OWNER,
      events: [eF2],
      more: true,
      scope,
    })
    const second = await expectFreshEventsPage(journalPath, "work", { source: "drive", scope, cursor: first["cursor"] as string, limit: 1 }, {
      source: "drive",
      account: "work",
      owner: WORK_OWNER,
      events: [eF1],
      more: true,
      scope,
    })
    const third = await expectFreshEventsPage(journalPath, "work", { source: "drive", scope, cursor: second["cursor"] as string, limit: 10 }, {
      source: "drive",
      account: "work",
      owner: WORK_OWNER,
      events: [eF3],
      more: false,
      scope,
    })
    const walked = new Map<string, Record<string, unknown>>([
      ...(first["events"] as Record<string, unknown>[]).map((event) => [String(event["external_id"]), event] as const),
      ...(second["events"] as Record<string, unknown>[]).map((event) => [String(event["external_id"]), event] as const),
      ...(third["events"] as Record<string, unknown>[]).map((event) => [String(event["external_id"]), event] as const),
    ])
    verifyCursorWalk(walked, [first, second, third])
    expect([...walked.keys()]).toEqual(["f2", "f1", "f3"])
    const f4 = driveFile("f4", 0, baseNow)
    writeResponses({ "drive.search_files": { files: [oldF1, f4] } })
    const eF4 = expectedDriveEvent("f4", 0, baseNow, "work")
    const polled = await expectFreshEventsPage(journalPath, "work", { source: "drive", scope, cursor: third["cursor"] as string, limit: 10 }, {
      source: "drive",
      account: "work",
      owner: WORK_OWNER,
      events: [eF1, eF4],
      more: false,
      scope,
    })
    expect((polled["events"] as Record<string, unknown>[]).find((event) => event["external_id"] === "f1")).toEqual(walked.get("f1"))
    await expectCursorRefusal({ journalPath, hostConnections: new Map([["work", { status: "ready", email: "changed@example.test" }]]) }, "work", { source: "drive", scope, cursor: third["cursor"] as string, limit: 10 }, "changed owner")
    await expectCursorRefusal({ journalPath }, "personal", { source: "drive", scope, cursor: third["cursor"] as string, limit: 10 }, "wrong alias")
    await expectCursorRefusal({ journalPath }, "work", { source: "drive", scope, cursor: tamperCursor(third["cursor"] as string), limit: 10 }, "tampered cursor")
  })

  it("calendar resumes historical chunks after restart and preserves the overlapping event identity", async () => {
    const journalPath = join(journalDir, "cursor-calendar.sqlite")
    rmSync(journalPath, { force: true })
    const baseNow = Date.now()
    const since = new Date(baseNow - 2 * 24 * 3_600_000).toISOString()
    const scope = { calendars: ["primary"] }
    const oldE1 = calendarItem("e1", baseNow + 3_600_000)
    const calendars = { calendars: [{ id: "primary", primary: true, timeZone: "UTC", accessRole: "owner" }] }
    writeResponses({ "calendar.list_calendars": calendars, "calendar.list_events": { items: [oldE1] } })
    const eE1 = expectedCalendarEvent("e1", baseNow + 3_600_000, "work")
    const first = await expectFreshEventsPage(journalPath, "work", { source: "calendar", scope, since, limit: 10 }, {
      source: "calendar",
      account: "work",
      owner: WORK_OWNER,
      events: [eE1],
      more: true,
      scope,
    })
    writeResponses({
      "calendar.list_calendars": calendars,
      "calendar.list_events": { items: [calendarItem("e2", baseNow - 36 * 3_600_000)] },
    })
    const eE2 = expectedCalendarEvent("e2", baseNow - 36 * 3_600_000, "work")
    const second = await expectFreshEventsPage(journalPath, "work", { source: "calendar", scope, cursor: first["cursor"] as string, limit: 10 }, {
      source: "calendar",
      account: "work",
      owner: WORK_OWNER,
      events: [eE2],
      more: false,
      scope,
    })
    const walked = new Map<string, Record<string, unknown>>([
      ...(first["events"] as Record<string, unknown>[]).map((event) => [String(event["external_id"]), event] as const),
      ...(second["events"] as Record<string, unknown>[]).map((event) => [String(event["external_id"]), event] as const),
    ])
    verifyCursorWalk(walked, [first, second])
    expect([...walked.keys()]).toEqual(["primary:e1", "primary:e2"])
    writeResponses({
      "calendar.list_calendars": calendars,
      "calendar.list_events": { items: [oldE1, calendarItem("e3", baseNow + 2 * 3_600_000)] },
    })
    const eE3 = expectedCalendarEvent("e3", baseNow + 2 * 3_600_000, "work")
    const polled = await expectFreshEventsPage(journalPath, "work", { source: "calendar", scope, cursor: second["cursor"] as string, limit: 10 }, {
      source: "calendar",
      account: "work",
      owner: WORK_OWNER,
      events: [eE1, eE3],
      more: false,
      scope,
    })
    expect((polled["events"] as Record<string, unknown>[]).find((event) => event["external_id"] === "primary:e1")).toEqual(walked.get("primary:e1"))
    await expectCursorRefusal({ journalPath, hostConnections: new Map([["work", { status: "ready", email: "changed@example.test" }]]) }, "work", { source: "calendar", scope, cursor: second["cursor"] as string, limit: 10 }, "changed owner")
    await expectCursorRefusal({ journalPath }, "personal", { source: "calendar", scope, cursor: second["cursor"] as string, limit: 10 }, "wrong alias")
    await expectCursorRefusal({ journalPath }, "work", { source: "calendar", scope, cursor: tamperCursor(second["cursor"] as string), limit: 10 }, "tampered cursor")
  })

  it("chat resumes conversations after restart and preserves the overlapping message identity", async () => {
    const baseNow = Date.now()
    const journalPath = join(journalDir, "cursor-chat.sqlite")
    rmSync(journalPath, { force: true })
    const since = new Date(baseNow - 24 * 3_600_000).toISOString()
    const oldM1 = chatMessage("spaces/AAAA/messages/m1", 10_000, baseNow)
    const m2 = chatMessage("spaces/AAAA/messages/m2", 20_000, baseNow)
    const m3 = chatMessage("spaces/AAAA/messages/m3", 30_000, baseNow)
    writeResponses({
      "chat.search_conversations": { spaces: [{ name: "spaces/AAAA" }, { name: "spaces/BBBB" }] },
      "chat.list_messages": { messages: [oldM1, m2], nextPageToken: "m1" },
      "chat.list_messages#m1": { messages: [m3] },
    })
    const eM2 = expectedChatEvent("spaces/AAAA/messages/m2", 20_000, baseNow, "work")
    const eM1 = expectedChatEvent("spaces/AAAA/messages/m1", 10_000, baseNow, "work")
    const eM3 = expectedChatEvent("spaces/AAAA/messages/m3", 30_000, baseNow, "work")
    const first = await expectFreshEventsPage(journalPath, "work", { source: "chat", since, limit: 1 }, {
      source: "chat",
      account: "work",
      owner: WORK_OWNER,
      events: [eM2],
      more: true,
    })
    const second = await expectFreshEventsPage(journalPath, "work", { source: "chat", since, cursor: first["cursor"] as string, limit: 1 }, {
      source: "chat",
      account: "work",
      owner: WORK_OWNER,
      events: [eM1],
      more: true,
    })
    const third = await expectFreshEventsPage(journalPath, "work", { source: "chat", since, cursor: second["cursor"] as string, limit: 10 }, {
      source: "chat",
      account: "work",
      owner: WORK_OWNER,
      events: [eM3],
      more: true,
    })
    writeResponses({
      "chat.search_conversations": { spaces: [{ name: "spaces/AAAA" }, { name: "spaces/BBBB" }] },
      "chat.list_messages": { messages: [chatMessage("spaces/BBBB/messages/b1", 5_000, baseNow)] },
    })
    const eB1 = expectedChatEvent("spaces/BBBB/messages/b1", 5_000, baseNow, "work")
    const fourth = await expectFreshEventsPage(journalPath, "work", { source: "chat", since, cursor: third["cursor"] as string, limit: 10 }, {
      source: "chat",
      account: "work",
      owner: WORK_OWNER,
      events: [eB1],
      more: false,
    })
    const walked = new Map<string, Record<string, unknown>>([
      ...(first["events"] as Record<string, unknown>[]).map((event) => [String(event["external_id"]), event] as const),
      ...(second["events"] as Record<string, unknown>[]).map((event) => [String(event["external_id"]), event] as const),
      ...(third["events"] as Record<string, unknown>[]).map((event) => [String(event["external_id"]), event] as const),
      ...(fourth["events"] as Record<string, unknown>[]).map((event) => [String(event["external_id"]), event] as const),
    ])
    verifyCursorWalk(walked, [first, second, third, fourth])
    expect([...walked.keys()]).toEqual([
      "spaces/AAAA/messages/m2",
      "spaces/AAAA/messages/m1",
      "spaces/AAAA/messages/m3",
      "spaces/BBBB/messages/b1",
    ])
    writeResponses({
      "chat.search_conversations": { spaces: [{ name: "spaces/AAAA" }] },
      "chat.list_messages": { messages: [oldM1, chatMessage("spaces/AAAA/messages/new", 0, baseNow)] },
    })
    const eNew = expectedChatEvent("spaces/AAAA/messages/new", 0, baseNow, "work")
    const polled = await expectFreshEventsPage(journalPath, "work", { source: "chat", since, cursor: fourth["cursor"] as string, limit: 10 }, {
      source: "chat",
      account: "work",
      owner: WORK_OWNER,
      events: [eM1, eNew],
      more: false,
    })
    expect((polled["events"] as Record<string, unknown>[]).find((event) => event["external_id"] === "spaces/AAAA/messages/m1")).toEqual(walked.get("spaces/AAAA/messages/m1"))
    await expectCursorRefusal({ journalPath, hostConnections: new Map([["work", { status: "ready", email: "changed@example.test" }]]) }, "work", { source: "chat", since, cursor: fourth["cursor"] as string, limit: 10 }, "changed owner")
    await expectCursorRefusal({ journalPath }, "personal", { source: "chat", since, cursor: fourth["cursor"] as string, limit: 10 }, "wrong alias")
    await expectCursorRefusal({ journalPath }, "work", { source: "chat", since, cursor: tamperCursor(fourth["cursor"] as string), limit: 10 }, "tampered cursor")
  })

  it("keeps the second alias out of work cursor replies", async () => {
    const baseNow = Date.now()
    const journalPath = join(journalDir, "cursor-isolation.sqlite")
    rmSync(journalPath, { force: true })
    writeResponses({ "gmail.search_threads": { threads: [mailThread("t1", 0, baseNow)] } })
    const page = await expectFreshEventsPage(journalPath, "work", { source: "gmail", limit: 10 }, {
      source: "gmail",
      account: "work",
      owner: WORK_OWNER,
      events: [expectedGmailEvent("t1", 0, baseNow, "work")],
      more: false,
    })
    expect(page["account"]).toBe("work")
  })
})

describe("deliberate wrong-answer controls", () => {
  it("catches extra effects, declined effects, wrong accounts, wrong results, missing removals and state changes", () => {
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
    verifySubprocessAttempts("exact", [call], [{ argv: send.expectedArgv!, account: "work" }])
    expect(() => verifySubprocessAttempts("extra failed foreign write", [call, { ...call, argv: ["drive", "create_file", "--title=foreign"] }], [{ argv: send.expectedArgv!, account: "work" }])).toThrow(
      /subprocess attempts/,
    )
    expect(() => verifyActionRun(send, { account: "work", beforeState: before, afterState: after, calls: [call, call], answer })).toThrow(/dispatch count/)
    expect(() =>
      verifyActionRun(send, {
        account: "work",
        beforeState: before,
        afterState: after,
        calls: [{ ...call, tokenTag: credentialTag(GWS_PERSONAL_VALUE) }],
        answer,
      }),
    ).toThrow(/account token separation/)
    expect(() => verifyActionRun(send, { account: "personal", beforeState: before, afterState: after, calls: [call], answer })).toThrow(/account/)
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
    expect(() => verifyActionRun(send, { account: "work", beforeState: before, afterState: undeclared, calls: [call], answer })).toThrow(/complete state readback/)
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
      accountStore: { records: { alias: string }[] }
    }
    const wrongAccountStore = JSON.parse(JSON.stringify(addAfter)) as typeof addAfter
    wrongAccountStore.accountStore.records = wrongAccountStore.accountStore.records.slice(0, 1)
    expect(() =>
      verifyAccountWriteRun(addCase, before, wrongAccountStore, {
        ...addCase.expectedOutput,
        addedAt: GWS_ADDED_AT,
      }),
    ).toThrow(/complete state readback/)
    expect(() =>
      verifyAccountWriteRun(addCase, before, addAfter, {
        ...addCase.expectedOutput,
        unexpected: true,
      }),
    ).toThrow(/exact output/)
  })

  it("rejects changed owner, extra events, lost IDs and wrong account/source in a cursor page", () => {
    const baseNow = Date.now()
    const scope = { order: "newest", query: "in:inbox" }
    const events = [
      expectedGmailEvent("t2", 3_600_000, baseNow, "work"),
      expectedGmailEvent("t1", 0, baseNow, "work"),
    ]
    const page: Record<string, unknown> = {
      source: "gmail",
      account: "work",
      owner: WORK_OWNER,
      events,
      cursor: "cursor-value",
      more: false,
      trust: "untrusted",
      plugin: "@we-the-rebel-alliance/gws-plugin",
      asOf: new Date(baseNow).toISOString(),
      scope,
    }
    const expected: GwsCursorPageExpectation = {
      source: "gmail",
      account: "work",
      owner: WORK_OWNER,
      events,
      more: false,
      scope,
    }
    verifyCursorPage(page, expected)
    const walked = new Map<string, Record<string, unknown>>(events.map((event) => [String(event["external_id"]), event]))
    verifyCursorWalk(walked, [page])
    expect(() => verifyCursorPage({ ...page, owner: PERSONAL_OWNER }, expected)).toThrow(/cursor page owner/)
    expect(() => verifyCursorPage({ ...page, account: "personal" }, expected)).toThrow(/cursor page account/)
    expect(() => verifyCursorPage({ ...page, source: "drive" }, expected)).toThrow(/cursor page source/)
    expect(() => verifyCursorPage({ ...page, events: [events[0], events[1], events[0]] }, expected)).toThrow(/event count/)
    expect(() => verifyCursorPage({ ...page, events: [events[0]] }, expected)).toThrow(/event count/)
    expect(() => verifyCursorPage({ ...page, events: [events[1], events[0]] }, expected)).toThrow(/event 0 complete identity|order/)
    expect(() => verifyCursorPage({ ...page, unexpected: true }, expected)).toThrow(/unexpected keys/)
    const extraEvent = expectedGmailEvent("t3", 7_200_000, baseNow, "work")
    expect(() => verifyCursorPage({ ...page, events: [...events, extraEvent] }, expected)).toThrow(/event count/)
    expect(() => verifyCursorWalk(walked, [{ ...page, events: [events[0], events[0]] }])).toThrow(/duplicate|ordered complete/)
    expect(() => verifyCursorWalk(new Map([[String(events[0]!["external_id"]), events[0]!]]), [page])).toThrow(/ordered complete/)
  })
})

function manifestMethods(): Record<string, { commits?: string; class?: string }> {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
    capabilities: { methods: Record<string, { commits?: string; class?: string }> }
  }
  return pkg.capabilities.methods
}

function manifestActionIds(): string[] {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
    capabilities: { actions: { id: string }[] }
  }
  return pkg.capabilities.actions.map((action) => action.id)
}
