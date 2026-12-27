import { randomUUID } from "node:crypto"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeEach, describe, expect, it } from "vitest"
import { signGrant } from "@we-the-rebel-alliance/plugin-contract/grant"
import { manifestHash, type Manifest } from "@we-the-rebel-alliance/plugin-contract/manifest"
import { register } from "@we-the-rebel-alliance/plugin-contract/register"
import { sessionApproval } from "../../src/approval.js"
import { createHandlers } from "../../src/handlers/index.js"
import { manifest, packageVersion } from "../../src/manifest.js"
import { loadConfig } from "../../src/provider/domain/config.js"
import { Runtime } from "../../src/provider/index.js"
import type { ApprovalHandler } from "../../src/provider/process/run.js"
import { installFakeGwscli } from "../support/fake.js"
import { fixtureKey, grantLedger, registerHost } from "../support/register-host.js"

/**
 * The three historical confirmation gaps: archive_mail, commit_export and reply_mail. Each path gets a valid
 * synthetic plan, a committed refusal with the plan still present and untouched, an approved execution, duplicate
 * protection, and no provider effect on a refusal. The provider is the fake gwscli and every id, address and key is
 * synthetic.
 */

const fake = installFakeGwscli()
const writeRoot = mkdtempSync(join(tmpdir(), "gws-confirm-write-"))
const logPath = join(fake.directory, "confirmation-calls.jsonl")
const PACKAGE = "@we-the-rebel-alliance/gws-plugin"
const NOW = 1_800_000_000
const KID = "host_2026_12"
const keys = fixtureKey("gws confirmation key")
const ALLOW = [{ action: "*", resource: "*", effect: "allow" as const }]
const installed = { package: PACKAGE, version: packageVersion, directory: process.cwd(), manifest: manifest as Manifest, hash: manifestHash(manifest) }

function calls(): { argv: string[] }[] {
  if (!existsSync(logPath)) return []
  return readFileSync(logPath, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { argv: string[] })
}

function providerCalls(operation: string): number {
  return calls().filter((call) => `${call.argv[0]}.${call.argv[1]}` === operation).length
}

async function world(options: { approval?: ApprovalHandler; writeRoots?: string[]; env?: Record<string, string>; permissionAssert?: (input: unknown) => Promise<void> | void } = {}) {
  const config = loadConfig(
    {
      accounts: {
        work: { mode: "access_token", enabledServices: ["gmail", "calendar", "chat", "drive", "docs", "sheets", "tasks"], tokenEnv: "GWS_CONFIRM_VALUE" },
        personal: { mode: "access_token", enabledServices: ["gmail"], tokenEnv: "GWS_CONFIRM_VALUE" },
      },
      binary: { path: fake.binary },
      audit: { enabled: false },
      execution: { allowedWriteRoots: options.writeRoots ?? [writeRoot] },
    },
    {},
  )
  const runtime = await Runtime.create(config, {
    pluginVersion: packageVersion,
    projectDirectory: "/home/example/project",
    env: { GWS_CONFIRM_VALUE: "synthetic-token", FAKE_GWSCLI_LOG: logPath, ...(options.env ?? {}) },
    approval: options.approval ?? (async () => "ALLOW_ONCE"),
  })
  const handlers = createHandlers({
    runtime,
    manifest,
    version: packageVersion,
    state: { hostVersion: "2.6.7", accountProblems: [] },
    revokeAccount: async () => undefined,
  })
  const host = registerHost({ permissions: ALLOW, ...(options.permissionAssert === undefined ? {} : { permissionAssert: options.permissionAssert }) })
  const ledger = grantLedger()
  const registration = await register(host.context, manifest, handlers, {
    grant: { keys: { keys: { [KID]: keys.publicPem } }, audience: PACKAGE, store: ledger.store, now: () => NOW },
    execution: { path: join(writeRoot, `journal-${randomUUID()}.sqlite`) },
    telemetry: { path: join(writeRoot, "events.jsonl"), version: packageVersion },
  })

  const sign = (act: string, capability: string, planId: string, jti: string, extra: Record<string, unknown> = {}) =>
    signGrant({
      key: keys.privatePem,
      kid: KID,
      audience: PACKAGE,
      consumer: "consumer:test",
      capability,
      account: "work",
      act,
      manifest: installed.hash,
      cfm: true,
      input: { planId },
      iat: NOW - 5,
      exp: NOW + 55,
      jti,
      ...extra,
    })

  const preview = async (method: string, input: Record<string, unknown>) => {
    const answer = (await host.call(method, { input: { ...input, account: "work" }, consumer: "consumer:test" })) as { planId?: unknown; method?: unknown; output?: unknown }
    expect(typeof answer.planId, `${method} answers a planId`).toBe("string")
    expect(answer.method, `${method} names its commit`).toMatch(/^(archive_mail|commit_export|reply_mail|drive_share)$/)
    return answer as { planId: string; method: string; output: Record<string, unknown> }
  }

  return {
    host,
    runtime,
    ledger,
    sign,
    preview,
    async close() {
      await registration.dispose()
      await runtime.close()
    },
  }
}

