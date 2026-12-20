import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { MethodCall } from "@we-the-rebel-alliance/plugin-contract/register"
import { buildCommand } from "../../src/provider/domain/command.js"
import { helperAdapter } from "../../src/provider/domain/helpers.js"
import type { MethodEntry } from "../../src/provider/domain/types.js"
import { createHandlers } from "../../src/handlers/index.js"
import { manifest } from "../../src/manifest.js"
import type { Runtime } from "../../src/provider/index.js"
import { account, testConfig, testRuntime } from "../support/config.js"
import { expectJsonClean } from "../support/json.js"
import { request as requestFor } from "../support/requests.js"

const NULL_RESULT_MARKER = "__JSON_NULL_RESULT__"
const FALSE_RESULT_MARKER = "__JSON_FALSE_RESULT__"
const ZERO_RESULT_MARKER = "__JSON_ZERO_RESULT__"
const EMPTY_STRING_RESULT_MARKER = "__JSON_EMPTY_STRING_RESULT__"

vi.mock("../../src/provider/domain/result.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/provider/domain/result.js")>()
  return {
    ...actual,
    parseResult(
      result: Parameters<typeof actual.parseResult>[0],
      options: Parameters<typeof actual.parseResult>[1],
    ) {
      const marker = result.stdout.toString("utf8")
      const values: Record<string, unknown> = {
        "__JSON_NULL_RESULT__": null,
        "__JSON_FALSE_RESULT__": false,
        "__JSON_ZERO_RESULT__": 0,
        "__JSON_EMPTY_STRING_RESULT__": "",
      }
      if (Object.hasOwn(values, marker)) {
        return {
          ok: true,
          data: values[marker],
          truncated: false,
          diagnostics: { exitCode: result.exitCode, durationMs: result.durationMs, bytes: 0 },
        }
      }
      return actual.parseResult(result, options)
    },
  }
})

const ctx = { sessionId: "ses_json", agentId: "build" }
const call = (overrides: Partial<MethodCall> = {}): MethodCall =>
  ({
    sessionID: "session",
    agent: "build",
    messageID: "message",
    id: "call",
    signal: new AbortController().signal,
    progress: async () => undefined,
    account: "personal",
    door: "tool",
    traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
    bus: { name: "gws", emit: async () => ({ ok: true }) as const },
    unguardedAgents: async () => ({ ok: true, agents: [] }) as const,
    ...overrides,
  }) as MethodCall

