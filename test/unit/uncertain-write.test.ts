import { randomUUID } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterAll, describe, expect, it } from "vitest"
import { register } from "@we-the-rebel-alliance/plugin-contract/register"
import { createHandlers } from "../../src/handlers/index.js"
import { manifest, packageVersion } from "../../src/manifest.js"
import { loadConfig } from "../../src/provider/domain/config.js"
import { Runtime } from "../../src/provider/index.js"
import { runProcess, type ApprovalHandler } from "../../src/provider/process/run.js"
import { registerHost } from "../support/register-host.js"

/**
 * Issue #173: an output cap or interruption after a write was dispatched must report an uncertain write with a stable
 * plan reference, reconcile advice and no automatic replay, while oversized reads keep their narrowing/export advice
 * and pre-dispatch refusals stay plainly non-effects. The fixture is a counted local fake gwscli with a disposable
 * Sheet state file; no real account is used.
 */

const FAKE = fileURLToPath(new URL("../fixtures/sheets-append-fake-gwscli.mjs", import.meta.url))
const ALLOW = [{ action: "*", resource: "*", effect: "allow" as const }]
const roots: string[] = []

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

interface SheetState {
  mode: string
  rows: string[]
  calls: Record<string, number>
}

function makeFixture(): { root: string; statePath: string; binary: string } {
  const root = mkdtempSync(join(homedir(), ".gws-sheets-173-"))
  roots.push(root)
  const statePath = join(root, "sheet-state.json")
  const quote = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`
  const binary = join(root, "gwscli")
  writeFileSync(
    binary,
    `#!/bin/sh\nFAKE_SHEETS_STATE=${quote(statePath)} exec ${quote(process.execPath)} ${quote(FAKE)} "$@"\n`,
    { mode: 0o700 },
  )
  return { root, statePath, binary }
}

function seedState(path: string, mode: string, rows: string[] = []): void {
  writeFileSync(path, JSON.stringify({ mode, rows, calls: {} } satisfies SheetState))
}

function readState(path: string): SheetState {
  return JSON.parse(readFileSync(path, "utf8")) as SheetState
}

function setMode(path: string, mode: string): void {
  const state = readState(path)
  state.mode = mode
  writeFileSync(path, JSON.stringify(state))
}

async function world(options: { root: string; statePath: string; binary: string; journalPath: string; approval?: ApprovalHandler; services?: string[]; writeRoots?: string[] }) {
  const config = loadConfig(
    {
      accounts: {
        work: {
          mode: "access_token",
          enabledServices: options.services ?? ["sheets"],
          tokenEnv: "GWS_SHEETS_173_VALUE",
        },
      },
      binary: { path: options.binary },
      audit: { enabled: false },
      execution: {
        maxStdoutBytes: 1024,
        ...(options.writeRoots === undefined ? {} : { allowedWriteRoots: options.writeRoots }),
      },
    },
    {},
  )
  const runtime = await Runtime.create(config, {
    pluginVersion: packageVersion,
    projectDirectory: "/home/example/project",
    env: { GWS_SHEETS_173_VALUE: "synthetic-value", FAKE_SHEETS_STATE: options.statePath },
    approval: options.approval ?? (async () => "ALLOW_ONCE"),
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
    execution: { path: options.journalPath },
    telemetry: { path: join(options.root, `events-${randomUUID()}.jsonl`), version: packageVersion },
  })
  const call = async (method: string, input: Record<string, unknown>, options: { signal?: AbortSignal } = {}) => host.call(method, { input, consumer: "consumer:test" }, options)
  const refusal = async (method: string, input: Record<string, unknown>, options: { signal?: AbortSignal } = {}) => {
    try {
      await call(method, input, options)
      return undefined
    } catch (error) {
      return error as Error & { code?: string; data?: { next?: string } }
    }
  }
  return {
    runtime,
    host,
    call,
    refusal,
    async close() {
      await registration.dispose()
      await runtime.close()
    },
  }
}

const ROW = "synthetic-row-173"
const APPEND = { spreadsheetId: "sheet-example", range: "Sheet1!A1", values: [ROW] }

function refusalText(error: Error & { data?: { next?: string } }): string {
  return `${error.message ?? ""} ${error.data?.next ?? ""}`
}