beforeEach(() => {
  writeFileSync(logPath, "")
  for (const name of ["archive-export.txt", "refused-export.txt", "existing.txt"]) rmSync(join(writeRoot, name), { force: true })
})

afterAll(() => {
  fake.cleanup()
  rmSync(writeRoot, { recursive: true, force: true })
})

describe("historical confirmation paths with a valid synthetic plan", () => {
  it("archive_mail: preview, declined permission ask, approved unhosted commit and duplicate protection", async () => {
    let decline = true
    const plugin = await world({
      permissionAssert: async (input) => {
        if (decline && (input as { action?: string }).action === "gws.archive_mail") throw new Error("the person declined this change")
      },
    })
    try {
      const plan = await plugin.preview("plan_archive_mail", { threadId: "thread-example" })
      expect(plan.output).toMatchObject({ threadId: "thread-example", subject: "Quarterly plan", from: "Ana Silva" })
      expect(providerCalls("gmail.get_thread")).toBe(1)
      // A preview writes nothing and never invokes the provider mutation.
      expect(providerCalls("gmail.unlabel_thread")).toBe(0)

      // An unhosted commit asks through ctx.permission.assert; a declined ask leaves no effect and keeps the plan unspent.
      const refused = await plugin.host.call("archive_mail", { input: { planId: plan.planId }, consumer: "consumer:test" }).catch((error: unknown) => error)
      expect(refused).toMatchObject({ code: "PERMISSION_DENIED" })
      expect(providerCalls("gmail.unlabel_thread")).toBe(0)
      // The same plan can still be committed after the person approves the forced question.
      decline = false
      const committed = (await plugin.host.call("archive_mail", {
        input: { planId: plan.planId },
        consumer: "consumer:test",
      })) as { output: Record<string, unknown>; trust: string }
      expect(committed.trust).toBe("untrusted")
      expect(committed.output).toMatchObject({ threadId: "thread-example", subject: "Quarterly plan" })
      const ask = plugin.host.requested.find((entry) => entry.action === "gws.archive_mail")
      expect(ask?.metadata).toMatchObject({ required: true, input: expect.any(Object) })
      expect(ask?.save).toBeUndefined()
      expect(providerCalls("gmail.unlabel_thread")).toBe(1)
      expect(plugin.host.emitted).toEqual([{ event: "changed", data: { capability: "gws.gmail", account: "work", reason: "write" } }])

      // A replay returns the stored result without running the mutation again.
      const replayed = (await plugin.host.call("archive_mail", {
        input: { planId: plan.planId },
        consumer: "consumer:test",
      })) as { output: Record<string, unknown> }
      expect(replayed).toEqual(committed)
      expect(providerCalls("gmail.unlabel_thread")).toBe(1)

      // A reused grant is refused as a replay; a fresh single-use grant for the completed plan still replays.
      const token = plugin.sign("gws.mail.archive", "gws.archive_mail", plan.planId, "archive_1")
      const grantedReplay = (await plugin.host.call("archive_mail", {
        input: { planId: plan.planId },
        grant: token,
        consumer: "consumer:test",
      })) as { output: Record<string, unknown> }
      expect(grantedReplay).toEqual(committed)
      const used = await plugin.host
        .call("archive_mail", { input: { planId: plan.planId }, grant: token, consumer: "consumer:test" })
        .catch((error: unknown) => error)
      expect(used).toMatchObject({ code: "GRANT_INVALID" })
    } finally {
      await plugin.close()
    }
  })

  it("commit_export: preview writes no file, decline writes no file, approved commit writes once and repeats the first answer", async () => {
    const destination = join(writeRoot, "archive-export.txt")
    const refusedDestination = join(writeRoot, "refused-export.txt")
    let decline = true
    const plugin = await world({
      permissionAssert: async (input) => {
        if (decline && (input as { action?: string }).action === "gws.commit_export") throw new Error("the person declined this change")
      },
    })
    try {
      const plan = await plugin.preview("plan_export", {
        operation: "drive.download_file_content",
        input: { fileId: "file-example", destinationPath: destination },
      })
      expect(existsSync(destination)).toBe(false)
      expect(providerCalls("drive.download_file_content")).toBe(0)

      // Declined with a valid preview: no file is written and no provider call runs.
      const declinedCommit = await plugin.host
        .call("commit_export", { input: { planId: plan.planId }, consumer: "consumer:test" })
        .catch((error: unknown) => error)
      expect(declinedCommit).toMatchObject({ code: "PERMISSION_DENIED" })
      expect(existsSync(destination)).toBe(false)
      expect(providerCalls("drive.download_file_content")).toBe(0)

      // An unhosted commit runs through the forced permission question and the local journal.
      decline = false
      const committed = (await plugin.host.call("commit_export", {
        input: { planId: plan.planId },
        consumer: "consumer:test",
      })) as { output: Record<string, unknown> }
      const ask = plugin.host.requested.find((entry) => entry.action === "gws.commit_export")
      expect(ask?.metadata).toMatchObject({ required: true, input: expect.any(Object) })
      expect(ask?.save).toBeUndefined()
      const file = committed.output["file"] as { path: string; bytes: number; sha256: string }
      expect(file.path).toBe(destination)
      expect(file.bytes).toBeGreaterThan(0)
      expect(file.sha256).toMatch(/^[0-9a-f]{64}$/)
      expect(existsSync(destination)).toBe(true)
      expect(readFileSync(destination, "utf8")).toContain("synthetic export")
      expect(providerCalls("drive.download_file_content")).toBe(1)

      // Repeating the committed plan returns the first answer without calling the provider again.
      const repeated = (await plugin.host.call("commit_export", {
        input: { planId: plan.planId },
        consumer: "consumer:test",
      })) as { output: Record<string, unknown> }
      expect(repeated).toEqual(committed)
      expect(providerCalls("drive.download_file_content")).toBe(1)

      // A second export plan with no write roots is refused at preview and creates no file.
      const denied = await world({ writeRoots: [] })
      try {
        const refusal = await denied.host
          .call("plan_export", {
            input: { account: "work", operation: "drive.download_file_content", input: { fileId: "file-example", destinationPath: refusedDestination } },
          })
          .catch((error: unknown) => error)
        expect(refusal).toMatchObject({ code: "PERMISSION_DENIED" })
        expect(existsSync(refusedDestination)).toBe(false)
      } finally {
        await denied.close()
      }
    } finally {
      await plugin.close()
    }
  })

  it("drive_share: declined with a valid preview leaves sharing unchanged", async () => {
    const plugin = await world({
      permissionAssert: async (input) => {
        if ((input as { action?: string }).action === "gws.drive_share") throw new Error("the person declined this change")
      },
    })
    try {
      const plan = await plugin.preview("plan_drive_share", {
        fileId: "example-file-id",
        role: "reader",
        emailAddress: "example-user@example.test",
      })
      expect(providerCalls("drive.share_file")).toBe(0)
      const refused = await plugin.host
        .call("drive_share", { input: { planId: plan.planId }, consumer: "consumer:test" })
        .catch((error: unknown) => error)
      expect(refused).toMatchObject({ code: "PERMISSION_DENIED" })
      expect(providerCalls("drive.share_file")).toBe(0)
      expect(plugin.host.emitted).toEqual([])
    } finally {
      await plugin.close()
    }
  })

  it("reply_mail: preview, declined question sends nothing, approved commit sends once and repeats without sending again", async () => {
    const approveOnce = { calls: 0 }
    let decline = true
    const plugin = await world({
      approval: async () => {
        approveOnce.calls++
        return "ALLOW_ONCE"
      },
      permissionAssert: async (input) => {
        if (decline && (input as { action?: string }).action === "gws.reply_mail") throw new Error("the person declined this change")
      },
    })
    try {
      const plan = await plugin.preview("plan_reply_mail", { threadId: "thread-example", body: "Thank you." })
      expect(plan.output).toMatchObject({ threadId: "thread-example", subject: "Re: Quarterly plan", body: "Thank you." })
      expect(providerCalls("gmail.reply")).toBe(0)

      // Declined with a valid preview: nothing is sent.
      const refused = await plugin.host
        .call("reply_mail", { input: { planId: plan.planId }, consumer: "consumer:test" })
        .catch((error: unknown) => error)
      expect(refused).toMatchObject({ code: "PERMISSION_DENIED" })
      expect(providerCalls("gmail.reply")).toBe(0)
      expect(approveOnce.calls).toBe(0)

      // Approved commit runs once.
      decline = false
      const committed = (await plugin.host.call("reply_mail", {
        input: { planId: plan.planId },
        consumer: "consumer:test",
      })) as { output: Record<string, unknown>; trust: string }
      expect(committed.trust).toBe("untrusted")
      expect(committed.output).toMatchObject({ threadId: "thread-example", subject: "Re: Quarterly plan", body: "Thank you." })
      expect(providerCalls("gmail.reply")).toBe(1)
      expect(approveOnce.calls).toBe(1)

      // Repeated commit returns the first answer and sends nothing again.
      const repeated = (await plugin.host.call("reply_mail", {
        input: { planId: plan.planId },
        consumer: "consumer:test",
      })) as { output: Record<string, unknown>; trust: string }
      expect(repeated).toEqual(committed)
      expect(providerCalls("gmail.reply")).toBe(1)
      expect(approveOnce.calls).toBe(1)
    } finally {
      await plugin.close()
    }

    // A real session approval form's denial flows to gwscli stdin and refuses with the fixed next step.
    writeFileSync(logPath, "")
    const form = { status: "answered", answer: { approval_choice: "DENY_ONCE" } }
    const sessionCtx = {
      session: {
        form: {
          create: async () => ({ id: "form-confirm" }),
          get: async () => ({ state: form }),
          cancel: async () => undefined,
        },
      },
    } as never
    const declined = await world({ approval: sessionApproval(sessionCtx) })
    try {
      const plan = await declined.preview("plan_reply_mail", { threadId: "thread-example", body: "Do not send." })
      const token = declined.sign("gws.mail.reply", "gws.reply_mail", plan.planId, "reply_denied_1")
      const refusal = await declined.host
        .call("reply_mail", { input: { planId: plan.planId }, grant: token, consumer: "consumer:test" })
        .catch((error: unknown) => error)
      expect(refusal).toMatchObject({ code: "PERMISSION_DENIED" })
      expect((refusal as { message?: string }).message).toContain("approval was declined")
      expect((refusal as { data?: { next?: string } }).data?.next).toMatch(/do not ask again/i)
      // The process was invoked, the prompt was declined, and no successful reply was returned.
      expect(providerCalls("gmail.reply")).toBe(1)
    } finally {
      await declined.close()
    }
  })

  it("keeps an ambiguous provider failure uncertain and does not replay it automatically", async () => {
    const plugin = await world({ env: { FAKE_GWSCLI_FAIL_OPERATION: "gmail.unlabel_thread" } })
    try {
      const plan = await plugin.preview("plan_archive_mail", { threadId: "thread-example" })
      const token = plugin.sign("gws.mail.archive", "gws.archive_mail", plan.planId, "uncertain_1")
      const failed = await plugin.host
        .call("archive_mail", { input: { planId: plan.planId }, grant: token, consumer: "consumer:test" })
        .catch((error: unknown) => error)
      expect(failed).toMatchObject({ code: "UNAVAILABLE" })
      expect(providerCalls("gmail.unlabel_thread")).toBe(1)
      // The dispatched plan is spent; a fresh grant for the same plan cannot dispatch the provider call again.
      const replayToken = plugin.sign("gws.mail.archive", "gws.archive_mail", plan.planId, "uncertain_2")
      const second = await plugin.host
        .call("archive_mail", { input: { planId: plan.planId }, grant: replayToken, consumer: "consumer:test" })
        .catch((error: unknown) => error)
      expect(second).toMatchObject({ code: "PLAN_USED" })
      expect(providerCalls("gmail.unlabel_thread")).toBe(1)
    } finally {
      await plugin.close()
    }
  })

  it("refuses a commit built for another account or with a tampered input digest", async () => {
    const plugin = await world()
    try {
      const plan = await plugin.preview("plan_archive_mail", { threadId: "thread-example" })
      const wrongAccount = plugin.sign("gws.mail.archive", "gws.archive_mail", plan.planId, "wrong_account", { account: "personal" })
      const refused = await plugin.host
        .call("archive_mail", { input: { planId: plan.planId }, grant: wrongAccount, consumer: "consumer:test" })
        .catch((error: unknown) => error)
      expect(refused).toMatchObject({ code: "ACCOUNT_MISMATCH" })
      const wrongDigest = signGrant({
        key: keys.privatePem,
        kid: KID,
        audience: PACKAGE,
        consumer: "consumer:test",
        capability: "gws.archive_mail",
        account: "work",
        act: "gws.mail.archive",
        manifest: installed.hash,
        cfm: true,
        input: { planId: "another-plan" },
        iat: NOW - 5,
        exp: NOW + 55,
        jti: "wrong_digest_confirm",
      })
      const tampered = await plugin.host
        .call("archive_mail", { input: { planId: plan.planId }, grant: wrongDigest, consumer: "consumer:test" })
        .catch((error: unknown) => error)
      expect(tampered).toMatchObject({ code: "GRANT_INVALID" })
      expect(providerCalls("gmail.unlabel_thread")).toBe(0)
    } finally {
      await plugin.close()
    }
  })
})
