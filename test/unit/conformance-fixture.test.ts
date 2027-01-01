import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { isTrustedSyntheticFixture, syntheticProviderFixture } from "@we-the-rebel-alliance/plugin-contract/conformance"
import type { SyntheticProviderFixture, SyntheticProviderFixtureSpec } from "@we-the-rebel-alliance/plugin-contract/conformance"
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
  gwsConformanceAccounts,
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
  verifyPreviewAnswer,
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
const CONTRACT_DIST = fileURLToPath(new URL("../../node_modules/@we-the-rebel-alliance/plugin-contract/dist", import.meta.url))
const fake = installFakeGwscli()
const scratch = mkdtempSync(join(tmpdir(), "gws-conformance-"))
const logPath = join(scratch, "calls.jsonl")
const statePath = join(scratch, "state.json")
const responsesPath = join(scratch, "responses.json")
const answerLogPath = join(scratch, "answers.jsonl")
const dispatchTracePath = join(scratch, "dispatch-trace.jsonl")
const journalDir = join(scratch, "journals")
const attachmentPath = join(scratch, "attachment.pdf")
const exportPath = join(scratch, "export.txt")
const ALLOW = [{ action: "*", resource: "*", effect: "allow" as const }]
const ACTION_CASES = gwsActionCases({ attachmentPath, exportPath })
const ACCOUNT_WRITE_CASES = gwsAccountWriteCases()
const PROMPTING_OPERATIONS = new Set(["gmail.send_message", "gmail.reply", "gmail.forward"])
const ENV_KEYS = [
  "FAKE_GWSCLI_LOG",
  "FAKE_GWSCLI_STATE",
  "FAKE_GWSCLI_RESPONSES",
  "FAKE_GWSCLI_ANSWER_LOG",
  "FAKE_GWSCLI_STATEFUL_READS",
  "FAKE_GWSCLI_LOSE_RESPONSE_OPERATION",
  "FAKE_GWSCLI_EVENT_LOG",
  "FAKE_GWSCLI_FIXED_TIME",
] as const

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
  readonly decision: "approve" | "deny" | "missing"
  readonly required: boolean
  readonly alias: string
  readonly resources: readonly string[]
  readonly planId?: string
}

interface PermissionPhaseExpectation {
  readonly action: string
  readonly decision: "approve" | "deny" | "missing"
  readonly required?: boolean
  readonly alias?: string
  readonly planId?: string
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
  expect(action: string, decision: "approve" | "deny", options?: { required?: boolean; alias?: string; planId?: string }): void
  assertPhase(mark: number, expected: readonly PermissionPhaseExpectation[]): void
  assertMissing(mark: number, action: string, options?: { alias?: string; planId?: string }): void
  pending(): number
}

interface FormExpectation {
  readonly decision: string
  readonly operation: string
  readonly account: string
}

interface FormHarness {
  mark(): number
  expect(decision: string, options: { operation: string; account: string }): void
  assertPhase(mark: number, expected: readonly FormExpectation[]): void
  assertMissing(mark: number, expected: { operation: string; account: string }): void
  pending(): number
}

interface NetworkAttempt {
  readonly url: string
  readonly method: string
  readonly headers: readonly (readonly [string, string])[]
  readonly parameters: readonly (readonly [string, string])[]
  readonly tokenTag: string | null
}

interface ApprovalTraceEvent {
  readonly kind: "approval"
  readonly action: string
  readonly resources: readonly string[]
  readonly metadata?: unknown
  readonly save?: readonly string[]
  readonly required: boolean
  readonly decision: "approve" | "deny" | "missing"
}

interface DispatchTraceEvent {
  readonly kind: "dispatch"
  readonly argv: readonly string[]
  readonly tokenPresent: boolean
  readonly tokenTag: string | null
  readonly tokenInArgv: boolean
  readonly telemetry: string | null
}

type TraceEvent = ApprovalTraceEvent | DispatchTraceEvent

interface CallsSlice {
  readonly calls: readonly GwsCallRecord[]
  readonly network: readonly NetworkAttempt[]
  readonly answers: readonly string[]
  readonly trace: readonly TraceEvent[]
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function snapshotValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(snapshotValue)
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, snapshotValue(item)]))
  }
  return value
}

function deepFreezeValue<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const item of Object.values(value as Record<string, unknown>)) deepFreezeValue(item)
    Object.freeze(value)
  }
  return value
}

function assertSpecValue(actual: unknown, expected: unknown, path = "spec"): void {
  if (typeof expected === "function") {
    assert.equal(actual, expected, `${path} callback identity`)
    return
  }
  if (Array.isArray(expected)) {
    assert.equal(Array.isArray(actual), true, `${path} array shape`)
    assert.equal((actual as unknown[]).length, expected.length, `${path} length`)
    for (const [index, item] of expected.entries()) assertSpecValue((actual as unknown[])[index], item, `${path}[${index}]`)
    return
  }
  if (expected !== null && typeof expected === "object") {
    assert.equal(typeof actual === "object" && actual !== null && !Array.isArray(actual), true, `${path} object shape`)
    const actualRecord = actual as Record<string, unknown>
    const expectedRecord = expected as Record<string, unknown>
    assert.deepStrictEqual(Object.keys(actualRecord).sort(), Object.keys(expectedRecord).sort(), `${path} exact keys`)
    for (const [key, item] of Object.entries(expectedRecord)) assertSpecValue(actualRecord[key], item, `${path}.${key}`)
    return
  }
  assert.equal(actual, expected, `${path} value`)
}

function assertCompleteFixture(fixture: unknown, expectedSpec: SyntheticProviderFixtureSpec, independent: unknown): void {
  assert.equal(isTrustedSyntheticFixture(fixture), true, "fixture is trusted by the public factory")
  assert.equal(typeof fixture === "object" && fixture !== null && !Array.isArray(fixture), true, "fixture object shape")
  const value = fixture as Record<string, unknown>
  assert.deepStrictEqual(Object.keys(value).sort(), ["accounts", "expectedEffects", "inputs", "kind", "plugin", "state"], "fixture exact fields")
  assert.equal(Object.hasOwn(value, "uncertain"), false, "fixture has no uncertain callback")
  assert.equal(value["kind"], "synthetic-provider-fixture", "fixture kind")
  assert.equal(value["plugin"], expectedSpec.plugin, "fixture plugin")
  assert.deepStrictEqual(value["accounts"], expectedSpec.accounts, "fixture accounts")
  assert.deepStrictEqual(value["state"], expectedSpec.state, "fixture state")
  assert.deepStrictEqual(value["inputs"], expectedSpec.inputs, "fixture inputs")
  assert.deepStrictEqual(value["expectedEffects"], expectedSpec.expectedEffects, "fixture expectedEffects")
  const reference = independent as Record<string, unknown>
  for (const key of Object.keys(reference)) {
    if (key === "kind") continue
    assert.deepStrictEqual(value[key], reference[key], `fixture matches independent ${key}`)
  }
}

function assertDeepFrozenFixture(value: unknown, path = "fixture", active = new Set<object>()): void {
  if (value === null || typeof value === "string" || typeof value === "boolean") return
  if (typeof value === "number") {
    assert.equal(Number.isFinite(value), true, `${path} finite number`)
    return
  }
  assert.equal(typeof value, "object", `${path} data value`)
  assert.equal(Object.isFrozen(value), true, `${path} frozen`)
  assert.equal(active.has(value as object), false, `${path} acyclic`)
  const array = Array.isArray(value)
  const keys = Reflect.ownKeys(value as object)
  assert.equal(Object.getPrototypeOf(value), array ? Array.prototype : Object.prototype, `${path} prototype`)
  assert.equal(array ? keys.length : 0, array ? (value as unknown[]).length + 1 : 0, `${path} array exact keys`)
  active.add(value as object)
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value as object, key)
    assert.ok(descriptor, `${path}.${String(key)} descriptor`)
    assert.equal(descriptor.configurable, false, `${path}.${String(key)} non-configurable`)
    assert.equal("value" in descriptor, true, `${path}.${String(key)} data descriptor`)
    assert.equal(descriptor.writable, false, `${path}.${String(key)} non-writable`)
    if (array && key === "length") {
      assert.equal(descriptor.enumerable, false, `${path}.length non-enumerable`)
      continue
    }
    assert.equal(typeof key, "string", `${path} string key`)
    assert.equal(descriptor.enumerable, true, `${path}.${String(key)} enumerable`)
    assertDeepFrozenFixture(descriptor.value, `${path}.${String(key)}`, active)
  }
  active.delete(value as object)
}

interface SeparateFixtureGraph {
  readonly mod: {
    readonly syntheticProviderFixture: GwsPublicSyntheticProviderFixture
    readonly isTrustedSyntheticFixture: (value: unknown) => boolean
  }
  readonly observe?: (fixture: SyntheticProviderFixture) => {
    readonly serialized: Record<string, unknown>
    readonly adapters: Record<string, unknown>
  }
}

async function loadSeparateFixtureGraph(name: string, instrument: boolean): Promise<SeparateFixtureGraph> {
  const target = join(scratch, name)
  cpSync(CONTRACT_DIST, target, { recursive: true })
  const chunks = join(target, "chunks")
  const chunkFiles = readdirSync(chunks).filter((entry) => entry.endsWith(".js")).map((entry) => join(chunks, entry))
  const serializerChunks = chunkFiles.filter((file) => readFileSync(file, "utf8").includes("function serializeSyntheticFixture("))
  assert.equal(serializerChunks.length, 1, "one serializer chunk in the copied public distribution")
  if (instrument) appendFileSync(serializerChunks[0]!, "\nexport { serializeSyntheticFixture as observeRealFixture }\n")
  const mod = (await import(pathToFileURL(join(target, "conformance.js")).href)) as SeparateFixtureGraph["mod"]
  assert.notEqual(mod.syntheticProviderFixture, syntheticProviderFixture)
  const observe = instrument
    ? ((await import(pathToFileURL(serializerChunks[0]!).href)) as {
        observeRealFixture: NonNullable<SeparateFixtureGraph["observe"]>
      }).observeRealFixture
    : undefined
  return { mod, observe }
}

function expectedFixtureObservation(spec: SyntheticProviderFixtureSpec): {
  readonly serialized: Record<string, unknown>
  readonly adapters: Record<string, unknown>
} {
  const hiddenSpec = spec as SyntheticProviderFixtureSpec & {
    readonly mcp?: { readonly tools?: readonly unknown[]; readonly call?: unknown }
  }
  const callbacks = { fetch: spec.fetch, answerAsk: spec.answerAsk, mcpCall: hiddenSpec.mcp?.call }
  const adapters = Object.fromEntries(Object.entries(callbacks).filter(([, value]) => value !== undefined))
  return {
    serialized: {
      plugin: spec.plugin,
      accounts: spec.accounts ?? [],
      state: spec.state ?? {},
      inputs: spec.inputs ?? {},
      expectedEffects: spec.expectedEffects ?? {},
      mcpTools: snapshotValue(hiddenSpec.mcp?.tools ?? []),
      hasFetch: spec.fetch !== undefined,
      hasAnswerAsk: spec.answerAsk !== undefined,
      hasMcp: hiddenSpec.mcp !== undefined,
      hasMcpCall: hiddenSpec.mcp?.call !== undefined,
    },
    adapters,
  }
}

function networkOf(): readonly NetworkAttempt[] {
  return networkAttempts
}

const networkAttempts: NetworkAttempt[] = []
const originalFetch = globalThis.fetch
const CURSOR_NOW = 1_800_000_000_000
const CURSOR_AS_OF = new Date(CURSOR_NOW).toISOString()

function calls(): GwsCallRecord[] {
  if (!existsSync(logPath)) return []
  const text = readFileSync(logPath, "utf8").trim()
  return text === "" ? [] : text.split("\n").map((line) => JSON.parse(line) as GwsCallRecord)
}

function approvalAnswers(): string[] {
  if (!existsSync(answerLogPath)) return []
  const text = readFileSync(answerLogPath, "utf8").trim()
  return text === "" ? [] : text.split("\n").map((line) => (JSON.parse(line) as { raw: string }).raw)
}

function appendTraceEvent(event: TraceEvent): void {
  appendFileSync(dispatchTracePath, `${JSON.stringify(event)}\n`)
}

function dispatchTrace(): TraceEvent[] {
  if (!existsSync(dispatchTracePath)) return []
  const text = readFileSync(dispatchTracePath, "utf8").trim()
  return text === "" ? [] : text.split("\n").map((line) => JSON.parse(line) as TraceEvent)
}

function hostConnectionsState(connections: ReadonlyMap<string, HostConnection>): Record<string, HostConnection> {
  return Object.fromEntries(
    [...connections.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([alias, connection]) => [alias, { status: connection.status, email: connection.email }]),
  )
}

function normalizeHeaders(headers: HeadersInit | undefined): [string, string][] {
  if (headers === undefined) return []
  if (headers instanceof Headers) {
    const entries: [string, string][] = []
    headers.forEach((value, name) => {
      entries.push([name.toLowerCase(), value])
    })
    return entries
  }
  if (Array.isArray(headers)) return headers.map(([name, value]) => [String(name).toLowerCase(), String(value)])
  return Object.entries(headers as Record<string, string>).map(([name, value]) => [name.toLowerCase(), String(value)])
}

async function captureNetworkAttempt(input: string | URL | Request, init?: RequestInit): Promise<NetworkAttempt> {
  const request = input instanceof Request ? input : undefined
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
  const method = init?.method ?? request?.method ?? "GET"
  const headers = normalizeHeaders(init?.headers ?? request?.headers)
  const body = init?.body ?? (request === undefined ? undefined : await request.clone().text())
  let parameters: [string, string][] = []
  const tokenValues: string[] = []
  if (typeof body === "string" || body instanceof URLSearchParams) {
    const params = body instanceof URLSearchParams ? body : new URLSearchParams(body)
    for (const [name, value] of params.entries()) {
      parameters.push([name, credentialTag(value)])
      if (name === "token") tokenValues.push(value)
    }
  } else if (body !== undefined && body !== null) {
    parameters = [["<unsupported-body>", credentialTag(String(body))]]
  }
  const tokenTag = tokenValues.length === 1 ? credentialTag(tokenValues[0]!) : null
  return { url, method, headers, parameters, tokenTag }
}