describe("uncertain write semantics after output caps and interruptions", () => {
  it("reports completion with exactly one row for a successful small append", async () => {
    const fixture = makeFixture()
    seedState(fixture.statePath, "small")
    const journalPath = join(fixture.root, "journal.sqlite")
    const plugin = await world({ ...fixture, journalPath })
    try {
      const plan = (await plugin.call("plan_sheets_append", { account: "work", ...APPEND })) as { planId: string; method: string }
      expect(plan.planId).toEqual(expect.any(String))
      expect(plan.method).toBe("sheets_append")
      expect(readState(fixture.statePath).rows).toEqual([])

      const committed = (await plugin.call("sheets_append", { planId: plan.planId })) as {
        output: { result: { updates: { updatedRows: number } } }
        trust: string
      }
      expect(committed.trust).toBe("untrusted")
      expect(committed.output.result.updates.updatedRows).toBe(1)
      expect(readState(fixture.statePath)).toMatchObject({ rows: [ROW], calls: { "sheets.append_values": 1 } })

      const readback = (await plugin.call("read", { account: "work", operation: "sheets.get_values", input: { spreadsheetId: "sheet-example", range: "Sheet1!A1" } })) as {
        data: { values: string[][] }
      }
      expect(readback.data.values).toEqual([["Row ID"], [ROW]])

      const repeated = await plugin.call("sheets_append", { planId: plan.planId })
      expect(repeated).toEqual(committed)
      expect(readState(fixture.statePath)).toMatchObject({ rows: [ROW], calls: { "sheets.append_values": 1 } })
    } finally {
      await plugin.close()
    }
  })

  it("reports an uncertain append on an oversized exit-0 response, replays durably across restart and reconciles one row", async () => {
    const fixture = makeFixture()
    seedState(fixture.statePath, "cap-exit0")
    const journalPath = join(fixture.root, "journal.sqlite")
    let plugin = await world({ ...fixture, journalPath })
    let planId = ""
    try {
      const plan = (await plugin.call("plan_sheets_append", { account: "work", ...APPEND })) as { planId: string }
      planId = plan.planId
      const failed = await plugin.refusal("sheets_append", { planId })
      expect(failed).toBeDefined()
      expect(failed?.code).toBe("TOO_LARGE")
      const text = refusalText(failed!)
      expect(text).toContain("may have succeeded")
      expect(text).toMatch(/reconcile the destination/i)
      expect(text).toMatch(/before any new plan/i)
      expect(text).toContain(planId)
      expect(text).toContain("sheets.append_values")
      expect(text).not.toContain(ROW)
      expect(text).not.toMatch(/narrow the request/i)
      expect(readState(fixture.statePath)).toMatchObject({ rows: [ROW], calls: { "sheets.append_values": 1 } })

      // Retrying the original plan does not dispatch the provider again.
      const retry = await plugin.refusal("sheets_append", { planId })
      expect(retry?.code).toBe("PLAN_USED")
      expect(retry?.message).toContain(planId)
      expect(retry?.message).toMatch(/uncertain outcome/i)
      expect(readState(fixture.statePath)).toMatchObject({ rows: [ROW], calls: { "sheets.append_values": 1 } })

      // The same journal after a restart keeps the uncertain outcome and still never repeats the append.
      await plugin.close()
      plugin = await world({ ...fixture, journalPath })
      const afterRestart = await plugin.refusal("sheets_append", { planId })
      expect(afterRestart?.code).toBe("PLAN_USED")
      expect(afterRestart?.message).toContain(planId)
      expect(afterRestart?.message).toMatch(/uncertain outcome/i)
      expect(readState(fixture.statePath)).toMatchObject({ rows: [ROW], calls: { "sheets.append_values": 1 } })

      // Independent readback establishes the applied row; the fixture held exactly one row throughout.
      const readback = (await plugin.call("read", { account: "work", operation: "sheets.get_values", input: { spreadsheetId: "sheet-example", range: "Sheet1!A1" } })) as {
        data: { values: string[][] }
      }
      expect(readback.data.values).toEqual([["Row ID"], [ROW]])
      expect(readState(fixture.statePath).rows).toEqual([ROW])

      // When readback cannot establish the result, the original uncertainty stays intact and nothing is repeated.
      setMode(fixture.statePath, "read-fail")
      const readFailed = await plugin.refusal("read", { account: "work", operation: "sheets.get_values", input: { spreadsheetId: "sheet-example", range: "Sheet1!A1" } })
      expect(readFailed?.code).toBe("UNAVAILABLE")
      const stillUncertain = await plugin.refusal("sheets_append", { planId })
      expect(stillUncertain?.code).toBe("PLAN_USED")
      expect(stillUncertain?.message).toMatch(/uncertain outcome/i)
      expect(readState(fixture.statePath)).toMatchObject({ rows: [ROW], calls: { "sheets.append_values": 1, "sheets.get_values": 2 } })
    } finally {
      await plugin.close()
    }
  })

  it.each([
    ["interrupt", "UNAVAILABLE"],
    ["exit1", "UNAVAILABLE"],
    ["cap-interrupt", "TOO_LARGE"],
  ] as const)("keeps a %s interruption after the row persisted uncertain and single", async (mode, expectedCode) => {
    const fixture = makeFixture()
    seedState(fixture.statePath, mode)
    const journalPath = join(fixture.root, "journal.sqlite")
    let plugin = await world({ ...fixture, journalPath })
    try {
      const plan = (await plugin.call("plan_sheets_append", { account: "work", ...APPEND })) as { planId: string }
      const failed = await plugin.refusal("sheets_append", { planId: plan.planId })
      expect(failed?.code).toBe(expectedCode)
      const text = refusalText(failed!)
      expect(text).toContain("may have succeeded")
      expect(text).toMatch(/reconcile (?:the )?destination/i)
      expect(text).toMatch(/before any new plan|then plan/i)
      expect(text).toContain(plan.planId)
      expect(text).not.toContain(ROW)
      expect(readState(fixture.statePath)).toMatchObject({ rows: [ROW], calls: { "sheets.append_values": 1 } })

      const retry = await plugin.refusal("sheets_append", { planId: plan.planId })
      expect(retry?.code).toBe("PLAN_USED")
      expect(retry?.message).toMatch(/uncertain outcome/i)
      expect(readState(fixture.statePath)).toMatchObject({ rows: [ROW], calls: { "sheets.append_values": 1 } })

      await plugin.close()
      plugin = await world({ ...fixture, journalPath })
      const afterRestart = await plugin.refusal("sheets_append", { planId: plan.planId })
      expect(afterRestart?.code).toBe("PLAN_USED")
      expect(afterRestart?.message).toMatch(/uncertain outcome/i)
      expect(readState(fixture.statePath)).toMatchObject({ rows: [ROW], calls: { "sheets.append_values": 1 } })
    } finally {
      await plugin.close()
    }
  })

  it("preserves narrowing and export advice for an ordinary oversized read without raw sheet content", async () => {
    const fixture = makeFixture()
    seedState(fixture.statePath, "read-oversize", ["existing-synthetic-row"])
    const journalPath = join(fixture.root, "journal.sqlite")
    const plugin = await world({ ...fixture, journalPath })
    try {
      const failed = await plugin.refusal("read", { account: "work", operation: "sheets.get_values", input: { spreadsheetId: "sheet-example", range: "Sheet1!A1" } })
      expect(failed?.code).toBe("TOO_LARGE")
      const text = refusalText(failed!)
      expect(text).toMatch(/narrow the request/i)
      expect(text).toContain("maxStdoutBytes")
      expect(text).not.toContain("may have succeeded")
      expect(text).not.toMatch(/reconcile the destination/i)
      expect(text).not.toContain("existing-synthetic-row")
      expect(readState(fixture.statePath)).toMatchObject({ rows: ["existing-synthetic-row"], calls: { "sheets.get_values": 1 } })
    } finally {
      await plugin.close()
    }
  })

  it("leaves zero changes for a declined append and keeps its refusal out of the uncertain state", async () => {
    const fixture = makeFixture()
    seedState(fixture.statePath, "decline")
    const journalPath = join(fixture.root, "journal.sqlite")
    const plugin = await world({ ...fixture, journalPath, approval: async () => "DENY_ONCE" })
    try {
      const plan = (await plugin.call("plan_sheets_append", { account: "work", ...APPEND })) as { planId: string }
      const declined = await plugin.refusal("sheets_append", { planId: plan.planId })
      expect(declined?.code).toBe("PERMISSION_DENIED")
      expect(declined?.message).toMatch(/approval was declined/i)
      expect(declined?.data?.next).toMatch(/do not ask again/i)
      expect(readState(fixture.statePath)).toMatchObject({ rows: [], calls: { "sheets.append_values": 1 } })

      const retry = await plugin.refusal("sheets_append", { planId: plan.planId })
      expect(retry?.code).toBe("PLAN_USED")
      expect(retry?.message).toMatch(/failed before completion/i)
      expect(retry?.message).not.toMatch(/uncertain outcome/i)
      expect(readState(fixture.statePath)).toMatchObject({ rows: [], calls: { "sheets.append_values": 1 } })
    } finally {
      await plugin.close()
    }
  })

  it("keeps a pre-dispatch commit validation failure out of the uncertain state with no provider call", async () => {
    const fixture = makeFixture()
    seedState(fixture.statePath, "small")
    const journalPath = join(fixture.root, "journal.sqlite")
    const destination = join(fixture.root, "export-destination")
    const plugin = await world({ ...fixture, journalPath, services: ["sheets", "drive"], writeRoots: [fixture.root] })
    try {
      const plan = (await plugin.call("plan_export", {
        account: "work",
        operation: "drive.download_file_content",
        input: { fileId: "file-example", destinationPath: destination },
      })) as { planId: string }
      mkdirSync(destination)
      const failed = await plugin.refusal("commit_export", { planId: plan.planId })
      expect(failed?.code).toBe("INPUT_INVALID")
      const text = refusalText(failed!)
      expect(text).toMatch(/destination is a directory/i)
      expect(text).not.toContain("may have succeeded")
      expect(readState(fixture.statePath).calls).toEqual({})

      const retry = await plugin.refusal("commit_export", { planId: plan.planId })
      expect(retry?.code).toBe("PLAN_USED")
      expect(retry?.message).toMatch(/failed before completion/i)
      expect(retry?.message).not.toMatch(/uncertain outcome/i)
      expect(readState(fixture.statePath).calls).toEqual({})
    } finally {
      await plugin.close()
    }
  })

  it("measures real process outcomes for genuine exit 0 plus cap, interruption and cancellation", async () => {
    const argv = ["sheets", "append_values", "--spreadsheetId=sheet-example", "--range=Sheet1!A1", `--values=${ROW}`]
    const run = async (mode: string, signal?: AbortSignal) => {
      const fixture = makeFixture()
      seedState(fixture.statePath, mode)
      const result = await runProcess({
        binary: fixture.binary,
        argv,
        cwd: fixture.root,
        env: { FAKE_SHEETS_STATE: fixture.statePath, PATH: process.env["PATH"] ?? "" },
        timeoutMs: 5_000,
        maxStdoutBytes: 1024,
        maxStderrBytes: 1024,
        operation: "sheets.append_values",
        account: "work",
        ...(signal === undefined ? {} : { signal }),
      })
      return { fixture, result }
    }

    const small = await run("small")
    expect(small.result).toMatchObject({ exitCode: 0, signal: null, outputCapped: false })
    expect(small.result.cancelled).toBeUndefined()
    expect(readState(small.fixture.statePath).rows).toEqual([ROW])

    const capped = await run("cap-exit0")
    expect(capped.result).toMatchObject({ exitCode: 0, signal: null, outputCapped: true })
    expect(readState(capped.fixture.statePath).rows).toEqual([ROW])

    const interrupted = await run("interrupt")
    expect(interrupted.result.exitCode).toBeNull()
    expect(interrupted.result.signal).toBe("SIGKILL")
    expect(interrupted.result.outputCapped).toBe(false)
    expect(readState(interrupted.fixture.statePath).rows).toEqual([ROW])

    const cancelling = makeFixture()
    seedState(cancelling.statePath, "cancel")
    const controller = new AbortController()
    const cancelledPromise = runProcess({
      binary: cancelling.binary,
      argv,
      cwd: cancelling.root,
      env: { FAKE_SHEETS_STATE: cancelling.statePath, PATH: process.env["PATH"] ?? "" },
      timeoutMs: 5_000,
      maxStdoutBytes: 1024,
      maxStderrBytes: 1024,
      operation: "sheets.append_values",
      account: "work",
      signal: controller.signal,
    })
    const deadline = Date.now() + 5_000
    while (readState(cancelling.statePath).rows.length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10))
    expect(readState(cancelling.statePath).rows).toEqual([ROW])
    controller.abort()
    const cancelled = await cancelledPromise
    expect(cancelled.cancelled).toBe(true)
    expect(cancelled.signal).toBe("SIGKILL")
    expect(readState(cancelling.statePath).rows).toEqual([ROW])
  })

  it.each([
    "partial-declined",
    "partial-429",
    "outcome-is-unknown",
    "unknown-transport",
    "http-429-truncated",
    "http-429-updated",
    "http-429-outcome-json",
    "http-429-outcome-text",
    "api-outcome-unknown",
    "api-write-applied",
    "api-deadline",
  ] as const)(
    "does not assert a definitive refusal without affirmative pre-mutation evidence and an empty stdout body for %s",
    async (mode) => {
      const fixture = makeFixture()
      seedState(fixture.statePath, mode)
      const journalPath = join(fixture.root, "journal.sqlite")
      const plugin = await world({ ...fixture, journalPath })
      try {
        const plan = (await plugin.call("plan_sheets_append", { account: "work", ...APPEND })) as { planId: string }
        const failed = await plugin.refusal("sheets_append", { planId: plan.planId })
        expect(failed?.code).toBe("UNAVAILABLE")
        const text = refusalText(failed!)
        expect(text).toContain("may have succeeded")
        expect(text).toMatch(/reconcile (?:the )?destination/i)
        expect(text).toContain(plan.planId)
        expect(text).not.toContain(ROW)
        expect(readState(fixture.statePath)).toMatchObject({ rows: [ROW], calls: { "sheets.append_values": 1 } })

        const retry = await plugin.refusal("sheets_append", { planId: plan.planId })
        expect(retry?.code).toBe("PLAN_USED")
        expect(retry?.message).toMatch(/uncertain outcome/i)
        expect(readState(fixture.statePath)).toMatchObject({ rows: [ROW], calls: { "sheets.append_values": 1 } })
      } finally {
        await plugin.close()
      }
    },
  )

  it.each([
    ["provider-refusal", "RATE_LIMITED"],
    ["provider-refusal-too-many", "RATE_LIMITED"],
    ["provider-refusal-unauthorized", "NEEDS_SIGN_IN"],
    ["provider-refusal-api", "RATE_LIMITED"],
  ] as const)("treats an unambiguous provider refusal as nothing written for %s", async (mode, expectedCode) => {
    const fixture = makeFixture()
    seedState(fixture.statePath, mode)
    const journalPath = join(fixture.root, "journal.sqlite")
    const plugin = await world({ ...fixture, journalPath })
    try {
      const plan = (await plugin.call("plan_sheets_append", { account: "work", ...APPEND })) as { planId: string }
      const refused = await plugin.refusal("sheets_append", { planId: plan.planId })
      expect(refused?.code).toBe(expectedCode)
      expect(readState(fixture.statePath)).toMatchObject({ rows: [], calls: { "sheets.append_values": 1 } })

      const retry = await plugin.refusal("sheets_append", { planId: plan.planId })
      expect(retry?.code).toBe("PLAN_USED")
      expect(retry?.message).toMatch(/failed before completion/i)
      expect(retry?.message).not.toMatch(/uncertain outcome/i)
      expect(readState(fixture.statePath)).toMatchObject({ rows: [], calls: { "sheets.append_values": 1 } })
    } finally {
      await plugin.close()
    }
  })

  it("classifies cancellation after an applied append as uncertain and replays without a second write", async () => {
    const fixture = makeFixture()
    seedState(fixture.statePath, "cancel")
    const journalPath = join(fixture.root, "journal.sqlite")
    const plugin = await world({ ...fixture, journalPath })
    try {
      const plan = (await plugin.call("plan_sheets_append", { account: "work", ...APPEND })) as { planId: string }
      const controller = new AbortController()
      const pending = plugin.refusal("sheets_append", { planId: plan.planId }, { signal: controller.signal })
      const deadline = Date.now() + 5_000
      while (readState(fixture.statePath).rows.length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10))
      expect(readState(fixture.statePath).rows).toEqual([ROW])
      controller.abort()
      const cancelled = await pending
      expect(cancelled?.code).toBe("UNAVAILABLE")
      const text = refusalText(cancelled!)
      expect(text).toContain("may have succeeded")
      expect(text).toMatch(/reconcile (?:the )?destination/i)
      expect(text).toContain(plan.planId)
      expect(text).not.toContain(ROW)
      expect(readState(fixture.statePath)).toMatchObject({ rows: [ROW], calls: { "sheets.append_values": 1 } })

      const retry = await plugin.refusal("sheets_append", { planId: plan.planId })
      expect(retry?.code).toBe("PLAN_USED")
      expect(retry?.message).toMatch(/uncertain outcome/i)
      expect(readState(fixture.statePath)).toMatchObject({ rows: [ROW], calls: { "sheets.append_values": 1 } })
    } finally {
      await plugin.close()
    }
  })
})
