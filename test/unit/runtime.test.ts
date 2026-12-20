import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest"
import { installFakeGwscli } from "../support/fake.js"
import { loadConfig } from "../../src/provider/domain/config.js"
import { GwsError } from "../../src/provider/errors.js"
import { Runtime } from "../../src/provider/index.js"

const fake = installFakeGwscli()
const workRoot = mkdtempSync(join(homedir(), ".gws-test-root-"))
const writeRoot = mkdtempSync(join(homedir(), ".gws-test-write-"))
const logPath = join(fake.directory, "calls.jsonl")
const credential = "credentialvalue"
const requestContext = { sessionId: "session-test", agentId: "agent-test" }

beforeEach(() => {
  writeFileSync(logPath, "")
})

afterEach(() => {
  writeFileSync(logPath, "")
})

function makeRuntime(approval?: (request: { prompt: string; choices: readonly { value: string }[] }) => Promise<string>, extra: Record<string, unknown> = {}) {
  const config = loadConfig(
    {
      accounts: {
        work: {
          mode: "access_token",
          enabledServices: ["gmail", "drive", "people"],
          domains: ["example.test"],
          tokenEnv: "GWS_TEST_VALUE",
        },
      },
      binary: { path: fake.binary },
      audit: { enabled: false },
      execution: {
        allowedReadRoots: [workRoot],
        allowedWriteRoots: [writeRoot],
        ...extra,
      },
    },
    {},
  )
  return Runtime.create(config, {
    pluginVersion: "0.1.0",
    projectDirectory: "/home/example/project",
    env: { GWS_TEST_VALUE: credential, FAKE_GWSCLI_LOG: logPath },
    ...(approval === undefined ? {} : { approval: (request) => approval(request) }),
  })
}

describe("runtime with the synthetic fake gwscli", () => {
  it("runs a read with the token only in the child environment", async () => {
    const runtime = await makeRuntime()
    try {
      const answer = await runtime.read("work", { operation: "gmail.search_threads", input: { query: "synthetic", pageSize: 5 } }, requestContext)
      expect(answer.data).toMatchObject({ threads: [{ id: "thread-example" }] })
      const calls = readFileSync(logPath, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>)
      expect(calls).toHaveLength(1)
      expect(calls[0]).toMatchObject({ tokenPresent: true, tokenInArgv: false, telemetry: "0" })
      expect(calls[0]?.["home"]).not.toBe(process.env["HOME"])
    } finally {
      await runtime.close()
    }
  })

  it("validates flags and category before running anything", async () => {
    const runtime = await makeRuntime()
    try {
      await expect(runtime.read("work", { operation: "gmail.search_threads", input: { notAFlag: true } }, requestContext)).rejects.toMatchObject({ code: "GWS_VALIDATION_ERROR" })
      await expect(runtime.read("work", { operation: "drive.get_file_metadata", input: {} }, requestContext)).rejects.toMatchObject({ code: "GWS_VALIDATION_ERROR" })
      await expect(
        runtime.read("work", { operation: "drive.download_file_content", input: { fileId: "file-example", destinationPath: join(writeRoot, "export.txt") } }, requestContext),
      ).rejects.toMatchObject({ code: "CATEGORY_MISMATCH" })
    } finally {
      await runtime.close()
    }
  })

  it("previews a send and commits after the person approves Google's prompt", async () => {
    const seen: { prompt: string; values: string[] }[] = []
    const runtime = await makeRuntime(async (request) => {
      seen.push({ prompt: request.prompt, values: request.choices.map((choice) => choice.value) })
      return "ALLOW_ONCE"
    })
    try {
      const plan = await runtime.plan(
        "work",
        "send",
        { operation: "gmail.send_message", input: { to: ["person@example.test"], subject: "Synthetic", body: "Synthetic body" } },
        requestContext,
      )
      expect(plan.method).toBe("commit_send")
      expect(plan.reaches).toEqual([{ id: "person@example.test" }])
      expect(JSON.stringify(plan.output)).not.toContain("Synthetic body")
      expect(readFileSync(logPath, "utf8").trim()).toBe("")
      const result = await runtime.commit("work", "send", plan, requestContext)
      expect(result).toMatchObject({ ok: true, category: "send", operation: "gmail.send_message", result: { id: "msg-example" } })
      expect(seen).toHaveLength(1)
      expect(seen[0]?.prompt).toContain("send_message")
      expect(seen[0]?.values).toContain("ALLOW_ONCE")
    } finally {
      await runtime.close()
    }
  })

  it("refuses a send when the person declines or the approval handler fails", async () => {
    const runtime = await makeRuntime(async () => "DENY_ONCE")
    try {
      const plan = await runtime.plan(
        "work",
        "send",
        { operation: "gmail.send_message", input: { to: ["person@example.test"], subject: "Synthetic", body: "Synthetic body" } },
        requestContext,
      )
      await expect(runtime.commit("work", "send", plan, requestContext)).rejects.toMatchObject({ code: "APPROVAL_DENIED" })
    } finally {
      await runtime.close()
    }
  })

  it("exports to an allowed write root and refuses an existing destination without overwrite", async () => {
    const runtime = await makeRuntime()
    try {
      const destination = join(writeRoot, "export.txt")
      const plan = await runtime.plan(
        "work",
        "export",
        { operation: "drive.download_file_content", input: { fileId: "file-example", destinationPath: destination } },
        requestContext,
      )
      const result = await runtime.commit("work", "export", plan, requestContext)
      expect(result.file?.path).toBe(destination)
      expect(result.file?.bytes).toBeGreaterThan(0)
      expect(readFileSync(destination, "utf8")).toContain("synthetic export")
      await expect(
        runtime.plan("work", "export", { operation: "drive.download_file_content", input: { fileId: "file-example", destinationPath: destination } }, requestContext),
      ).rejects.toMatchObject({ code: "DOWNLOAD_EXISTS" })
    } finally {
      await runtime.close()
    }
  })

  it("returns live help and flags from schema without a token", async () => {
    const runtime = await makeRuntime()
    try {
      const answer = await runtime.schema("work", "gmail.search_threads", { signal: undefined })
      expect(answer.help).toContain("Synthetic help for gwscli gmail search_threads")
      expect(answer.flags["query"]?.type).toBe("string")
      expect(answer.outputSchema).toEqual({ type: "object", properties: { ok: { type: "boolean" } } })
      const calls = readFileSync(logPath, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>)
      expect(calls.every((call) => call["tokenPresent"] === false)).toBe(true)
    } finally {
      await runtime.close()
    }
  })

  it("maps a fake user denial to code APPROVAL_DENIED with no token in the message", async () => {
    const runtime = await makeRuntime(async () => "DENY_ONCE")
    try {
      const plan = await runtime.plan(
        "work",
        "send",
        { operation: "gmail.send_message", input: { to: ["person@example.test"], subject: "Synthetic", body: "Synthetic body" } },
        requestContext,
      )
      const error = await runtime.commit("work", "send", plan, requestContext).catch((caught: unknown) => caught)
      expect(error).toBeInstanceOf(GwsError)
      expect((error as GwsError).message).not.toContain(credential)
    } finally {
      await runtime.close()
    }
  })
})

afterAll(() => {
  fake.cleanup()
  rmSync(workRoot, { recursive: true, force: true })
  rmSync(writeRoot, { recursive: true, force: true })
})