function verifyRevocationAttempt(attempt: NetworkAttempt | undefined, expectedValue: string): void {
  assert.ok(attempt, "revocation makes one network attempt")
  const expectedTag = credentialTag(expectedValue)
  assert.equal(attempt.url, "https://oauth2.googleapis.com/revoke", "revocation exact URL")
  assert.equal(attempt.method, "POST", "revocation exact method")
  assert.deepStrictEqual(
    attempt.headers,
    [["content-type", "application/x-www-form-urlencoded"]],
    "revocation carries exactly the form content type header once",
  )
  assert.deepStrictEqual(attempt.parameters, [["token", expectedTag]], "revocation body carries exactly one token parameter")
  assert.equal(attempt.tokenTag, expectedTag, "revocation token is the selected synthetic credential")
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
  const context = {
    async transform(callback: (editor: unknown) => void) {
      callback({
        update(id: string, mutate: (item: { id: string; name: string }) => void) {
          const item = integrations.get(id) ?? { id, name: id }
          mutate(item)
          integrations.set(id, item)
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

function permissionExpectation(
  action: string,
  decision: "approve" | "deny" | "missing",
  options: { required?: boolean; alias?: string; planId?: string } = {},
): PermissionExpectation {
  const method = action.startsWith("gws.") ? action.slice("gws.".length) : action
  const item = manifestMethods()[method]
  const usesAccount = item?.commits !== undefined || item?.accounts === "optional"
  const alias = options.alias ?? (usesAccount ? "work" : "default")
  const resources = item?.operations !== undefined && item.operations.length > 0 ? item.operations.map((operation) => `${alias}:${operation}`) : [`${alias}:*`]
  return {
    action,
    decision,
    required: options.required ?? false,
    alias,
    resources,
    ...(options.planId === undefined ? {} : { planId: options.planId }),
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function verifyPermissionEvaluation(actual: unknown, expected: PermissionExpectation): void {
  assert.equal(isRecord(actual), true, "permission evaluation is an object")
  const input = actual as {
    readonly action: string
    readonly resources: readonly string[]
    readonly metadata?: unknown
    readonly save?: readonly string[]
  }
  assert.equal(input.action, expected.action, `permission action ${expected.action}`)
  assert.deepStrictEqual(input.resources, expected.resources, `permission ${expected.action} exact resources for ${expected.alias}`)
  assert.equal(input.save, undefined, `permission ${expected.action} has no saved allowance`)
  assert.equal(isRecord(input.metadata), true, `permission ${expected.action} metadata shape`)
  const metadata = input.metadata as Record<string, unknown>
  assert.deepStrictEqual(
    Object.keys(metadata).sort(),
    expected.required ? ["input", "required"] : ["input"],
    `permission ${expected.action} metadata has no unexpected keys`,
  )
  assert.equal(metadata["required"] === true, expected.required, `permission ${expected.action} required metadata`)
  assert.equal(isRecord(metadata["input"]), true, `permission ${expected.action} metadata input shape`)
  const metadataInput = metadata["input"] as Record<string, unknown>
  assert.equal(metadataInput["account"], expected.alias, `permission ${expected.action} metadata alias`)
  if (expected.planId === undefined) {
    assert.equal(Object.hasOwn(metadataInput, "planId"), false, `permission ${expected.action} metadata has no planId`)
  } else {
    assert.equal(metadataInput["planId"], expected.planId, `permission ${expected.action} metadata exact planId`)
  }
}

function createPermissionHarness(): { harness: PermissionsHarness; assertPermission: (input: unknown) => void } {
  const queue: PermissionExpectation[] = []
  const evaluations: PermissionEvaluation[] = []
  const assertPermission = (raw: unknown): void => {
    const input = raw as {
      readonly action: string
      readonly resources: readonly string[]
      readonly metadata?: { readonly required?: unknown; readonly input?: unknown }
      readonly save?: readonly string[]
      readonly source?: unknown
    }
    const required = input.metadata?.required === true
    const expected = queue.shift()
    const decision = expected?.decision ?? "missing"
    const metadata = input.metadata === undefined ? undefined : cloneJson(input.metadata)
    appendTraceEvent({
      kind: "approval",
      action: input.action,
      resources: [...input.resources],
      ...(metadata === undefined ? {} : { metadata }),
      ...(input.save === undefined ? {} : { save: [...input.save] }),
      required,
      decision,
    })
    if (expected === undefined) {
      evaluations.push({
        action: input.action,
        resources: [...input.resources],
        ...(metadata === undefined ? {} : { metadata }),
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
      ...(metadata === undefined ? {} : { metadata }),
      ...(input.save === undefined ? {} : { save: input.save }),
      ...(input.source === undefined ? {} : { source: input.source }),
      required,
      expected,
      decision: expected.decision,
    })
    verifyPermissionEvaluation(input, expected)
    if (expected.decision === "deny") throw new Error("the person declined this change")
  }
  const harness: PermissionsHarness = {
    mark: () => evaluations.length,
    expect(action, decision, options = {}) {
      queue.push(permissionExpectation(action, decision, options))
    },
    assertPhase(mark, expected) {
      const actual = evaluations.slice(mark)
      assert.equal(actual.length, expected.length, "evaluated permission ask count matches this phase")
      for (const [index, wanted] of expected.entries()) {
        const entry = actual[index]!
        const expectedEvaluation = permissionExpectation(wanted.action, wanted.decision, wanted)
        assert.equal(entry.action, wanted.action, `permission phase action ${index + 1}`)
        assert.equal(entry.decision, wanted.decision, `permission phase decision ${index + 1}`)
        verifyPermissionEvaluation(entry, expectedEvaluation)
      }
      assert.equal(queue.length, 0, "no unused approval decision remains after the phase")
    },
    assertMissing(mark, action, options = {}) {
      const actual = evaluations.slice(mark)
      assert.equal(actual.length, 1, "missing approval was evaluated once")
      const entry = actual[0]!
      assert.equal(entry.action, action, "missing approval action")
      assert.equal(entry.decision, "missing", "missing approval failed closed")
      assert.equal(entry.expected, null, "missing approval had no recorded decision")
      verifyPermissionEvaluation(entry, permissionExpectation(action, "missing", { required: true, ...options }))
      assert.equal(queue.length, 0, "no unused approval decision remains after the phase")
    },
    pending: () => queue.length,
  }
  return { harness, assertPermission }
}

function verifyApprovalBeforeDispatch(
  label: string,
  events: readonly TraceEvent[],
  expectedApprovals: readonly PermissionPhaseExpectation[],
  expectedDispatches: readonly GwsCallRecord[] = [],
): void {
  const approvals = events.filter((event): event is ApprovalTraceEvent => event.kind === "approval")
  const dispatches = events.filter((event): event is DispatchTraceEvent => event.kind === "dispatch")
  assert.equal(events.length, approvals.length + dispatches.length, `${label} trace contains only approval and dispatch events`)
  let dispatched = false
  for (const event of events) {
    if (event.kind === "dispatch") {
      dispatched = true
      continue
    }
    assert.equal(dispatched, false, `${label} evaluates approval after a subprocess dispatch`)
  }
  assert.equal(approvals.length, expectedApprovals.length, `${label} approval count`)
  for (const [index, wanted] of expectedApprovals.entries()) {
    const event = approvals[index]!
    const expected = permissionExpectation(wanted.action, wanted.decision, wanted)
    assert.equal(event.decision, wanted.decision, `${label} approval ${index + 1} decision`)
    verifyPermissionEvaluation(event, expected)
  }
  if (dispatches.length > 0) assert.ok(approvals.length > 0, `${label} subprocess dispatch has a prior approval`)
  assert.deepStrictEqual(
    dispatches.map((event) => event.argv),
    expectedDispatches.map((call) => call.argv),
    `${label} dispatch trace matches logged subprocess attempts`,
  )
}

function expectedFormFields(): readonly Record<string, unknown>[] {
  return [
    {
      key: "approval_choice",
      type: "string",
      title: "Decision",
      description: `Google's gwscli asks for confirmation before continuing.\n\nAllow this app to use send_message?`,
      required: true,
      options: [
        { value: "ALLOW_ONCE", label: "Allow once" },
        { value: "ALLOW_TOOL_ALWAYS", label: "Always allow this tool" },
        { value: "DENY_ONCE", label: "Do not allow" },
      ],
    },
  ]
}

function verifyFormRecord(record: FormRecord, expected: { readonly operation: string; readonly account: string }): void {
  assert.equal(record.sessionID, "ses_unit", "approval form session")
  assert.equal(record.title, "Google Workspace approval required", "approval form title")
  assert.deepStrictEqual(record.metadata, { operation: expected.operation, account: expected.account }, "approval form metadata binding")
  assert.deepStrictEqual(record.fields, expectedFormFields(), "approval form complete fields and description")
}

function createFormHarness(): { harness: FormHarness; form: Record<string, unknown> } {
  const decisions: (FormExpectation | undefined)[] = []
  const records: FormRecord[] = []
  const form = {
    async create(input: { sessionID: string; title: string; metadata?: unknown; fields?: readonly unknown[] }) {
      const id = `form-${records.length + 1}`
      const expected = decisions.shift()
      const record: FormRecord = {
        id,
        sessionID: input.sessionID,
        title: input.title,
        ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
        fields: input.fields ?? [],
        decision: expected?.decision ?? null,
        gets: 0,
        cancelCalls: 0,
      }
      records.push(record)
      if (expected === undefined) throw new Error("no gwscli approval decision was recorded for this invocation")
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
    expect(decision, options) {
      decisions.push({ decision, ...options })
    },
    assertPhase(mark, expected) {
      const actual = records.slice(mark)
      assert.equal(actual.length, expected.length, "evaluated gwscli approval form count matches this phase")
      for (const [index, wanted] of expected.entries()) {
        const record = actual[index]!
        verifyFormRecord(record, wanted)
        assert.equal(record.decision, wanted.decision, `approval form decision ${index + 1}`)
        assert.equal(record.gets, 1, `approval form answered get ${index + 1}`)
        assert.equal(record.cancelCalls, 0, `approval form cancellation ${index + 1}`)
      }
      assert.equal(decisions.length, 0, "no unused gwscli approval decision remains after the phase")
    },
    assertMissing(mark, expected) {
      const actual = records.slice(mark)
      assert.equal(actual.length, 1, "missing gwscli approval created one form request")
      const record = actual[0]!
      verifyFormRecord(record, expected)
      assert.equal(record.decision, null, "missing gwscli approval recorded no answer")
      assert.equal(record.gets, 0, "missing gwscli approval was never answered")
      assert.equal(record.cancelCalls, 0, "missing gwscli approval did not cancel")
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

function assertHostConnectionsExact(connections: ReadonlyMap<string, HostConnection>): void {
  assert.deepStrictEqual(
    [...connections.entries()].sort(([left], [right]) => left.localeCompare(right)),
    [
      ["personal", { status: "ready", email: "personal@example.test" }],
      ["work", { status: "ready", email: "work@example.test" }],
    ],
    "host connections stay explicit without automatic ready connections",
  )
}

function expectedStatusAccounts(aliases: readonly string[]): readonly Record<string, unknown>[] {
  const emails: Record<string, string> = { work: "work@example.test", personal: "personal@example.test" }
  return aliases.map((alias) => {
    const email = emails[alias]
    if (email !== undefined) {
      return {
        alias,
        state: "ready",
        integrationID: `gws-${alias}`,
        owner: { id: `mailto:${email}`, label: email },
      }
    }
    const full = `Run /connect and choose Google Workspace (${alias}), then enter your Desktop OAuth client ID and secret, or ask your administrator. Use a Desktop app client marked "Use this client for an AI-powered agent" in Google Auth Platform.`
    return {
      alias,
      state: "needs_sign_in",
      integrationID: `gws-${alias}`,
      reason: `${full.slice(0, 159)}…`,
    }
  })
}

async function statusAccountsExact(world: Awaited<ReturnType<typeof openGwsWorld>>, aliases: readonly string[]) {
  const mark = world.permissions.mark()
  world.permissions.expect("gws.status", "approve", { required: false })
  const output = (await world.host.call("status", { input: {}, consumer: "consumer:test" })) as {
    readonly state: string
    readonly accounts: readonly Record<string, unknown>[]
  }
  world.permissions.assertPhase(mark, [{ action: "gws.status", decision: "approve", required: false }])
  assert.deepStrictEqual(output.accounts, expectedStatusAccounts(aliases), "registered status full alias state")
  assert.equal(output.state, aliases.some((alias) => alias !== "work" && alias !== "personal") ? "needs_sign_in" : "ready", "status state")
}

async function openGwsWorld(input: {
  readonly journalPath: string
  readonly store: ReturnType<typeof makeStorage>
  readonly hostConnections: Map<string, HostConnection>
  readonly env?: {
    readonly responses?: boolean
    readonly statefulReads?: boolean
    readonly loseResponseOperation?: string
    readonly fixedTime?: string
  }
}) {
  const previousEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]))
  process.env["FAKE_GWSCLI_LOG"] = logPath
  process.env["FAKE_GWSCLI_STATE"] = statePath
  process.env["FAKE_GWSCLI_ANSWER_LOG"] = answerLogPath
  process.env["FAKE_GWSCLI_EVENT_LOG"] = dispatchTracePath
  if (input.env?.responses === true) process.env["FAKE_GWSCLI_RESPONSES"] = responsesPath
  else delete process.env["FAKE_GWSCLI_RESPONSES"]
  if (input.env?.statefulReads === true) process.env["FAKE_GWSCLI_STATEFUL_READS"] = "1"
  else delete process.env["FAKE_GWSCLI_STATEFUL_READS"]
  if (input.env?.loseResponseOperation === undefined) delete process.env["FAKE_GWSCLI_LOSE_RESPONSE_OPERATION"]
  else process.env["FAKE_GWSCLI_LOSE_RESPONSE_OPERATION"] = input.env.loseResponseOperation
  if (input.env?.fixedTime === undefined) delete process.env["FAKE_GWSCLI_FIXED_TIME"]
  else process.env["FAKE_GWSCLI_FIXED_TIME"] = input.env.fixedTime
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
  const logStart = calls().length
  try {
    dispose = await packed.plugin.setup(host.context, hostRegister)
    verifySubprocessAttempts("world setup", calls().slice(logStart), [{ argv: ["version"] }])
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
      for (const [alias, connection] of input.hostConnections) {
        assert.ok(connection.status === "ready" || connection.status === "needs_auth", `${alias} host connection status is recorded`)
      }
      return {
        accounts,
        accountStore: { records: readStorageRecordsExact(input.store) },
        connections: hostConnectionsState(input.hostConnections),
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
  readonly env?: {
    readonly responses?: boolean
    readonly statefulReads?: boolean
    readonly loseResponseOperation?: string
    readonly fixedTime?: string
  }
}) {
  return openGwsWorld(input)
}

function markCalls(world: Awaited<ReturnType<typeof openGwsWorld>>) {
  return {
    calls: world.calls().length,
    network: world.network().length,
    answers: approvalAnswers().length,
    trace: dispatchTrace().length,
  }
}

function callsSince(
  world: Awaited<ReturnType<typeof openGwsWorld>>,
  mark: { readonly calls: number; readonly network: number; readonly answers: number; readonly trace: number },
): CallsSlice {
  return {
    calls: world.calls().slice(mark.calls),
    network: world.network().slice(mark.network),
    answers: approvalAnswers().slice(mark.answers),
    trace: dispatchTrace().slice(mark.trace),
  }
}

function expectedPreviewAttempts(entry: (typeof ACTION_CASES)[number]) {
  return (entry.expectedPreviewReads ?? []).map((argv) => ({ argv, account: "work" as const }))
}

interface ExpectedSubprocessAttempt {
  readonly argv: readonly string[]
  readonly account: "work" | "personal"
}

const HOUR_MS = 3_600_000
const DAY_MS = 86_400_000
const DRAIN_OVERLAP_MS = 60_000

function isoSeconds(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/u, "Z")
}

function isoMillis(ms: number): string {
  return new Date(ms).toISOString()
}

function gmailSearchCalls(account: "work" | "personal", query: string, sinceMs: number, pageToken?: string): ExpectedSubprocessAttempt[] {
  const argv = [
    "gmail",
    "search_threads",
    `--query=${query} after:${Math.floor(sinceMs / 1000) - 1}`,
    "--pageSize=50",
    ...(pageToken === undefined ? [] : [`--pageToken=${pageToken}`]),
  ]
  return [{ argv, account }]
}

function driveSearchCalls(account: "work" | "personal", query: string, sinceMs: number, pageToken?: string): ExpectedSubprocessAttempt[] {
  const argv = [
    "drive",
    "search_files",
    "--pageSize=100",
    "--orderBy=modifiedTime desc",
    "--excludeContentSnippets",
    `--query=(${query}) and trashed = false and modifiedTime >= '${new Date(sinceMs).toISOString()}'`,
    ...(pageToken === undefined ? [] : [`--pageToken=${pageToken}`]),
  ]
  return [{ argv, account }]
}

function calendarCalls(account: "work" | "personal", timeMin: string, timeMax: string, pageToken?: string): ExpectedSubprocessAttempt[] {
  return [
    { argv: ["calendar", "list_calendars", "--pageSize=50"], account },
    {
      argv: [
        "calendar",
        "list_events",
        "--calendarId=primary",
        `--startTime=${timeMin}`,
        `--endTime=${timeMax}`,
        "--pageSize=100",
        "--orderBy=startTime",
        "--eventType=default",
        "--eventType=outOfOffice",
        "--eventType=focusTime",
        ...(pageToken === undefined ? [] : [`--pageToken=${pageToken}`]),
      ],
      account,
    },
  ]
}

function chatCalls(
  account: "work" | "personal",
  conversationId: string,
  sinceMs: number,
  options: { readonly conversationsToken?: string; readonly messagesToken?: string } = {},
): ExpectedSubprocessAttempt[] {
  return [
    {
      argv: [
        "chat",
        "search_conversations",
        "--pageSize=50",
        ...(options.conversationsToken === undefined ? [] : [`--pageToken=${options.conversationsToken}`]),
      ],
      account,
    },
    {
      argv: [
        "chat",
        "list_messages",
        `--conversationId=${conversationId}`,
        "--pageSize=50",
        `--startTime=${isoMillis(sinceMs)}`,
        ...(options.messagesToken === undefined ? [] : [`--pageToken=${options.messagesToken}`]),
      ],
      account,
    },
  ]
}

function hostConnectionsWithWorkOwner(email: string): Map<string, HostConnection> {
  const connections = defaultHostConnections()
  connections.set("work", { status: "ready", email })
  return connections
}

async function expectFreshEventsPage(
  journalPath: string,
  account: "work" | "personal",
  input: Readonly<Record<string, unknown>>,
  expected: GwsCursorPageExpectation,
  expectedCalls: readonly ExpectedSubprocessAttempt[],
): Promise<Record<string, unknown>> {
  const world = await openGwsWorld({
    journalPath,
    store: makeStorage(),
    hostConnections: defaultHostConnections(),
    env: { responses: true },
  })
  try {
    const stateBefore = world.observeState()
    expect(stateBefore).toEqual(initialGwsState({ attachmentPath, exportPath }))
    const callMark = markCalls(world)
    const mark = world.permissions.mark()
    world.permissions.expect("gws.events_list", "approve", { required: false, alias: account })
    const page = (await world.host.call("events_list", {
      input: { account, ...input },
      consumer: "consumer:test",
    })) as Record<string, unknown>
    world.permissions.assertPhase(mark, [{ action: "gws.events_list", decision: "approve", required: false, alias: account }])
    verifyCursorPage(page, expected)
    const slice = callsSince(world, callMark)
    verifySubprocessAttempts(`${expected.source} ${account} page`, slice.calls, expectedCalls)
    verifyApprovalBeforeDispatch(
      `${expected.source} ${account} page`,
      slice.trace,
      [{ action: "gws.events_list", decision: "approve", required: false, alias: account }],
      slice.calls,
    )
    assert.deepStrictEqual(slice.network, [], `${expected.source} ${account} page makes no network call`)
    expect(world.observeState()).toEqual(stateBefore)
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
  const connections = input.hostConnections ?? defaultHostConnections()
  const world = await openGwsWorld({
    journalPath: input.journalPath,
    store: makeStorage(),
    hostConnections: connections,
    env: { responses: true },
  })
  try {
    const stateBefore = world.observeState()
    expect(stateBefore).toEqual(initialGwsState({ attachmentPath, exportPath }, hostConnectionsState(connections)))
    const callMark = markCalls(world)
    const mark = world.permissions.mark()
    world.permissions.expect("gws.events_list", "approve", { required: false, alias: account })
    await expect(
      world.host.call("events_list", { input: { account, ...request }, consumer: "consumer:test" }),
      reason,
    ).rejects.toMatchObject({ code: "CURSOR_INVALID" })
    world.permissions.assertPhase(mark, [{ action: "gws.events_list", decision: "approve", required: false, alias: account }])
    const slice = callsSince(world, callMark)
    verifyApprovalBeforeDispatch(
      `${reason} refusal`,
      slice.trace,
      [{ action: "gws.events_list", decision: "approve", required: false, alias: account }],
      slice.calls,
    )
    assert.deepStrictEqual(slice.calls, [], `${reason} dispatches no provider subprocess`)
    assert.deepStrictEqual(slice.network, [], `${reason} makes no network call`)
    expect(world.observeState(), `${reason} changes no state`).toEqual(stateBefore)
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
    const attempt = await captureNetworkAttempt(input, init)
    networkAttempts.push(attempt)
    throw new Error(`network disabled in conformance test: ${attempt.url}`)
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
  rmSync(answerLogPath, { force: true })
  rmSync(dispatchTracePath, { force: true })
  rmSync(exportPath, { force: true })
  writeFileSync(attachmentPath, "synthetic attachment bytes")
  seedFakeState()
  networkAttempts.length = 0
})

afterEach(() => {
  vi.useRealTimers()
})

afterAll(() => {
  globalThis.fetch = originalFetch
  fake.cleanup()
  rmSync(scratch, { recursive: true, force: true })
})

describe("programmatic conformance fixture and oracle", () => {
  it("exports a one-argument factory validated against its frozen reference and separately loaded public graphs", async () => {
    const options = { attachmentPath, exportPath }
    const expectedInputs: Record<string, Readonly<Record<string, unknown>>> = { probe: {}, events_list: { limit: 10 } }
    const expectedEffects: Record<string, NonNullable<SyntheticProviderFixtureSpec["expectedEffects"]>[string]> = {}
    const commitMethods = Object.entries(manifestMethods())
      .filter(([name, item]) => item.commits !== undefined && !name.startsWith("mcp:"))
      .map(([name]) => name)
      .sort()
    expect(ACTION_CASES).toHaveLength(30)
    expect(ACTION_CASES.map((entry) => entry.id).sort()).toEqual(manifestActionIds().sort())
    expect(ACTION_CASES.map((entry) => entry.commitMethod).sort()).toEqual(commitMethods)
    expect(ACCOUNT_WRITE_CASES.map((entry) => entry.method).sort()).toEqual(["accounts_add", "accounts_remove"])
    for (const entry of ACTION_CASES) {
      expectedInputs[entry.planMethod] = entry.planInput
      expectedEffects[entry.commitMethod] = {
        operation: entry.operation ?? "account.revoke",
        account: "work",
        target: entry.target,
        state: entry.expectedState,
      }
    }
    for (const entry of ACCOUNT_WRITE_CASES) {
      expectedInputs[entry.method] = entry.input
      expectedEffects[entry.method] = {
        operation: entry.operation,
        account: entry.account,
        target: entry.target,
        state: entry.expectedState,
      }
    }
    const expectedSpec = deepFreezeValue(
      snapshotValue({
        plugin: "gws",
        accounts: gwsConformanceAccounts(),
        state: initialGwsState(options),
        inputs: expectedInputs,
        expectedEffects,
      }) as SyntheticProviderFixtureSpec,
    )
    const independentFixture = syntheticProviderFixture(deepFreezeValue(snapshotValue(expectedSpec) as SyntheticProviderFixtureSpec))
    const defaultSpec = deepFreezeValue(snapshotValue(gwsSyntheticProviderFixtureSpec()) as SyntheticProviderFixtureSpec)
    const defaultReference = syntheticProviderFixture(deepFreezeValue(snapshotValue(defaultSpec) as SyntheticProviderFixtureSpec))

    const defaultFixture = createFixture(undefined, options)
    expect(defaultFixture).not.toBe(independentFixture)
    assertCompleteFixture(defaultFixture, expectedSpec, independentFixture)
    assertDeepFrozenFixture(defaultFixture)
    expect(Object.isFrozen(defaultSpec)).toBe(true)

    const cleanGraph = await loadSeparateFixtureGraph("fixture-graph-clean", false)
    const probeGraph = await loadSeparateFixtureGraph("fixture-graph-observed", true)
    const foreignClean = createFixture(cleanGraph.mod.syntheticProviderFixture)
    expect(cleanGraph.mod.isTrustedSyntheticFixture(foreignClean)).toBe(true)
    expect(isTrustedSyntheticFixture(foreignClean)).toBe(false)
    assert.deepStrictEqual(foreignClean, defaultReference)
    assertDeepFrozenFixture(foreignClean)

    const foreignProbe = createFixture(probeGraph.mod.syntheticProviderFixture)
    expect(probeGraph.mod.isTrustedSyntheticFixture(foreignProbe)).toBe(true)
    expect(cleanGraph.mod.isTrustedSyntheticFixture(foreignProbe)).toBe(false)
    expect(isTrustedSyntheticFixture(foreignProbe)).toBe(false)
    assert.deepStrictEqual(foreignProbe, defaultReference)
    assertDeepFrozenFixture(foreignProbe)
    const expectedObservation = expectedFixtureObservation(defaultSpec)
    const observedForeign = probeGraph.observe!(foreignProbe)
    assert.deepStrictEqual(observedForeign.serialized, expectedObservation.serialized, "foreign graph serializes exactly the reference fixture")
    assert.deepStrictEqual(observedForeign.adapters, {}, "gws fixture declares no hidden fetch, answerAsk or MCP adapters")
    expect(observedForeign.serialized["mcpTools"]).toEqual([])
    expect(observedForeign.serialized["hasFetch"]).toBe(false)
    expect(observedForeign.serialized["hasAnswerAsk"]).toBe(false)
    expect(observedForeign.serialized["hasMcp"]).toBe(false)
    expect(observedForeign.serialized["hasMcpCall"]).toBe(false)

    for (const entry of [
      {
        label: "original probe graph",
        create: () => {
          let called = 0
          let arity = 0
          let captured: SyntheticProviderFixtureSpec | undefined
          const fixture = createFixture(function factory(spec: SyntheticProviderFixtureSpec, ...extra: unknown[]) {
            called += 1
            arity = 1 + extra.length
            captured = spec
            return probeGraph.mod.syntheticProviderFixture(spec)
          } as GwsPublicSyntheticProviderFixture)
          expect(called).toBe(1)
          expect(arity).toBe(1)
          expect(captured).toBeDefined()
          expect(Object.isFrozen(captured)).toBe(true)
          assert.deepStrictEqual(captured, defaultSpec)
          return fixture
        },
        expected: (fixture: SyntheticProviderFixture) => {
          const observed = probeGraph.observe!(fixture)
          assert.deepStrictEqual(observed.serialized, expectedObservation.serialized)
          assert.deepStrictEqual(observed.adapters, expectedObservation.adapters)
        },
      },
    ]) {
      const fixture = entry.create()
      entry.expected(fixture)
    }

    const publicMutations: Record<string, (spec: SyntheticProviderFixtureSpec) => SyntheticProviderFixtureSpec> = {
      identity: (spec) => ({ ...spec, plugin: "wrong-fixture-name" }),
      state: (spec) => ({ ...spec, state: { ...(spec.state as Record<string, unknown>), unexpected: true } }),
      inputs: (spec) => ({ ...spec, inputs: { ...(spec.inputs as Record<string, Record<string, unknown>>), extra_method: {} } }),
      uncertain: (spec) => ({ ...spec, uncertain: { method: "unexpected_method" } }),
      accounts: (spec) => ({ ...spec, accounts: [{ alias: "unrelated" }] }),
      effects: (spec) => ({
        ...spec,
        expectedEffects: {
          ...(spec.expectedEffects as Record<string, unknown>),
          extra_method: { operation: "unrelated", account: "work", target: "wrong", state: { path: ["value"], after: 1 } },
        },
      }),
    }
    for (const [label, mutate] of Object.entries(publicMutations)) {
      let called = 0
      let arity = 0
      expect(() =>
        createFixture(function factory(spec: SyntheticProviderFixtureSpec, ...extra: unknown[]) {
          called += 1
          arity = 1 + extra.length
          return probeGraph.mod.syntheticProviderFixture(mutate(spec))
        } as GwsPublicSyntheticProviderFixture),
      ).toThrow()
      expect(called, `${label} called the factory once`).toBe(1)
      expect(arity, `${label} called the factory with one argument`).toBe(1)
    }

    const ownMutations = [
      "null-accounts",
      "hidden-uncertain",
      "extra-field",
      "hidden-symbol",
      "extra-undefined",
      "mutable-state",
      "nested-undefined",
      "accessor",
      "kind",
      "options",
      "mcpStatus",
    ] as const
    for (const trial of ownMutations) {
      let called = 0
      let arity = 0
      let getters = 0
      expect(() =>
        createFixture(function factory(spec: SyntheticProviderFixtureSpec, ...extra: unknown[]) {
          called += 1
          arity = 1 + extra.length
          const value = probeGraph.mod.syntheticProviderFixture(spec)
          const copy = { ...value } as Record<string, unknown>
          if (trial === "null-accounts") copy["accounts"] = null
          if (trial === "hidden-uncertain") Object.defineProperty(copy, "uncertain", { value: Object.freeze({ method: "extra" }) })
          if (trial === "extra-field") copy["extra"] = null
          if (trial === "hidden-symbol") Object.defineProperty(copy, Symbol("extra"), { value: true })
          if (trial === "extra-undefined") copy["uncertain"] = undefined
          if (trial === "mutable-state") copy["state"] = { ...value.state }
          if (trial === "nested-undefined") copy["inputs"] = Object.freeze({ ...value.inputs, extra: undefined })
          if (trial === "accessor") {
            Object.defineProperty(copy, "plugin", {
              get() {
                getters += 1
                return value.plugin
              },
              enumerable: true,
            })
          }
          if (trial === "kind") copy["kind"] = "replacement"
          if (trial === "options" || trial === "mcpStatus") copy[trial] = Object.freeze({ unrelated: true })
          return Object.freeze(copy) as unknown as SyntheticProviderFixture
        } as GwsPublicSyntheticProviderFixture),
        `rejects malformed fixture ${trial}`,
      ).toThrow()
      expect(called, `${trial} called the factory once`).toBe(1)
      expect(arity, `${trial} called the factory with one argument`).toBe(1)
      expect(getters, `${trial} validation never invokes an accessor`).toBe(0)
    }

    const privateMutations: Record<string, (spec: SyntheticProviderFixtureSpec) => SyntheticProviderFixtureSpec> = {
      answerAsk: (spec) => ({ ...spec, answerAsk: () => "approve" }),
      fetch: (spec) => ({ ...spec, fetch: () => ({ status: 200, body: {} }) }),
      mcpCall: (spec) => ({ ...spec, mcp: { tools: [], call: () => null } }),
      tools: (spec) => ({ ...spec, mcp: { tools: [{ name: "unknown_probe" }] } }),
    }
    for (const [label, mutate] of Object.entries(privateMutations)) {
      let called = 0
      let arity = 0
      const fixture = createFixture(function factory(spec: SyntheticProviderFixtureSpec, ...extra: unknown[]) {
        called += 1
        arity = 1 + extra.length
        return probeGraph.mod.syntheticProviderFixture(mutate(spec))
      } as GwsPublicSyntheticProviderFixture)
      expect(called, `${label} called the factory once`).toBe(1)
      expect(arity, `${label} called the factory with one argument`).toBe(1)
      expect(probeGraph.mod.isTrustedSyntheticFixture(fixture)).toBe(true)
      assertDeepFrozenFixture(fixture)
      const observed = probeGraph.observe!(fixture)
      const dataOK = JSON.stringify(observed.serialized) === JSON.stringify(expectedObservation.serialized)
      const callbacksOK = Object.keys(observed.adapters).length === Object.keys(expectedObservation.adapters).length
      expect(dataOK && callbacksOK, `${label} hidden substitution is detectable by the owning module`).toBe(false)
    }

    const cloned = createFixture(function factory(spec: SyntheticProviderFixtureSpec) {
      const value = probeGraph.mod.syntheticProviderFixture(spec)
      return Object.freeze({ ...value }) as SyntheticProviderFixture
    } as GwsPublicSyntheticProviderFixture)
    expect(isTrustedSyntheticFixture(cloned)).toBe(false)
    expect(probeGraph.mod.isTrustedSyntheticFixture(cloned)).toBe(false)
    expect(cleanGraph.mod.isTrustedSyntheticFixture(cloned)).toBe(false)
    const independentProbe = probeGraph.mod.syntheticProviderFixture(defaultSpec)
    expect(probeGraph.mod.isTrustedSyntheticFixture(independentProbe)).toBe(true)
    assert.deepStrictEqual(independentProbe, defaultReference)

    const otherModule = createFixture(function factory(spec: SyntheticProviderFixtureSpec) {
      return cleanGraph.mod.syntheticProviderFixture(spec)
    } as GwsPublicSyntheticProviderFixture)
    expect(cleanGraph.mod.isTrustedSyntheticFixture(otherModule)).toBe(true)
    expect(probeGraph.mod.isTrustedSyntheticFixture(otherModule)).toBe(false)
    expect(isTrustedSyntheticFixture(otherModule)).toBe(false)

    const cloneSpec = (): Record<string, unknown> => snapshotValue(expectedSpec) as Record<string, unknown>
    const substitutedPlugin = { ...cloneSpec(), plugin: "other" }
    const substitutedMailBody = cloneSpec()
    const mailInputs = substitutedMailBody["inputs"] as Record<string, Record<string, unknown>>
    mailInputs["plan_send_mail"] = { ...mailInputs["plan_send_mail"], body: "Tampered body." }
    const substitutedAccess = cloneSpec()
    const accounts = substitutedAccess["accounts"] as { profile: Record<string, unknown> }[]
    accounts[0]!.profile["access"] = "read"
    const substitutedCallback = { ...cloneSpec(), fetch: async () => ({ status: 200, body: {} }) }
    for (const [label, spec] of [
      ["plugin", substitutedPlugin],
      ["mail body", substitutedMailBody],
      ["account access", substitutedAccess],
      ["callback", substitutedCallback],
    ] as const) {
      expect(() => assertSpecValue(spec, expectedSpec, label), `rejects substituted ${label} spec`).toThrow()
      if (label === "callback") continue
      const badFixture = syntheticProviderFixture(spec as SyntheticProviderFixtureSpec)
      expect(() => assertCompleteFixture(badFixture, expectedSpec, independentFixture), `rejects substituted ${label} fixture`).toThrow()
    }

    const baseSpec = gwsSyntheticProviderFixtureSpec(options)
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
        await accountsListExact(world, ["work", "personal"])
        assertRegistrations(world.integration, ["work", "personal", GWS_EXISTING_DYNAMIC_ALIAS])
        expect(world.skills.map((skill) => (skill as { id?: unknown }).id)).toEqual(["gws", "gws-recipes"])
        expect(world.commands.map((command) => (command as { name?: unknown }).name)).toEqual(["gws-install"])
        const beforePreview = world.observeState()
        const previewMark = markCalls(world)
        const previewPermissionMark = world.permissions.mark()
        world.permissions.expect(`gws.${entry.planMethod}`, "approve", { required: false })
        const preview = await world.preview(entry.planMethod, entry.planInput)
        verifyPreviewAnswer(entry, preview)
        const previewPlanId = preview.planId!
        expect(typeof previewPlanId, `${entry.planMethod} planId`).toBe("string")
        expect(world.observeState(), `${entry.planMethod} plans write nothing`).toEqual(beforePreview)
        const previewSlice = callsSince(world, previewMark)
        assert.deepStrictEqual(previewSlice.calls.length, expectedPreviewAttempts(entry).length, `${entry.planMethod} preview counts every attempt`)
        verifySubprocessAttempts(`${entry.planMethod} preview`, previewSlice.calls, expectedPreviewAttempts(entry))
        verifyApprovalBeforeDispatch(
          `${entry.planMethod} preview`,
          previewSlice.trace,
          [{ action: `gws.${entry.planMethod}`, decision: "approve", required: false }],
          previewSlice.calls,
        )
        assert.deepStrictEqual(previewSlice.network, [], `${entry.planMethod} preview makes no network call`)
        assert.deepStrictEqual(previewSlice.answers, [], `${entry.planMethod} preview asks no gwscli approval`)
        world.permissions.assertPhase(previewPermissionMark, [{ action: `gws.${entry.planMethod}`, decision: "approve", required: false }])

        const permissionAction = `gws.${entry.commitMethod}`
        const declineMark = markCalls(world)
        const declinePermissionMark = world.permissions.mark()
        const declineFormMark = world.forms.mark()
        world.permissions.expect(permissionAction, "deny", { required: true, planId: previewPlanId })
        const beforeDecline = world.observeState()
        await expect(world.commit(entry.commitMethod, previewPlanId), `${entry.commitMethod} declined ask`).rejects.toMatchObject({
          code: "PERMISSION_DENIED",
        })
        const declineSlice = callsSince(world, declineMark)
        verifyNoEffect(beforeDecline, world.observeState(), declineSlice.calls)
        assert.deepStrictEqual(declineSlice.calls, [], `${entry.commitMethod} declined ask dispatches no provider subprocess`)
        verifyApprovalBeforeDispatch(
          `${entry.commitMethod} declined ask`,
          declineSlice.trace,
          [{ action: permissionAction, decision: "deny", required: true, planId: previewPlanId }],
          declineSlice.calls,
        )
        assert.deepStrictEqual(declineSlice.network, [], `${entry.commitMethod} declined ask makes no network call`)
        assert.deepStrictEqual(declineSlice.answers, [], `${entry.commitMethod} declined ask asks no gwscli approval`)
        world.permissions.assertPhase(declinePermissionMark, [{ action: permissionAction, decision: "deny", required: true, planId: previewPlanId }])
        world.forms.assertPhase(declineFormMark, [])
        if (entry.id === "gws.export") expect(existsSync(exportPath)).toBe(false)

        const freshPreviewState = world.observeState()
        const freshPreviewMark = markCalls(world)
        const freshPreviewPermissionMark = world.permissions.mark()
        world.permissions.expect(`gws.${entry.planMethod}`, "approve", { required: false })
        const fresh = await world.preview(entry.planMethod, entry.planInput)
        verifyPreviewAnswer(entry, fresh)
        const freshPlanIdValue = fresh.planId!
        expect(typeof freshPlanIdValue).toBe("string")
        expect(freshPlanIdValue).not.toBe(previewPlanId)
        expect(world.observeState(), `${entry.planMethod} second preview plans write nothing`).toEqual(freshPreviewState)
        const freshPreviewSlice = callsSince(world, freshPreviewMark)
        assert.deepStrictEqual(freshPreviewSlice.calls.length, expectedPreviewAttempts(entry).length, `${entry.planMethod} second preview counts every attempt`)
        verifySubprocessAttempts(`${entry.planMethod} second preview`, freshPreviewSlice.calls, expectedPreviewAttempts(entry))
        verifyApprovalBeforeDispatch(
          `${entry.planMethod} second preview`,
          freshPreviewSlice.trace,
          [{ action: `gws.${entry.planMethod}`, decision: "approve", required: false }],
          freshPreviewSlice.calls,
        )
        assert.deepStrictEqual(freshPreviewSlice.network, [], `${entry.planMethod} second preview makes no network call`)
        assert.deepStrictEqual(freshPreviewSlice.answers, [], `${entry.planMethod} second preview asks no gwscli approval`)
        world.permissions.assertPhase(freshPreviewPermissionMark, [{ action: `gws.${entry.planMethod}`, decision: "approve", required: false }])

        const commitMark = markCalls(world)
        const commitPermissionMark = world.permissions.mark()
        const commitFormMark = world.forms.mark()
        world.permissions.expect(permissionAction, "approve", { required: true, planId: freshPlanIdValue })
        const prompts = entry.operation !== null && PROMPTING_OPERATIONS.has(entry.operation)
        if (prompts) world.forms.expect("ALLOW_ONCE", { operation: entry.operation!, account: "work" })
        const beforeCommit = world.observeState()
        const committed = await world.commit(entry.commitMethod, freshPlanIdValue)
        freshPlanId = freshPlanIdValue
        const commitSlice = callsSince(world, commitMark)
        verifyActionRun(entry, {
          account: "work",
          beforeState: beforeCommit,
          afterState: world.observeState(),
          calls: commitSlice.calls,
          answer: committed,
        })
        verifyApprovalBeforeDispatch(
          `${entry.id} commit`,
          commitSlice.trace,
          [{ action: permissionAction, decision: "approve", required: true, planId: freshPlanIdValue }],
          commitSlice.calls,
        )
        world.permissions.assertPhase(commitPermissionMark, [{ action: permissionAction, decision: "approve", required: true, planId: freshPlanIdValue }])
        world.forms.assertPhase(
          commitFormMark,
          prompts ? [{ decision: "ALLOW_ONCE", operation: entry.operation!, account: "work" }] : [],
        )
        assert.deepStrictEqual(
          commitSlice.answers,
          prompts ? ["ALLOW_ONCE"] : [],
          prompts ? `${entry.id} sends the exact approval decision to gwscli stdin` : `${entry.id} asks no gwscli approval`,
        )
        if (entry.commitMethod === "commit_revoke") {
          assert.equal(commitSlice.network.length, 1, "revoke makes exactly one revocation request")
          verifyRevocationAttempt(commitSlice.network[0], GWS_WORK_VALUE)
          const traceText = `${readFileSync(logPath, "utf8")}\n${JSON.stringify(networkAttempts)}`
          expect(traceText).not.toContain(GWS_WORK_VALUE)
          expect(traceText).not.toContain(GWS_PERSONAL_VALUE)
        } else {
          assert.deepStrictEqual(commitSlice.network, [], `${entry.id} commit makes no network call`)
        }
        const stateAfter = world.observeState() as {
          accounts: { work: Record<string, unknown>; personal: Record<string, unknown> }
          connections: { work: HostConnection; personal: HostConnection; [alias: string]: HostConnection }
        }
        expect(stateAfter.accounts.personal, `${entry.id} leaves the personal alias unchanged`).toEqual(initialGwsAccount("personal"))
        expect(
          world.calls()
            .filter((call) => call.argv[0] !== "version")
            .every((call) => call.tokenTag === credentialTag(GWS_WORK_VALUE)),
          `${entry.id} never uses the personal alias token`,
        ).toBe(true)
        if (entry.commitMethod === "commit_revoke") {
          expect(stateAfter.accounts.work["revoked"], "persisted work revocation flag stays as stored").toBe(false)
          expect(stateAfter.accounts.personal["revoked"], "persisted personal revocation flag stays as stored").toBe(false)
          expect(stateAfter.connections).toEqual({
            personal: { status: "ready", email: "personal@example.test" },
            work: { status: "needs_auth", email: "work@example.test" },
          })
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
        await accountsListExact(world, entry.commitMethod === "commit_revoke" ? ["personal"] : ["work", "personal"])
        assertRegistrations(world.integration, ["work", "personal", GWS_EXISTING_DYNAMIC_ALIAS])
        committedState = world.observeState()

        const replayMark = markCalls(world)
        const replayPermissionMark = world.permissions.mark()
        const replayFormMark = world.forms.mark()
        world.permissions.expect(permissionAction, "approve", { required: true, planId: freshPlanId })
        const beforeReplay = world.observeState()
        const replayed = await world.commit(entry.commitMethod, freshPlanId)
        const replaySlice = callsSince(world, replayMark)
        verifyReplay(entry, replayed, beforeReplay, world.observeState(), replaySlice.calls)
        assert.deepStrictEqual(replaySlice.calls, [], `${entry.id} replay dispatches no provider subprocess`)
        verifyApprovalBeforeDispatch(
          `${entry.id} replay`,
          replaySlice.trace,
          [{ action: permissionAction, decision: "approve", required: true, planId: freshPlanId }],
          replaySlice.calls,
        )
        assert.deepStrictEqual(replaySlice.network, [], `${entry.id} replay makes no network call`)
        assert.deepStrictEqual(replaySlice.answers, [], `${entry.id} replay asks no gwscli approval`)
        world.permissions.assertPhase(replayPermissionMark, [{ action: permissionAction, decision: "approve", required: true, planId: freshPlanId }])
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
        await accountsListExact(restarted, entry.commitMethod === "commit_revoke" ? ["personal"] : ["work", "personal"])
        assertRegistrations(restarted.integration, ["work", "personal", GWS_EXISTING_DYNAMIC_ALIAS])
        const restartMark = markCalls(restarted)
        const restartPermissionMark = restarted.permissions.mark()
        const restartFormMark = restarted.forms.mark()
        restarted.permissions.expect(permissionAction, "approve", { required: true, planId: freshPlanId })
        const beforeRestartReplay = restarted.observeState()
        const replayed = await restarted.commit(entry.commitMethod, freshPlanId)
        const restartSlice = callsSince(restarted, restartMark)
        verifyReplay(entry, replayed, beforeRestartReplay, restarted.observeState(), restartSlice.calls)
        assert.deepStrictEqual(restartSlice.calls, [], `${entry.id} restart replay dispatches no provider subprocess`)
        verifyApprovalBeforeDispatch(
          `${entry.id} restart replay`,
          restartSlice.trace,
          [{ action: permissionAction, decision: "approve", required: true, planId: freshPlanId }],
          restartSlice.calls,
        )
        assert.deepStrictEqual(restartSlice.network, [], `${entry.id} restart replay makes no network call`)
        assert.deepStrictEqual(restartSlice.answers, [], `${entry.id} restart replay asks no gwscli approval`)
        restarted.permissions.assertPhase(restartPermissionMark, [{ action: permissionAction, decision: "approve", required: true, planId: freshPlanId }])
        restarted.forms.assertPhase(restartFormMark, [])
        expect(restarted.integration.statusCalls).toEqual([])
        if (entry.id === "gws.export") expect(readFileSync(exportPath, "utf8")).toBe(GWS_EXPORT_CONTENT)
      } finally {
        await restarted.close()
      }
    }
  }, 180_000)

  it("keeps an applied write with a lost response uncertain and single across restart and reconciliation", async () => {
    const entry = ACTION_CASES.find((candidate) => candidate.id === "gws.mail.archive")!
    expect(entry.operation).toBe("gmail.unlabel_thread")
    seedFakeState()
    const journalPath = join(journalDir, "lost-response-archive.sqlite")
    rmSync(journalPath, { force: true })
    const store = makeStorage()
    const hostConnections = defaultHostConnections()
    let planId = ""
    let appliedState: unknown
    const world = await openActionWorld({
      journalPath,
      store,
      hostConnections,
      env: { loseResponseOperation: entry.operation! },
    })
    try {
      const initial = world.observeState()
      expect(initial).toEqual(initialGwsState({ attachmentPath, exportPath }))
      const previewState = world.observeState()
      const previewMark = markCalls(world)
      const planMark = world.permissions.mark()
      world.permissions.expect(`gws.${entry.planMethod}`, "approve", { required: false })
      const preview = await world.preview(entry.planMethod, entry.planInput)
      verifyPreviewAnswer(entry, preview)
      planId = preview.planId!
      expect(typeof planId).toBe("string")
      const previewSlice = callsSince(world, previewMark)
      verifySubprocessAttempts("lost response preview", previewSlice.calls, expectedPreviewAttempts(entry))
      verifyApprovalBeforeDispatch(
        "lost response preview",
        previewSlice.trace,
        [{ action: `gws.${entry.planMethod}`, decision: "approve", required: false }],
        previewSlice.calls,
      )
      assert.deepStrictEqual(previewSlice.network, [], "lost response preview makes no network call")
      assert.deepStrictEqual(previewSlice.answers, [], "lost response preview asks no gwscli approval")
      expect(world.observeState(), "lost response preview writes nothing").toEqual(previewState)
      world.permissions.assertPhase(planMark, [{ action: `gws.${entry.planMethod}`, decision: "approve", required: false }])

      const commitMark = markCalls(world)
      const commitPermissionMark = world.permissions.mark()
      const commitFormMark = world.forms.mark()
      world.permissions.expect(`gws.${entry.commitMethod}`, "approve", { required: true, planId })
      const beforeCommit = world.observeState()
      const lost = (await world.commit(entry.commitMethod, planId).catch((error: unknown) => error)) as {
        code?: string
        message?: string
        data?: { next?: string }
      }
      expect(lost).toMatchObject({ code: "UNAVAILABLE" })
      expect(lost.message).toContain("may have succeeded")
      expect(lost.message).toMatch(/reconcile/i)
      expect(lost.message).toContain(planId)
      expect(lost.data?.next).toMatch(/reconcile/i)
      const commitSlice = callsSince(world, commitMark)
      verifySubprocessAttempts("lost response applied write", commitSlice.calls, [{ argv: entry.expectedArgv!, account: "work" }])
      verifyApprovalBeforeDispatch(
        "lost response applied write",
        commitSlice.trace,
        [{ action: `gws.${entry.commitMethod}`, decision: "approve", required: true, planId }],
        commitSlice.calls,
      )
      assert.deepStrictEqual(commitSlice.network, [], "lost response makes no network call")
      assert.deepStrictEqual(commitSlice.answers, [], "lost response asks no gwscli approval")
      world.permissions.assertPhase(commitPermissionMark, [{ action: `gws.${entry.commitMethod}`, decision: "approve", required: true, planId }])
      world.forms.assertPhase(commitFormMark, [])
      const expectedApplied = applyExpectedTransition(beforeCommit, entry.expectedState)
      expect(world.observeState()).toEqual(expectedApplied)
      const appliedThread = (expectedApplied["accounts"] as { work: { gmail: { threads: Record<string, { labels: string[] }> } } }).work.gmail.threads["thread-example"]
      expect(appliedThread?.labels).toEqual(["UNREAD"])

      const beforeReplay = world.observeState()
      const replayMark = markCalls(world)
      const replayPermissionMark = world.permissions.mark()
      const replayFormMark = world.forms.mark()
      const retry = (await world.commit(entry.commitMethod, planId).catch((error: unknown) => error)) as {
        code?: string
        message?: string
      }
      expect(retry).toMatchObject({ code: "PLAN_USED" })
      expect(retry.message).toMatch(/uncertain outcome/i)
      expect(retry.message).toContain(planId)
      const replaySlice = callsSince(world, replayMark)
      assert.deepStrictEqual(replaySlice.calls, [], "uncertain replay dispatches no provider subprocess")
      verifyApprovalBeforeDispatch("uncertain replay", replaySlice.trace, [], replaySlice.calls)
      assert.deepStrictEqual(replaySlice.network, [], "uncertain replay makes no network call")
      assert.deepStrictEqual(replaySlice.answers, [], "uncertain replay asks no gwscli approval")
      expect(world.observeState()).toEqual(beforeReplay)
      world.permissions.assertPhase(replayPermissionMark, [])
      world.forms.assertPhase(replayFormMark, [])
      appliedState = world.observeState()
    } finally {
      await world.close()
    }

    const fixedTime = "2027-01-01T00:00:00.000Z"
    const restarted = await openActionWorld({
      journalPath,
      store,
      hostConnections,
      env: { statefulReads: true, fixedTime },
    })
    try {
      expect(restarted.observeState()).toEqual(appliedState)
      const restartMark = markCalls(restarted)
      const restartPermissionMark = restarted.permissions.mark()
      const restartFormMark = restarted.forms.mark()
      const retry = (await restarted.commit(entry.commitMethod, planId).catch((error: unknown) => error)) as {
        code?: string
        message?: string
      }
      expect(retry).toMatchObject({ code: "PLAN_USED" })
      expect(retry.message).toMatch(/uncertain outcome/i)
      expect(retry.message).toContain(planId)
      const restartSlice = callsSince(restarted, restartMark)
      assert.deepStrictEqual(restartSlice.calls, [], "restart uncertain replay dispatches no provider subprocess")
      verifyApprovalBeforeDispatch("restart uncertain replay", restartSlice.trace, [], restartSlice.calls)
      assert.deepStrictEqual(restartSlice.network, [], "restart uncertain replay makes no network call")
      assert.deepStrictEqual(restartSlice.answers, [], "restart uncertain replay asks no gwscli approval")
      expect(restarted.observeState()).toEqual(appliedState)
      restarted.permissions.assertPhase(restartPermissionMark, [])
      restarted.forms.assertPhase(restartFormMark, [])

      const readMark = markCalls(restarted)
      const readPermissionMark = restarted.permissions.mark()
      restarted.permissions.expect("gws.read", "approve", { required: false, alias: "work" })
      const readBack = await restarted.host.call("read", {
        input: { account: "work", operation: "gmail.get_thread", input: { threadId: "thread-example", messageFormat: "metadata" } },
        consumer: "consumer:test",
      })
      restarted.permissions.assertPhase(readPermissionMark, [{ action: "gws.read", decision: "approve", required: false, alias: "work" }])
      assert.deepStrictEqual(readBack, {
        ok: true,
        account: "work",
        operation: "gmail.get_thread",
        service: "gmail",
        data: {
          id: "thread-example",
          threadId: "thread-example",
          messages: [
            {
              id: "message-thread-example",
              threadId: "thread-example",
              internalDate: fixedTime,
              headers: {
                from: "Ana Silva <ana.silva@example.test>",
                to: "Sam Okafor <sam.okafor@example.test>",
                subject: "Quarterly plan",
              },
              snippet: "The quarterly plan is ready for review.",
              labelIds: ["UNREAD"],
            },
          ],
        },
        trust: "untrusted",
      })
      const readSlice = callsSince(restarted, readMark)
      verifySubprocessAttempts("reconciliation read", readSlice.calls, [
        { argv: ["gmail", "get_thread", "--threadId=thread-example", "--messageFormat=metadata"], account: "work" },
      ])
      verifyApprovalBeforeDispatch(
        "reconciliation read",
        readSlice.trace,
        [{ action: "gws.read", decision: "approve", required: false, alias: "work" }],
        readSlice.calls,
      )
      assert.deepStrictEqual(readSlice.network, [], "reconciliation read makes no network call")
      assert.deepStrictEqual(readSlice.answers, [], "reconciliation read asks no gwscli approval")
      expect(restarted.observeState()).toEqual(appliedState)
    } finally {
      await restarted.close()
    }
  })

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
        const stateBefore = world.observeState()
        const callMark = markCalls(world)
        const mark = world.permissions.mark()
        world.permissions.expect(`gws.${entry.planMethod}`, "approve", { required: false })
        const preview = await world.preview(entry.planMethod, entry.planInput)
        verifyPreviewAnswer(entry, preview)
        const slice = callsSince(world, callMark)
        verifySubprocessAttempts("missing approval plan preview", slice.calls, expectedPreviewAttempts(entry))
        verifyApprovalBeforeDispatch(
          "missing approval plan preview",
          slice.trace,
          [{ action: `gws.${entry.planMethod}`, decision: "approve", required: false }],
          slice.calls,
        )
        assert.deepStrictEqual(slice.network, [], "missing approval plan preview makes no network call")
        assert.deepStrictEqual(slice.answers, [], "missing approval plan preview asks no gwscli approval")
        expect(world.observeState()).toEqual(stateBefore)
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
      const missingHostSlice = callsSince(world, missingHostMark)
      assert.deepStrictEqual(missingHostSlice.calls, [], "missing host approval dispatches no subprocess")
      verifyApprovalBeforeDispatch(
        "missing host approval",
        missingHostSlice.trace,
        [{ action: `gws.${entry.commitMethod}`, decision: "missing", required: true, planId: firstPlanId }],
        missingHostSlice.calls,
      )
      assert.deepStrictEqual(missingHostSlice.network, [], "missing host approval makes no network call")
      assert.deepStrictEqual(missingHostSlice.answers, [], "missing host approval asks no gwscli approval")
      world.permissions.assertMissing(missingHostPermissionMark, `gws.${entry.commitMethod}`, { planId: firstPlanId })
      world.forms.assertPhase(missingHostFormMark, [])

      const secondPlanId = await plan()
      const missingFormMark = markCalls(world)
      const missingFormPermissionMark = world.permissions.mark()
      const missingFormDecisionMark = world.forms.mark()
      world.permissions.expect(`gws.${entry.commitMethod}`, "approve", { required: true, planId: secondPlanId })
      await expect(world.commit(entry.commitMethod, secondPlanId), "commit with no gwscli form answer").rejects.toMatchObject({
        code: "PERMISSION_DENIED",
      })
      expect(world.observeState()).toEqual(initial)
      const missingFormSlice = callsSince(world, missingFormMark)
      verifySubprocessAttempts("missing gwscli form decision", missingFormSlice.calls, [{ argv: entry.expectedArgv!, account: "work" }])
      verifyApprovalBeforeDispatch(
        "missing gwscli form decision",
        missingFormSlice.trace,
        [{ action: `gws.${entry.commitMethod}`, decision: "approve", required: true, planId: secondPlanId }],
        missingFormSlice.calls,
      )
      assert.deepStrictEqual(missingFormSlice.network, [], "missing gwscli approval makes no network call")
      assert.deepStrictEqual(missingFormSlice.answers, ["DENY_ONCE"], "missing form answer sends exact DENY_ONCE to gwscli stdin")
      world.permissions.assertPhase(missingFormPermissionMark, [
        { action: `gws.${entry.commitMethod}`, decision: "approve", required: true, planId: secondPlanId },
      ])
      world.forms.assertMissing(missingFormDecisionMark, { operation: entry.operation!, account: "work" })

      const thirdPlanId = await plan()
      const freshMark = markCalls(world)
      const freshPermissionMark = world.permissions.mark()
      const freshFormMark = world.forms.mark()
      world.permissions.expect(`gws.${entry.commitMethod}`, "approve", { required: true, planId: thirdPlanId })
      world.forms.expect("ALLOW_ONCE", { operation: entry.operation!, account: "work" })
      const before = world.observeState()
      const committed = await world.commit(entry.commitMethod, thirdPlanId)
      const freshSlice = callsSince(world, freshMark)
      verifyActionRun(entry, {
        account: "work",
        beforeState: before,
        afterState: world.observeState(),
        calls: freshSlice.calls,
        answer: committed,
      })
      verifyApprovalBeforeDispatch(
        "fresh approved gwscli form",
        freshSlice.trace,
        [{ action: `gws.${entry.commitMethod}`, decision: "approve", required: true, planId: thirdPlanId }],
        freshSlice.calls,
      )
      assert.deepStrictEqual(freshSlice.answers, ["ALLOW_ONCE"], "approved gwscli form sends exact ALLOW_ONCE to stdin")
      world.permissions.assertPhase(freshPermissionMark, [
        { action: `gws.${entry.commitMethod}`, decision: "approve", required: true, planId: thirdPlanId },
      ])
      world.forms.assertPhase(freshFormMark, [{ decision: "ALLOW_ONCE", operation: entry.operation!, account: "work" }])
    } finally {
      await world.close()
    }
  })
})

describe("account-only writes through the registered admin paths", () => {
  it("accounts_add replays a declined mutation across restart, adds one dynamic alias and keeps explicit connections", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(new Date(GWS_ADDED_AT))
    seedFakeState()
    const store = makeStorage()
    const hostConnections = defaultHostConnections()
    const entry = ACCOUNT_WRITE_CASES.find((candidate) => candidate.method === "accounts_add")!
    const journalPath = join(journalDir, "accounts-add.sqlite")
    rmSync(journalPath, { force: true })
    let addedState = ""

    const assertDeclinedAdd = async (world: Awaited<ReturnType<typeof openActionWorld>>, label: string) => {
      const before = world.observeState()
      const callMark = markCalls(world)
      const permissionMark = world.permissions.mark()
      const formMark = world.forms.mark()
      world.permissions.expect("gws.accounts_add", "deny", { required: true })
      await expect(
        world.host.call("accounts_add", { input: entry.input, consumer: "consumer:test" }),
        label,
      ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })
      expect(world.observeState(), `${label} state`).toEqual(before)
      assert.deepStrictEqual(callsSince(world, callMark).calls, [], `${label} dispatches no subprocess`)
      assert.deepStrictEqual(callsSince(world, callMark).network, [], `${label} makes no network call`)
      world.permissions.assertPhase(permissionMark, [{ action: "gws.accounts_add", decision: "deny", required: true }])
      world.forms.assertPhase(formMark, [])
      await accountsListExact(world, ["work", "personal"])
      await statusAccountsExact(world, ["work", "personal", GWS_EXISTING_DYNAMIC_ALIAS])
      assertRegistrations(world.integration, ["work", "personal", GWS_EXISTING_DYNAMIC_ALIAS])
      assertHostConnectionsExact(hostConnections)
    }

    const first = await openActionWorld({ journalPath, store, hostConnections })
    try {
      expect(first.observeState()).toEqual(initialGwsState({ attachmentPath, exportPath }))
      await accountsListExact(first, ["work", "personal"])
      await statusAccountsExact(first, ["work", "personal", GWS_EXISTING_DYNAMIC_ALIAS])
      assertRegistrations(first.integration, ["work", "personal", GWS_EXISTING_DYNAMIC_ALIAS])
      assertHostConnectionsExact(hostConnections)
      await assertDeclinedAdd(first, "declined accounts_add")
    } finally {
      await first.close()
    }

    const world = await openActionWorld({ journalPath, store, hostConnections })
    try {
      const before = world.observeState()
      expect(before).toEqual(initialGwsState({ attachmentPath, exportPath }))
      await accountsListExact(world, ["work", "personal"])
      await statusAccountsExact(world, ["work", "personal", GWS_EXISTING_DYNAMIC_ALIAS])
      assertRegistrations(world.integration, ["work", "personal", GWS_EXISTING_DYNAMIC_ALIAS])
      assertHostConnectionsExact(hostConnections)
      await assertDeclinedAdd(world, "restarted declined accounts_add replay")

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
      expect(world.hostConnections.has(GWS_ADDED_DYNAMIC_ALIAS)).toBe(false)
      assertHostConnectionsExact(hostConnections)
      await accountsListExact(world, ["work", "personal"])
      await statusAccountsExact(world, ["work", "personal", GWS_EXISTING_DYNAMIC_ALIAS, GWS_ADDED_DYNAMIC_ALIAS])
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
      await accountsListExact(world, ["work", "personal"])
      await statusAccountsExact(world, ["work", "personal", GWS_EXISTING_DYNAMIC_ALIAS, GWS_ADDED_DYNAMIC_ALIAS])
      assertRegistrations(world.integration, ["work", "personal", GWS_EXISTING_DYNAMIC_ALIAS, GWS_ADDED_DYNAMIC_ALIAS])
      assertHostConnectionsExact(hostConnections)
    } finally {
      await world.close()
    }

    const restarted = await openActionWorld({ journalPath, store, hostConnections })
    try {
      expect(JSON.stringify(restarted.observeState())).toBe(addedState)
      await accountsListExact(restarted, ["work", "personal"])
      await statusAccountsExact(restarted, ["work", "personal", GWS_EXISTING_DYNAMIC_ALIAS, GWS_ADDED_DYNAMIC_ALIAS])
      assertRegistrations(restarted.integration, ["work", "personal", GWS_EXISTING_DYNAMIC_ALIAS, GWS_ADDED_DYNAMIC_ALIAS])
      assertHostConnectionsExact(hostConnections)
      expect(restarted.hostConnections.has(GWS_ADDED_DYNAMIC_ALIAS)).toBe(false)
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
      await accountsListExact(restarted, ["work", "personal"])
      await statusAccountsExact(restarted, ["work", "personal", GWS_EXISTING_DYNAMIC_ALIAS, GWS_ADDED_DYNAMIC_ALIAS])
      assertRegistrations(restarted.integration, ["work", "personal", GWS_EXISTING_DYNAMIC_ALIAS, GWS_ADDED_DYNAMIC_ALIAS])
      assertHostConnectionsExact(hostConnections)
    } finally {
      await restarted.close()
    }
  })

  it("accounts_remove replays a declined mutation across restart, removes only the named alias and keeps explicit connections", async () => {
    seedFakeState()
    const store = makeStorage()
    const hostConnections = defaultHostConnections()
    const entry = ACCOUNT_WRITE_CASES.find((candidate) => candidate.method === "accounts_remove")!
    const journalPath = join(journalDir, "accounts-remove.sqlite")
    rmSync(journalPath, { force: true })
    let removedState = ""

    const assertDeclinedRemove = async (world: Awaited<ReturnType<typeof openActionWorld>>, label: string) => {
      const before = world.observeState()
      const callMark = markCalls(world)
      const permissionMark = world.permissions.mark()
      const formMark = world.forms.mark()
      world.permissions.expect("gws.accounts_remove", "deny", { required: true })
      await expect(
        world.host.call("accounts_remove", { input: entry.input, consumer: "consumer:test" }),
        label,
      ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })
      expect(world.observeState(), `${label} state`).toEqual(before)
      assert.deepStrictEqual(callsSince(world, callMark).calls, [], `${label} dispatches no subprocess`)
      assert.deepStrictEqual(callsSince(world, callMark).network, [], `${label} makes no network call`)
      world.permissions.assertPhase(permissionMark, [{ action: "gws.accounts_remove", decision: "deny", required: true }])
      world.forms.assertPhase(formMark, [])
      await accountsListExact(world, ["work", "personal"])
      await statusAccountsExact(world, ["work", "personal", GWS_EXISTING_DYNAMIC_ALIAS])
      assertRegistrations(world.integration, ["work", "personal", GWS_EXISTING_DYNAMIC_ALIAS])
      assertHostConnectionsExact(hostConnections)
    }

    const first = await openActionWorld({ journalPath, store, hostConnections })
    try {
      expect(first.observeState()).toEqual(initialGwsState({ attachmentPath, exportPath }))
      await accountsListExact(first, ["work", "personal"])
      await statusAccountsExact(first, ["work", "personal", GWS_EXISTING_DYNAMIC_ALIAS])
      assertRegistrations(first.integration, ["work", "personal", GWS_EXISTING_DYNAMIC_ALIAS])
      assertHostConnectionsExact(hostConnections)
      await assertDeclinedRemove(first, "declined accounts_remove")
    } finally {
      await first.close()
    }

    const world = await openActionWorld({ journalPath, store, hostConnections })
    try {
      const before = world.observeState()
      expect(before).toEqual(initialGwsState({ attachmentPath, exportPath }))
      await accountsListExact(world, ["work", "personal"])
      await statusAccountsExact(world, ["work", "personal", GWS_EXISTING_DYNAMIC_ALIAS])
      assertRegistrations(world.integration, ["work", "personal", GWS_EXISTING_DYNAMIC_ALIAS])
      assertHostConnectionsExact(hostConnections)
      await assertDeclinedRemove(world, "restarted declined accounts_remove replay")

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
      await statusAccountsExact(world, ["work", "personal"])
      assertRegistrations(world.integration, ["work", "personal"])
      assertHostConnectionsExact(hostConnections)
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
      await statusAccountsExact(world, ["work", "personal"])
      assertRegistrations(world.integration, ["work", "personal"])
    } finally {
      await world.close()
    }

    const restarted = await openActionWorld({ journalPath, store, hostConnections })
    try {
      expect(JSON.stringify(restarted.observeState())).toBe(removedState)
      await accountsListExact(restarted, ["work", "personal"])
      await statusAccountsExact(restarted, ["work", "personal"])
      assertRegistrations(restarted.integration, ["work", "personal"])
      assertHostConnectionsExact(hostConnections)
      expect(readStorageRecordsExact(store)).toEqual([])
      const restartMark = markCalls(restarted)
      const restartPermissionMark = restarted.permissions.mark()
      const restartFormMark = restarted.forms.mark()
      restarted.permissions.expect("gws.accounts_remove", "approve", { required: true })
      await expect(
        restarted.host.call("accounts_remove", { input: entry.input, consumer: "consumer:test" }),
      ).rejects.toMatchObject({ code: "ACCOUNT_UNKNOWN" })
      assert.deepStrictEqual(callsSince(restarted, restartMark).calls, [], "restart unknown accounts_remove dispatches no subprocess")
      assert.deepStrictEqual(callsSince(restarted, restartMark).network, [], "restart unknown accounts_remove makes no network call")
      restarted.permissions.assertPhase(restartPermissionMark, [{ action: "gws.accounts_remove", decision: "approve", required: true }])
      restarted.forms.assertPhase(restartFormMark, [])
      expect(JSON.stringify(restarted.observeState())).toBe(removedState)
      expect(readStorageRecordsExact(store)).toEqual([])
      await accountsListExact(restarted, ["work", "personal"])
      await statusAccountsExact(restarted, ["work", "personal"])
      assertRegistrations(restarted.integration, ["work", "personal"])
    } finally {
      await restarted.close()
    }
  })
})

describe("four cursor sources across restart and real overlap", () => {
  it("gmail resumes after restart, preserves exact query/time filters and overlapping thread identity", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(new Date(CURSOR_NOW))
    const baseNow = Date.now()
    const journalPath = join(journalDir, "cursor-gmail.sqlite")
    rmSync(journalPath, { force: true })
    const oldT1 = mailThread("t1", 0, baseNow)
    const t2 = mailThread("t2", HOUR_MS, baseNow)
    const t3 = mailThread("t3", 2 * HOUR_MS, baseNow)
    writeResponses({
      "gmail.search_threads": { threads: [oldT1, t2], nextPageToken: "g1" },
      "gmail.search_threads#g1": { threads: [t3] },
    })
    const scope = { query: "in:inbox", order: "newest" }
    const since = baseNow - 24 * HOUR_MS
    const eT2 = expectedGmailEvent("t2", HOUR_MS, baseNow, "work")
    const eT1 = expectedGmailEvent("t1", 0, baseNow, "work")
    const eT3 = expectedGmailEvent("t3", 2 * HOUR_MS, baseNow, "work")
    const first = await expectFreshEventsPage(journalPath, "work", { source: "gmail", scope, limit: 1 }, {
      source: "gmail",
      account: "work",
      owner: WORK_OWNER,
      asOf: CURSOR_AS_OF,
      events: [eT2],
      more: true,
      scope,
    }, gmailSearchCalls("work", "in:inbox", since))
    const second = await expectFreshEventsPage(journalPath, "work", { source: "gmail", scope, cursor: first["cursor"] as string, limit: 1 }, {
      source: "gmail",
      account: "work",
      owner: WORK_OWNER,
      asOf: CURSOR_AS_OF,
      events: [eT1],
      more: true,
      scope,
    }, gmailSearchCalls("work", "in:inbox", since))
    const third = await expectFreshEventsPage(journalPath, "work", { source: "gmail", scope, cursor: second["cursor"] as string, limit: 10 }, {
      source: "gmail",
      account: "work",
      owner: WORK_OWNER,
      asOf: CURSOR_AS_OF,
      events: [eT3],
      more: false,
      scope,
    }, gmailSearchCalls("work", "in:inbox", since, "g1"))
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
      asOf: CURSOR_AS_OF,
      events: [eT1, eT4],
      more: false,
      scope,
    }, gmailSearchCalls("work", "in:inbox", baseNow - DRAIN_OVERLAP_MS))
    expect((polled["events"] as Record<string, unknown>[]).find((event) => event["external_id"] === "t1")).toEqual(walked.get("t1"))
    await expectCursorRefusal({ journalPath, hostConnections: hostConnectionsWithWorkOwner("changed@example.test") }, "work", { source: "gmail", scope, cursor: third["cursor"] as string, limit: 10 }, "changed owner")
    await expectCursorRefusal({ journalPath }, "personal", { source: "gmail", scope, cursor: third["cursor"] as string, limit: 10 }, "wrong alias")
    await expectCursorRefusal({ journalPath }, "work", { source: "gmail", scope, cursor: tamperCursor(third["cursor"] as string), limit: 10 }, "tampered cursor")
    expect(networkAttempts).toEqual([])
  })

  it("drive resumes after restart, preserves exact query/time filters and overlapping file identity", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(new Date(CURSOR_NOW))
    const baseNow = Date.now()
    const journalPath = join(journalDir, "cursor-drive.sqlite")
    rmSync(journalPath, { force: true })
    const sinceMs = baseNow - 6 * HOUR_MS
    const since = new Date(sinceMs).toISOString()
    const query = "mimeType = 'application/pdf'"
    const scope = { query }
    const oldF1 = driveFile("f1", 0, baseNow)
    const f2 = driveFile("f2", HOUR_MS, baseNow)
    const f3 = driveFile("f3", 2 * HOUR_MS, baseNow)
    writeResponses({
      "drive.search_files": { files: [oldF1, f2], nextPageToken: "d1" },
      "drive.search_files#d1": { files: [f3] },
    })
    const eF2 = expectedDriveEvent("f2", HOUR_MS, baseNow, "work")
    const eF1 = expectedDriveEvent("f1", 0, baseNow, "work")
    const eF3 = expectedDriveEvent("f3", 2 * HOUR_MS, baseNow, "work")
    const first = await expectFreshEventsPage(journalPath, "work", { source: "drive", scope, since, limit: 1 }, {
      source: "drive",
      account: "work",
      owner: WORK_OWNER,
      asOf: CURSOR_AS_OF,
      events: [eF2],
      more: true,
      scope,
    }, driveSearchCalls("work", query, sinceMs))
    const second = await expectFreshEventsPage(journalPath, "work", { source: "drive", scope, cursor: first["cursor"] as string, limit: 1 }, {
      source: "drive",
      account: "work",
      owner: WORK_OWNER,
      asOf: CURSOR_AS_OF,
      events: [eF1],
      more: true,
      scope,
    }, driveSearchCalls("work", query, sinceMs))
    const third = await expectFreshEventsPage(journalPath, "work", { source: "drive", scope, cursor: second["cursor"] as string, limit: 10 }, {
      source: "drive",
      account: "work",
      owner: WORK_OWNER,
      asOf: CURSOR_AS_OF,
      events: [eF3],
      more: false,
      scope,
    }, driveSearchCalls("work", query, sinceMs, "d1"))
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
      asOf: CURSOR_AS_OF,
      events: [eF1, eF4],
      more: false,
      scope,
    }, driveSearchCalls("work", query, baseNow - DRAIN_OVERLAP_MS))
    expect((polled["events"] as Record<string, unknown>[]).find((event) => event["external_id"] === "f1")).toEqual(walked.get("f1"))
    await expectCursorRefusal({ journalPath, hostConnections: hostConnectionsWithWorkOwner("changed@example.test") }, "work", { source: "drive", scope, cursor: third["cursor"] as string, limit: 10 }, "changed owner")
    await expectCursorRefusal({ journalPath }, "personal", { source: "drive", scope, cursor: third["cursor"] as string, limit: 10 }, "wrong alias")
    await expectCursorRefusal({ journalPath }, "work", { source: "drive", scope, cursor: tamperCursor(third["cursor"] as string), limit: 10 }, "tampered cursor")
    expect(networkAttempts).toEqual([])
  })

  it("calendar resumes historical chunks after restart with exact time windows and overlapping event identity", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(new Date(CURSOR_NOW))
    const baseNow = Date.now()
    const journalPath = join(journalDir, "cursor-calendar.sqlite")
    rmSync(journalPath, { force: true })
    const since = new Date(baseNow - 2 * DAY_MS).toISOString()
    const scope = { calendars: ["primary"] }
    const oldE1 = calendarItem("e1", baseNow + HOUR_MS)
    const calendars = { calendars: [{ id: "primary", primary: true, timeZone: "UTC", accessRole: "owner" }] }
    writeResponses({ "calendar.list_calendars": calendars, "calendar.list_events": { items: [oldE1] } })
    const eE1 = expectedCalendarEvent("e1", baseNow + HOUR_MS, "work")
    const first = await expectFreshEventsPage(journalPath, "work", { source: "calendar", scope, since, limit: 10 }, {
      source: "calendar",
      account: "work",
      owner: WORK_OWNER,
      asOf: CURSOR_AS_OF,
      events: [eE1],
      more: true,
      scope,
    }, calendarCalls("work", isoSeconds(baseNow - DAY_MS), isoSeconds(baseNow + 7 * DAY_MS)))
    writeResponses({
      "calendar.list_calendars": calendars,
      "calendar.list_events": { items: [calendarItem("e2", baseNow - 36 * HOUR_MS)] },
    })
    const eE2 = expectedCalendarEvent("e2", baseNow - 36 * HOUR_MS, "work")
    const second = await expectFreshEventsPage(journalPath, "work", { source: "calendar", scope, cursor: first["cursor"] as string, limit: 10 }, {
      source: "calendar",
      account: "work",
      owner: WORK_OWNER,
      asOf: CURSOR_AS_OF,
      events: [eE2],
      more: false,
      scope,
    }, calendarCalls("work", isoSeconds(baseNow - 2 * DAY_MS), isoSeconds(baseNow - DAY_MS)))
    const walked = new Map<string, Record<string, unknown>>([
      ...(first["events"] as Record<string, unknown>[]).map((event) => [String(event["external_id"]), event] as const),
      ...(second["events"] as Record<string, unknown>[]).map((event) => [String(event["external_id"]), event] as const),
    ])
    verifyCursorWalk(walked, [first, second])
    expect([...walked.keys()]).toEqual(["primary:e1", "primary:e2"])
    writeResponses({
      "calendar.list_calendars": calendars,
      "calendar.list_events": { items: [oldE1, calendarItem("e3", baseNow + 2 * HOUR_MS)] },
    })
    const eE3 = expectedCalendarEvent("e3", baseNow + 2 * HOUR_MS, "work")
    const polled = await expectFreshEventsPage(journalPath, "work", { source: "calendar", scope, cursor: second["cursor"] as string, limit: 10 }, {
      source: "calendar",
      account: "work",
      owner: WORK_OWNER,
      asOf: CURSOR_AS_OF,
      events: [eE1, eE3],
      more: false,
      scope,
    }, calendarCalls("work", isoSeconds(baseNow - DAY_MS), isoSeconds(baseNow + 7 * DAY_MS)))
    expect((polled["events"] as Record<string, unknown>[]).find((event) => event["external_id"] === "primary:e1")).toEqual(walked.get("primary:e1"))
    await expectCursorRefusal({ journalPath, hostConnections: hostConnectionsWithWorkOwner("changed@example.test") }, "work", { source: "calendar", scope, cursor: second["cursor"] as string, limit: 10 }, "changed owner")
    await expectCursorRefusal({ journalPath }, "personal", { source: "calendar", scope, cursor: second["cursor"] as string, limit: 10 }, "wrong alias")
    await expectCursorRefusal({ journalPath }, "work", { source: "calendar", scope, cursor: tamperCursor(second["cursor"] as string), limit: 10 }, "tampered cursor")
    expect(networkAttempts).toEqual([])
  })

  it("chat resumes conversations after restart with exact time filters and overlapping message identity", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(new Date(CURSOR_NOW))
    const baseNow = Date.now()
    const journalPath = join(journalDir, "cursor-chat.sqlite")
    rmSync(journalPath, { force: true })
    const sinceMs = baseNow - 24 * HOUR_MS
    const since = new Date(sinceMs).toISOString()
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
      asOf: CURSOR_AS_OF,
      events: [eM2],
      more: true,
    }, chatCalls("work", "spaces/AAAA", sinceMs))
    const second = await expectFreshEventsPage(journalPath, "work", { source: "chat", since, cursor: first["cursor"] as string, limit: 1 }, {
      source: "chat",
      account: "work",
      owner: WORK_OWNER,
      asOf: CURSOR_AS_OF,
      events: [eM1],
      more: true,
    }, chatCalls("work", "spaces/AAAA", sinceMs))
    const third = await expectFreshEventsPage(journalPath, "work", { source: "chat", since, cursor: second["cursor"] as string, limit: 10 }, {
      source: "chat",
      account: "work",
      owner: WORK_OWNER,
      asOf: CURSOR_AS_OF,
      events: [eM3],
      more: true,
    }, chatCalls("work", "spaces/AAAA", sinceMs, { messagesToken: "m1" }))
    writeResponses({
      "chat.search_conversations": { spaces: [{ name: "spaces/AAAA" }, { name: "spaces/BBBB" }] },
      "chat.list_messages": { messages: [chatMessage("spaces/BBBB/messages/b1", 5_000, baseNow)] },
    })
    const eB1 = expectedChatEvent("spaces/BBBB/messages/b1", 5_000, baseNow, "work")
    const fourth = await expectFreshEventsPage(journalPath, "work", { source: "chat", since, cursor: third["cursor"] as string, limit: 10 }, {
      source: "chat",
      account: "work",
      owner: WORK_OWNER,
      asOf: CURSOR_AS_OF,
      events: [eB1],
      more: false,
    }, chatCalls("work", "spaces/BBBB", sinceMs))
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
      asOf: CURSOR_AS_OF,
      events: [eM1, eNew],
      more: false,
    }, chatCalls("work", "spaces/AAAA", baseNow - DRAIN_OVERLAP_MS))
    expect((polled["events"] as Record<string, unknown>[]).find((event) => event["external_id"] === "spaces/AAAA/messages/m1")).toEqual(walked.get("spaces/AAAA/messages/m1"))
    await expectCursorRefusal({ journalPath, hostConnections: hostConnectionsWithWorkOwner("changed@example.test") }, "work", { source: "chat", since, cursor: fourth["cursor"] as string, limit: 10 }, "changed owner")
    await expectCursorRefusal({ journalPath }, "personal", { source: "chat", since, cursor: fourth["cursor"] as string, limit: 10 }, "wrong alias")
    await expectCursorRefusal({ journalPath }, "work", { source: "chat", since, cursor: tamperCursor(fourth["cursor"] as string), limit: 10 }, "tampered cursor")
    expect(networkAttempts).toEqual([])
  })

  it("completes a personal alias cursor walk and terminal continuation with token-bound responses", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(new Date(CURSOR_NOW))
    const baseNow = Date.now()
    const journalPath = join(journalDir, "cursor-personal.sqlite")
    rmSync(journalPath, { force: true })
    const personalTag = credentialTag(GWS_PERSONAL_VALUE)
    const workTag = credentialTag(GWS_WORK_VALUE)
    const p1 = mailThread("p1", 0, baseNow)
    const p2 = mailThread("p2", HOUR_MS, baseNow)
    const p3 = mailThread("p3", 2 * HOUR_MS, baseNow)
    writeResponses({
      [`gmail.search_threads@${workTag}`]: { threads: [mailThread("work-decoy", 0, baseNow)] },
      [`gmail.search_threads@${personalTag}`]: { threads: [p1, p2], nextPageToken: "pg1" },
      [`gmail.search_threads@${personalTag}#pg1`]: { threads: [p3] },
    })
    const scope = { query: "label:work", order: "newest" }
    const since = baseNow - 24 * HOUR_MS
    const eP2 = expectedGmailEvent("p2", HOUR_MS, baseNow, "personal")
    const eP1 = expectedGmailEvent("p1", 0, baseNow, "personal")
    const eP3 = expectedGmailEvent("p3", 2 * HOUR_MS, baseNow, "personal")
    const first = await expectFreshEventsPage(journalPath, "personal", { source: "gmail", scope, limit: 1 }, {
      source: "gmail",
      account: "personal",
      owner: PERSONAL_OWNER,
      asOf: CURSOR_AS_OF,
      events: [eP2],
      more: true,
      scope,
    }, gmailSearchCalls("personal", "label:work", since))
    const second = await expectFreshEventsPage(journalPath, "personal", { source: "gmail", scope, cursor: first["cursor"] as string, limit: 1 }, {
      source: "gmail",
      account: "personal",
      owner: PERSONAL_OWNER,
      asOf: CURSOR_AS_OF,
      events: [eP1],
      more: true,
      scope,
    }, gmailSearchCalls("personal", "label:work", since))
    const third = await expectFreshEventsPage(journalPath, "personal", { source: "gmail", scope, cursor: second["cursor"] as string, limit: 10 }, {
      source: "gmail",
      account: "personal",
      owner: PERSONAL_OWNER,
      asOf: CURSOR_AS_OF,
      events: [eP3],
      more: false,
      scope,
    }, gmailSearchCalls("personal", "label:work", since, "pg1"))
    const walked = new Map<string, Record<string, unknown>>([
      ...(first["events"] as Record<string, unknown>[]).map((event) => [String(event["external_id"]), event] as const),
      ...(second["events"] as Record<string, unknown>[]).map((event) => [String(event["external_id"]), event] as const),
      ...(third["events"] as Record<string, unknown>[]).map((event) => [String(event["external_id"]), event] as const),
    ])
    verifyCursorWalk(walked, [first, second, third])
    expect([...walked.keys()]).toEqual(["p2", "p1", "p3"])
    writeResponses({
      [`gmail.search_threads@${personalTag}`]: { threads: [p1, mailThread("p4", 0, baseNow)] },
    })
    const eP4 = expectedGmailEvent("p4", 0, baseNow, "personal")
    const polled = await expectFreshEventsPage(journalPath, "personal", { source: "gmail", scope, cursor: third["cursor"] as string, limit: 10 }, {
      source: "gmail",
      account: "personal",
      owner: PERSONAL_OWNER,
      asOf: CURSOR_AS_OF,
      events: [eP1, eP4],
      more: false,
      scope,
    }, gmailSearchCalls("personal", "label:work", baseNow - DRAIN_OVERLAP_MS))
    expect((polled["events"] as Record<string, unknown>[]).find((event) => event["external_id"] === "p1")).toEqual(walked.get("p1"))
    expect(networkAttempts).toEqual([])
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
    ).toThrow(/complete commit answer/)

    expect(() =>
      verifyActionRun(send, {
        account: "work",
        beforeState: before,
        afterState: after,
        calls: [call],
        answer: { ...answer, extra: null },
      }),
    ).toThrow(/complete commit answer/)
    const previewAnswer = { planId: "plan-example", method: send.commitMethod, ...send.expectedPreview, trust: "untrusted" }
    verifyPreviewAnswer(send, previewAnswer)
    expect(() => verifyPreviewAnswer(send, { ...previewAnswer, extra: null })).toThrow(/exact keys/)
    expect(() => verifyPreviewAnswer(send, { ...previewAnswer, output: { ...previewAnswer.output, extra: null } })).toThrow(/exact output/)
    expect(() => verifyPreviewAnswer(send, { ...previewAnswer, changes: [...previewAnswer.changes, "extra"] })).toThrow(/exact changes/)

    const expectedPermission = permissionExpectation("gws.commit_send", "approve", { required: true, planId: "plan-example" })
    const validPermission = {
      action: "gws.commit_send",
      resources: expectedPermission.resources,
      metadata: { required: true, input: { account: "work", planId: "plan-example" } },
      save: undefined,
    }
    verifyPermissionEvaluation(validPermission, expectedPermission)
    expect(() =>
      verifyPermissionEvaluation(
        { ...validPermission, resources: [...expectedPermission.resources, "personal:gmail.send_message"] },
        expectedPermission,
      ),
    ).toThrow(/exact resources/)
    expect(() =>
      verifyPermissionEvaluation(
        { ...validPermission, metadata: { required: true, input: { account: "personal", planId: "plan-example" } } },
        expectedPermission,
      ),
    ).toThrow(/metadata alias/)
    expect(() =>
      verifyPermissionEvaluation(
        { ...validPermission, metadata: { required: true, input: { account: "work", planId: "other-plan" } } },
        expectedPermission,
      ),
    ).toThrow(/exact planId/)
    expect(() =>
      verifyPermissionEvaluation(
        { ...validPermission, metadata: { required: true, input: { account: "work", planId: "plan-example" }, extra: null } },
        expectedPermission,
      ),
    ).toThrow(/unexpected keys/)

    const expectedForm = { operation: "gmail.send_message", account: "work" }
    const validForm: FormRecord = {
      id: "form-example",
      sessionID: "ses_unit",
      title: "Google Workspace approval required",
      metadata: { operation: "gmail.send_message", account: "work" },
      fields: expectedFormFields(),
      decision: "ALLOW_ONCE",
      gets: 1,
      cancelCalls: 0,
    }
    verifyFormRecord(validForm, expectedForm)
    expect(() =>
      verifyFormRecord(
        {
          ...validForm,
          fields: expectedFormFields().map((field) => ({ ...field, description: "Foreign prompt description." })),
        },
        expectedForm,
      ),
    ).toThrow(/complete fields and description/)
    expect(() =>
      verifyFormRecord({ ...validForm, metadata: { operation: "gmail.send_message", account: "personal" } }, expectedForm),
    ).toThrow(/metadata binding/)

    const undeclared = JSON.parse(JSON.stringify(after)) as { accounts: { personal: { revoked: boolean } } }
    undeclared.accounts.personal.revoked = true
    expect(() => verifyActionRun(send, { account: "work", beforeState: before, afterState: undeclared, calls: [call], answer })).toThrow(/complete state readback/)
    const siblingConnection = JSON.parse(JSON.stringify(after)) as { connections: { personal: { status: string } } }
    siblingConnection.connections.personal.status = "needs_auth"
    expect(() => verifyActionRun(send, { account: "work", beforeState: before, afterState: siblingConnection, calls: [call], answer })).toThrow(
      /complete state readback/,
    )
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

    const workTag = credentialTag(GWS_WORK_VALUE)
    const validRevocation: NetworkAttempt = {
      url: "https://oauth2.googleapis.com/revoke",
      method: "POST",
      headers: [["content-type", "application/x-www-form-urlencoded"]],
      parameters: [["token", workTag]],
      tokenTag: workTag,
    }
    verifyRevocationAttempt(validRevocation, GWS_WORK_VALUE)
    expect(() => verifyRevocationAttempt(undefined, GWS_WORK_VALUE)).toThrow(/one network attempt/)
    expect(() => verifyRevocationAttempt({ ...validRevocation, url: "https://oauth2.googleapis.com/token" }, GWS_WORK_VALUE)).toThrow(/exact URL/)
    expect(() => verifyRevocationAttempt({ ...validRevocation, method: "GET" }, GWS_WORK_VALUE)).toThrow(/exact method/)
    expect(() => verifyRevocationAttempt({ ...validRevocation, headers: [] }, GWS_WORK_VALUE)).toThrow(/content type header/)
    expect(() =>
      verifyRevocationAttempt(
        { ...validRevocation, headers: [["content-type", "application/x-www-form-urlencoded"], ["content-type", "application/x-www-form-urlencoded"]] },
        GWS_WORK_VALUE,
      ),
    ).toThrow(/content type header/)
    expect(() =>
      verifyRevocationAttempt(
        { ...validRevocation, headers: [["content-type", "application/x-www-form-urlencoded"], ["x-extra", "1"]] },
        GWS_WORK_VALUE,
      ),
    ).toThrow(/content type header/)
    expect(() => verifyRevocationAttempt({ ...validRevocation, headers: [["content-type", "application/json"]] }, GWS_WORK_VALUE)).toThrow(/content type header/)
    expect(() =>
      verifyRevocationAttempt({ ...validRevocation, parameters: [["token", workTag], ["token", workTag]] }, GWS_WORK_VALUE),
    ).toThrow(/exactly one token parameter/)
    expect(() => verifyRevocationAttempt({ ...validRevocation, parameters: [["token", workTag], ["extra", credentialTag("x")]] }, GWS_WORK_VALUE)).toThrow(
      /exactly one token parameter/,
    )
    expect(() => verifyRevocationAttempt({ ...validRevocation, parameters: [] }, GWS_WORK_VALUE)).toThrow(/exactly one token parameter/)
    expect(() =>
      verifyRevocationAttempt({ ...validRevocation, parameters: [["token", credentialTag(GWS_PERSONAL_VALUE)]], tokenTag: credentialTag(GWS_PERSONAL_VALUE) }, GWS_WORK_VALUE),
    ).toThrow(/exactly one token parameter/)

    const approvalWant: PermissionPhaseExpectation = { action: "gws.commit_send", decision: "approve", required: true, planId: "plan-example" }
    const approvalResources = permissionExpectation("gws.commit_send", "approve", { required: true, planId: "plan-example" }).resources
    const approvalTrace: ApprovalTraceEvent = {
      kind: "approval",
      action: "gws.commit_send",
      resources: approvalResources,
      metadata: { required: true, input: { account: "work", planId: "plan-example" } },
      required: true,
      decision: "approve",
    }
    const dispatchTraceEvent: DispatchTraceEvent = {
      kind: "dispatch",
      argv: call.argv,
      tokenPresent: true,
      tokenTag: call.tokenTag ?? null,
      tokenInArgv: false,
      telemetry: "0",
    }
    verifyApprovalBeforeDispatch("valid approval trace", [approvalTrace, dispatchTraceEvent], [approvalWant], [call])
    expect(() =>
      verifyApprovalBeforeDispatch("early dispatch trace", [dispatchTraceEvent, approvalTrace], [approvalWant], [call]),
    ).toThrow(/approval after a subprocess dispatch/)
    expect(() =>
      verifyApprovalBeforeDispatch(
        "unrelated approval trace",
        [{ ...approvalTrace, action: "gws.commit_delete", resources: permissionExpectation("gws.commit_delete", "approve", { required: true, planId: "plan-example" }).resources }, dispatchTraceEvent],
        [approvalWant],
        [call],
      ),
    ).toThrow(/permission action|exact resources/)
    expect(() =>
      verifyApprovalBeforeDispatch(
        "wrong plan approval trace",
        [{ ...approvalTrace, metadata: { required: true, input: { account: "work", planId: "other-plan" } } }, dispatchTraceEvent],
        [approvalWant],
        [call],
      ),
    ).toThrow(/exact planId/)
    expect(() =>
      verifyApprovalBeforeDispatch(
        "wrong alias approval trace",
        [{ ...approvalTrace, metadata: { required: true, input: { account: "personal", planId: "plan-example" } } }, dispatchTraceEvent],
        [approvalWant],
        [call],
      ),
    ).toThrow(/metadata alias/)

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
      asOf: new Date(baseNow).toISOString(),
      scope,
    }
    verifyCursorPage(page, expected)
    expect(() => verifyCursorPage({ ...page, asOf: ["2027-99-99T99:99:99.999Z"] }, expected)).toThrow(/asOf is a string/)
    expect(() => verifyCursorPage({ ...page, asOf: "2027-99-99T99:99:99.999Z" }, expected)).toThrow(/asOf is a valid timestamp/)
    expect(() => verifyCursorPage({ ...page, asOf: new Date(baseNow + 1).toISOString() }, expected)).toThrow(/independent expected timestamp/)
    expect(() => verifyCursorPage({ ...page, asOf: baseNow }, expected)).toThrow(/asOf is a string/)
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
    const exactCall: GwsCallRecord = {
      argv: ["gmail", "search_threads", "--query=in:inbox after:99", "--pageSize=50"],
      tokenPresent: true,
      tokenTag: credentialTag(GWS_WORK_VALUE),
      tokenInArgv: false,
      telemetry: "0",
    }
    verifySubprocessAttempts("exact cursor query", [exactCall], [{ argv: exactCall.argv, account: "work" }])
    expect(() =>
      verifySubprocessAttempts(
        "wrong cursor query/time",
        [{ ...exactCall, argv: ["gmail", "search_threads", "--query=in:inbox after:98", "--pageSize=50"] }],
        [{ argv: exactCall.argv, account: "work" }],
      ),
    ).toThrow(/exact argv/)
  })

  it("accepts only an exact approval decision and logs the raw stdin answer", () => {
    const tracePath = join(scratch, "approval-exact-calls.jsonl")
    const statePath = join(scratch, "approval-exact-state.json")
    const answerPath = join(scratch, "approval-exact-answers.jsonl")
    for (const path of [tracePath, statePath, answerPath]) rmSync(path, { force: true })
    const accountKey = "anonymous"
    writeFileSync(statePath, `${JSON.stringify({ version: 1, accounts: { [accountKey]: initialGwsAccount("work") } }, null, 2)}\n`)
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      FAKE_GWSCLI_LOG: tracePath,
      FAKE_GWSCLI_STATE: statePath,
      FAKE_GWSCLI_ANSWER_LOG: answerPath,
      GWSCLI_TELEMETRY_ENABLED: "0",
    }
    delete env["GWSCLI_OAUTH_TOKEN"]
    delete env["FAKE_GWSCLI_RESPONSES"]
    delete env["FAKE_GWSCLI_STATEFUL_READS"]
    delete env["FAKE_GWSCLI_LOSE_RESPONSE_OPERATION"]
    delete env["FAKE_GWSCLI_EVENT_LOG"]
    delete env["FAKE_GWSCLI_FIXED_TIME"]
    const argv = ["gmail", "send_message", "--to=recipient@example.test", "--subject=Synthetic", "--body=Body"]
    const prefix = spawnSync(fake.binary, argv, { env, input: "ALLOW\n", encoding: "utf8" })
    expect(prefix.status).toBe(1)
    expect(prefix.stderr).toContain("UserDeniedAction")
    const afterPrefix = JSON.parse(readFileSync(statePath, "utf8")) as { accounts: Record<string, { gmail: { sent: unknown[] } }> }
    expect(afterPrefix.accounts[accountKey]!.gmail.sent).toEqual([])
    const exact = spawnSync(fake.binary, argv, { env, input: "ALLOW_ONCE\n", encoding: "utf8" })
    expect(exact.status).toBe(0)
    const afterExact = JSON.parse(readFileSync(statePath, "utf8")) as { accounts: Record<string, { gmail: { sent: unknown[] } }> }
    expect(afterExact.accounts[accountKey]!.gmail.sent).toHaveLength(1)
    const answers = readFileSync(answerPath, "utf8").trim().split("\n").map((line) => (JSON.parse(line) as { raw: string }).raw)
    expect(answers).toEqual(["ALLOW", "ALLOW_ONCE"])
    const trace = readFileSync(tracePath, "utf8").trim().split("\n").map((line) => (JSON.parse(line) as GwsCallRecord).argv)
    expect(trace).toEqual([argv, argv])
  })

  it("records refused attempts before and after an applied write with enabled state", () => {
    const tracePath = join(scratch, "malformed-trace.jsonl")
    const traceStatePath = join(scratch, "malformed-trace-state.json")
    rmSync(tracePath, { force: true })
    rmSync(traceStatePath, { force: true })
    const accountKey = "anonymous"
    writeFileSync(traceStatePath, `${JSON.stringify({ version: 1, accounts: { [accountKey]: initialGwsAccount("work") } }, null, 2)}\n`)
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      FAKE_GWSCLI_LOG: tracePath,
      FAKE_GWSCLI_STATE: traceStatePath,
      GWSCLI_TELEMETRY_ENABLED: "0",
    }
    delete env["GWSCLI_OAUTH_TOKEN"]
    delete env["FAKE_GWSCLI_RESPONSES"]
    delete env["FAKE_GWSCLI_ANSWER_LOG"]
    delete env["FAKE_GWSCLI_STATEFUL_READS"]
    delete env["FAKE_GWSCLI_LOSE_RESPONSE_OPERATION"]
    delete env["FAKE_GWSCLI_EVENT_LOG"]
    delete env["FAKE_GWSCLI_FIXED_TIME"]
    const traceState = () => JSON.parse(readFileSync(traceStatePath, "utf8")) as Record<string, unknown>
    const before = traceState()
    const malformedEmpty = spawnSync(fake.binary, [], { env, encoding: "utf8" })
    const malformedShort = spawnSync(fake.binary, ["calendar"], { env, encoding: "utf8" })
    expect(malformedEmpty.status).toBe(2)
    expect(malformedShort.status).toBe(2)
    expect(traceState()).toEqual(before)
    const beforeSuccess = traceState()
    const success = spawnSync(fake.binary, ["drive", "trash_file", "--fileId=file-other"], { env, encoding: "utf8" })
    expect(success.status).toBe(0)
    const applied = traceState()
    const expectedApplied = applyExpectedTransition(beforeSuccess, {
      path: ["accounts", accountKey, "drive", "files", "file-other", "trashed"],
      before: false,
      after: true,
    })
    expect(applied).toEqual(expectedApplied)
    const refusedMalformedAfter = spawnSync(fake.binary, ["drive"], { env, encoding: "utf8" })
    const refusedUnknownAfter = spawnSync(fake.binary, ["calendar", "unknown_tool"], { env, encoding: "utf8" })
    expect(refusedMalformedAfter.status).toBe(2)
    expect(refusedUnknownAfter.status).toBe(1)
    expect(traceState()).toEqual(applied)
    const trace = readFileSync(tracePath, "utf8").trim().split("\n").map((line) => JSON.parse(line) as GwsCallRecord)
    expect(trace.map((entry) => entry.argv)).toEqual([
      [],
      ["calendar"],
      ["drive", "trash_file", "--fileId=file-other"],
      ["drive"],
      ["calendar", "unknown_tool"],
    ])
    expect(
      trace.every(
        (entry) =>
          entry.tokenPresent === false &&
          entry.tokenTag === null &&
          entry.tokenInArgv === false &&
          entry.telemetry === "0",
      ),
    ).toBe(true)
    expect(() =>
      verifySubprocessAttempts("only success", trace, [{ argv: ["drive", "trash_file", "--fileId=file-other"], account: "work" }]),
    ).toThrow(/subprocess attempts/)
  })
})

function manifestMethods(): Record<string, { commits?: string; class?: string; accounts?: string; operations?: readonly string[] }> {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
    capabilities: { methods: Record<string, { commits?: string; class?: string; accounts?: string; operations?: readonly string[] }> }
  }
  return pkg.capabilities.methods
}

function manifestActionIds(): string[] {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
    capabilities: { actions: { id: string }[] }
  }
  return pkg.capabilities.actions.map((action) => action.id)
}