const runtimes: Runtime[] = []
const scratch: string[] = []
afterEach(async () => {
  delete process.env["FAKE_GWS_RESPONSES"]
  for (const runtime of runtimes.splice(0)) await runtime.close()
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function scratchDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  scratch.push(dir)
  return dir
}

async function runtime(services: string[], overrides: Record<string, unknown> = {}): Promise<Runtime> {
  const created = await testRuntime({
    accounts: { personal: account({ services, access: "write" }) },
    ...overrides,
  })
  runtimes.push(created)
  return created
}

describe("read output", () => {
  it("omits pagination when the read is not paginated", async () => {
    const gws = await runtime(["drive"])
    process.env["FAKE_GWS_RESPONSES"] = JSON.stringify({ "drive.files.get": { id: "f1" } })
    const answer = await gws.read({ operation: "drive.files.get", params: { fileId: "f1" } }, ctx)
    expectJsonClean(answer)
    expect(Object.hasOwn(answer, "pagination")).toBe(false)
    expect(answer.data).toEqual({ id: "f1" })
  })

  it("includes pagination with items when pages carry one item array", async () => {
    const gws = await runtime(["drive"])
    const pages = join(scratchDir("gws-json-pages-"), "pages.ndjson")
    writeFileSync(pages, '{"files":[{"id":"a"}],"nextPageToken":"p2"}\n{"files":[{"id":"b"}]}\n')
    process.env["FAKE_GWS_RESPONSES"] = JSON.stringify({ "drive.files.list": { $file: pages } })
    const answer = await gws.read(
      { operation: "drive.files.list", fields: "files(id),nextPageToken", pagination: { all: true } },
      ctx,
    )
    expectJsonClean(answer)
    expect(answer.pagination).toEqual({ pages: 2, items: 2, capped: false })
    expect(answer.data).toEqual([
      { files: [{ id: "a" }], nextPageToken: "p2" },
      { files: [{ id: "b" }] },
    ])
  })

  it("omits pagination items when a page has no single item array", async () => {
    const gws = await runtime(["drive"])
    process.env["FAKE_GWS_RESPONSES"] = JSON.stringify({
      "drive.files.list": { files: [{ id: "a" }], other: [] },
    })
    const answer = await gws.read(
      { operation: "drive.files.list", fields: "files(id),nextPageToken", pagination: { all: true } },
      ctx,
    )
    expectJsonClean(answer)
    expect(answer.pagination).toEqual({ pages: 1, capped: false })
    expect(Object.hasOwn(answer.pagination!, "items")).toBe(false)
  })

  it('returns "" for a successful empty body instead of undefined', async () => {
    const gws = await runtime(["drive"])
    const empty = join(scratchDir("gws-json-empty-"), "empty.out")
    writeFileSync(empty, "")
    process.env["FAKE_GWS_RESPONSES"] = JSON.stringify({ "drive.files.get": { $file: empty } })
    const answer = await gws.read({ operation: "drive.files.get", params: { fileId: "f1" } }, ctx)
    expect(answer.data).toBe("")
    expectJsonClean(answer)
  })

  it.each([
    ["null", NULL_RESULT_MARKER, null],
    ["false", FALSE_RESULT_MARKER, false],
    ["zero", ZERO_RESULT_MARKER, 0],
    ['""', EMPTY_STRING_RESULT_MARKER, ""],
  ])("preserves a JSON %s read result", async (_name, marker, expected) => {
    const gws = await runtime(["drive"])
    const file = join(scratchDir("gws-json-value-"), "value.json")
    writeFileSync(file, marker)
    process.env["FAKE_GWS_RESPONSES"] = JSON.stringify({ "drive.files.get": { $file: file } })
    const answer = await gws.read({ operation: "drive.files.get", params: { fileId: "f1" } }, ctx)
    expect(answer.data).toEqual(expected)
    expectJsonClean(answer)
  })
})

describe("plan previews", () => {
  it("omit absent optional preview fields and an absent stored files field", async () => {
    const gws = await runtime(["drive"])
    const plan = await gws.plan({ operation: "drive.files.delete", params: { fileId: "f1" } }, ctx)
    expectJsonClean(plan)
    for (const key of ["bodySummary", "uploads", "destination", "overwrite"]) {
      expect(Object.hasOwn(plan.preview, key), key).toBe(false)
    }
    const stored = gws.plans.get(plan.planId)!
    expect(Object.hasOwn(stored, "files")).toBe(false)
  })

  it("plan_export keeps destination and includes overwrite only when it is true", async () => {
    const gws = await runtime(["drive"])
    const table = createHandlers({
      runtime: gws,
      manifest,
      version: "0.0.0",
      state: { hostVersion: "2.6.4", accountProblems: [] },
    })
    const destination = join(scratchDir("gws-json-export-"), "out.bin")
    const base = { operation: "drive.files.get", params: { fileId: "f1", alt: "media" } }
    const withOverwrite = (await table.plan_export.run(
      { ...base, download: { path: destination, overwrite: true } },
      call(),
    )) as { output: { preview: Record<string, unknown> } }
    expectJsonClean(withOverwrite)
    expect(withOverwrite.output.preview.destination).toBe(destination)
    expect(withOverwrite.output.preview.overwrite).toBe(true)

    const withoutOverwrite = (await table.plan_export.run(
      { ...base, download: { path: destination } },
      call(),
    )) as { output: { preview: Record<string, unknown> } }
    expectJsonClean(withoutOverwrite)
    expect(withoutOverwrite.output.preview.destination).toBe(destination)
    expect(Object.hasOwn(withoutOverwrite.output.preview, "overwrite")).toBe(false)
  })

  it("helper previews omit absent uploads and bodySummary and keep present ones", () => {
    for (const [id, input] of [
      ["gmail.send", { to: "a@example.com", subject: "s", body: "b" }],
      ["gmail.reply", { messageId: "m1", body: "b" }],
      ["gmail.reply-all", { messageId: "m1", body: "b" }],
      ["gmail.forward", { messageId: "m1", to: "b@example.com" }],
    ] as const) {
      const built = helperAdapter(id)!.build(input, requestFor(id, { input }))
      expectJsonClean(built.preview)
      expect(Object.hasOwn(built.preview, "uploads"), id).toBe(false)
    }
    const forward = helperAdapter("gmail.forward")!.build({ messageId: "m1", to: "b@example.com" }, requestFor("gmail.forward", { input: {} }))
    expect(Object.hasOwn(forward.preview, "bodySummary")).toBe(false)
    expectJsonClean(forward.preview)

    const withFiles = helperAdapter("gmail.send")!.build(
      { to: "a@example.com", subject: "s", body: "b", attachments: ["/data/a/notes.txt"] },
      requestFor("gmail.send", { input: {} }),
    )
    expect(withFiles.preview.uploads).toEqual(["/data/a/notes.txt"])
    expectJsonClean(withFiles.preview)

    const forwardBody = helperAdapter("gmail.forward")!.build(
      { messageId: "m1", to: "b@example.com", body: "note", attachments: ["/data/a/notes.txt"] },
      requestFor("gmail.forward", { input: {} }),
    )
    expect(forwardBody.preview.bodySummary).toMatch(/^\d+ bytes$/)
    expect(forwardBody.preview.uploads).toEqual(["/data/a/notes.txt"])
    expectJsonClean(forwardBody.preview)

    const replyWithFiles = helperAdapter("gmail.reply")!.build(
      { messageId: "m1", body: "b", attachments: ["/data/a/notes.txt"] },
      requestFor("gmail.reply", { input: {} }),
    )
    expect(replyWithFiles.preview.uploads).toEqual(["/data/a/notes.txt"])
    expectJsonClean(replyWithFiles.preview)
  })

  it("a helper plan output is JSON clean", async () => {
    const gws = await runtime(["gmail"])
    const plan = await gws.plan(
      { operation: "gmail.send", input: { to: "a@example.com", subject: "s", body: "b" } },
      ctx,
    )
    expectJsonClean(plan)
    expect(Object.hasOwn(plan.preview, "uploads")).toBe(false)
  })

  it("turns an empty dry-run into null", async () => {
    const dir = mkdtempSync(join(process.cwd(), ".json-output-dry-"))
    scratch.push(dir)
    const binary = join(dir, "gws")
    writeFileSync(binary, '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "gws 0.22.5"; exit 0; fi\nexit 0\n')
    chmodSync(binary, 0o755)
    const gws = await testRuntime({
      binary: { path: binary },
      accounts: { personal: account({ services: ["drive"] }) },
    })
    runtimes.push(gws)
    const plan = await gws.plan({ operation: "drive.files.delete", params: { fileId: "f1" } }, ctx)
    expect(plan.dryRun).toBeNull()
    expect(Object.hasOwn(plan, "dryRun")).toBe(true)
    expectJsonClean(plan)
  })
})

describe("commit receipts", () => {
  it("omits file when the commit is not an export", async () => {
    const gws = await runtime(["drive"])
    process.env["FAKE_GWS_RESPONSES"] = JSON.stringify({ "drive.files.delete": { id: "f1" } })
    const plan = await gws.plan({ operation: "drive.files.delete", params: { fileId: "f1" } }, ctx)
    const receipt = await gws.commit("delete", { planId: plan.planId }, ctx)
    expect(Object.hasOwn(receipt, "file")).toBe(false)
    expect(receipt.result).toEqual({ id: "f1" })
    expectJsonClean(receipt)
  })

  it("keeps an explicit JSON null result as null", async () => {
    const gws = await runtime(["drive"])
    const answer = join(scratchDir("gws-json-null-"), "null.json")
    writeFileSync(answer, NULL_RESULT_MARKER)
    process.env["FAKE_GWS_RESPONSES"] = JSON.stringify({ "drive.files.delete": { $file: answer } })
    const plan = await gws.plan({ operation: "drive.files.delete", params: { fileId: "f1" } }, ctx)
    const receipt = await gws.commit("delete", { planId: plan.planId }, ctx)
    expect(receipt.result).toBeNull()
    expect(Object.hasOwn(receipt, "file")).toBe(false)
    expectJsonClean(receipt)
  })
})

describe("buildCommand previews", () => {
  const config = testConfig({
    policy: { rules: [] },
    execution: {
      timeoutMs: 1000,
      maxPages: 10,
      maxItems: 100,
      maxStdoutBytes: 1024,
      maxStderrBytes: 1024,
      maxInlineBytes: 1024,
      maxUploadBytes: 1024,
      maxDownloadBytes: 1024,
      allowedReadRoots: [],
      allowedWriteRoots: [],
    },
    audit: { enabled: false },
    admin: { allowedServices: [] },
  })
  const entry = (overrides: Partial<MethodEntry> = {}): MethodEntry => ({
    id: "drive.files.get",
    service: "drive",
    path: ["files"],
    method: "get",
    httpMethod: "GET",
    pathTemplate: "drive/v3/files/{fileId}",
    scopes: [],
    category: "read",
    ...overrides,
  })

  it("omits optional fields when there is no body, upload or download", () => {
    const built = buildCommand(entry(), requestFor("drive.files.get", { params: { fileId: "f1" } }), config, {
      dryRun: false,
      category: "read",
    })
    expectJsonClean(built.preview)
    for (const key of ["bodySummary", "uploads", "destination", "overwrite"]) {
      expect(Object.hasOwn(built.preview, key), key).toBe(false)
    }
  })

  it("includes bodySummary, uploads, destination and overwrite when present", () => {
    const withBody = buildCommand(entry({ httpMethod: "POST", method: "create", pathTemplate: "drive/v3/files" }), requestFor("drive.files.create", { body: { name: "notes" } }), config, { dryRun: true, category: "write" })
    expect(withBody.preview.bodySummary).toMatch(/^object\(name\) \d+ bytes$/)
    expectJsonClean(withBody.preview)

    const withUpload = buildCommand(
      entry({ httpMethod: "POST", method: "create", pathTemplate: "drive/v3/files" }),
      requestFor("drive.files.create", { body: { name: "notes" }, upload: { path: "/data/notes.txt", mime: "text/plain" } }),
      config,
      { dryRun: true, category: "write" },
    )
    expect(withUpload.preview.uploads).toEqual(["/data/notes.txt"])
    expectJsonClean(withUpload.preview)

    const withDownload = buildCommand(entry(), requestFor("drive.files.get", { params: { fileId: "f1" }, download: { path: "/data/out.bin" } }), config, {
      dryRun: true,
      category: "export",
    })
    expect(withDownload.preview.destination).toBe("/data/out.bin")
    expect(Object.hasOwn(withDownload.preview, "overwrite")).toBe(false)
    expectJsonClean(withDownload.preview)

    const withOverwrite = buildCommand(
      entry(),
      requestFor("drive.files.get", { params: { fileId: "f1" }, download: { path: "/data/out.bin", overwrite: true } }),
      config,
      { dryRun: true, category: "export" },
    )
    expect(withOverwrite.preview.destination).toBe("/data/out.bin")
    expect(withOverwrite.preview.overwrite).toBe(true)
    expectJsonClean(withOverwrite.preview)
  })
})
