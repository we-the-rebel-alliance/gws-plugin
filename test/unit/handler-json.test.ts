import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { MethodCall } from "@we-the-rebel-alliance/plugin-contract/register"
import { createHandlers } from "../../src/handlers/index.js"
import { manifest } from "../../src/manifest.js"
import type { RuntimeStatus } from "../../src/provider/domain/status.js"
import { account, testConfig } from "../support/config.js"
import { expectJsonClean } from "../support/json.js"

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 12])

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

const message = {
  id: "m1",
  threadId: "t1",
  labelIds: ["INBOX"],
  snippet: "Synthetic message",
  internalDate: String(Date.now() - 60_000),
  payload: {
    mimeType: "text/plain",
    headers: [
      { name: "From", value: "Sam <sam@example.test>" },
      { name: "To", value: "ana@example.test" },
      { name: "Subject", value: "Quarterly plan" },
    ],
    body: { data: "" },
  },
}

const thread = {
  id: "t1",
  messages: [
    {
      id: "m1",
      threadId: "t1",
      internalDate: String(Date.now() - 60_000),
      payload: {
        headers: [
          { name: "From", value: "Sam <sam@example.test>" },
          { name: "Subject", value: "Quarterly plan" },
        ],
      },
    },
  ],
}

const readData: Record<string, unknown> = {
  "gmail.users.getProfile": { emailAddress: "ana@example.test", historyId: "100" },
  "gmail.users.messages.list": { messages: [{ id: "m1", threadId: "t1" }], resultSizeEstimate: 1 },
  "gmail.users.messages.get": message,
  "gmail.users.history.list": { historyId: "100", history: [] },
  "gmail.users.threads.get": thread,
  "calendar.calendars.get": { timeZone: "UTC" },
  "calendar.events.list": { items: [] },
  "drive.files.get": { mimeType: "image/png", size: String(PNG.byteLength) },
}

const statusView: RuntimeStatus = {
  auditDegraded: false,
  version: "0.0.0",
  binary: { path: "/cache/gws", version: "gws 0.22.5" },
  services: ["gmail", "drive", "calendar", "chat"],
  accounts: [
    {
      alias: "personal",
      mode: "interactive",
      services: ["gmail", "drive", "calendar", "chat"],
      connected: true,
      email: "ana@example.test",
      grantedScopes: ["https://www.googleapis.com/auth/gmail.readonly"],
    },
  ],
}

const operationInfo: Readonly<Record<string, { readonly category: "write" | "send" | "share" | "delete" | "export" | "admin"; readonly service: string }>> = {
  "drive.files.update": { category: "write", service: "drive" },
  "chat.spaces.messages.create": { category: "send", service: "chat" },
  "drive.permissions.create": { category: "share", service: "drive" },
  "drive.files.delete": { category: "delete", service: "drive" },
  "drive.files.export": { category: "export", service: "drive" },
  "drive.files.generateCseToken": { category: "admin", service: "drive" },
  "gmail.reply": { category: "send", service: "gmail" },
  "gmail.users.threads.modify": { category: "write", service: "gmail" },
}

const commitOperations: Readonly<Record<string, string>> = {
  write: "gmail.users.threads.modify",
  send: "gmail.reply",
  share: "drive.permissions.create",
  delete: "drive.files.delete",
  export: "drive.files.export",
  admin: "drive.files.generateCseToken",
}

function runtimeStub() {
  return {
    config: testConfig({
      accounts: { personal: account({ services: ["gmail", "drive", "calendar", "chat"], access: "write" }) },
      admin: { enabled: true },
      access: "all",
    }),
    audit: { emit: () => undefined },
    imageSources: { accounts: () => [], record: () => undefined },
    status: async () => statusView,
    gmailOnMcp: () => false,
    visibleServices: () => new Set(["gmail", "drive", "calendar", "chat"]),
    inspectSchema: (alias: string | undefined, operation: string) => ({ account: alias ?? "personal", operation, service: "gmail" }),
    describe: async (target: { account: string; operation: string }) => ({
      ok: true,
      account: target.account,
      schema: {
        id: target.operation,
        httpMethod: "GET",
        path: "gmail/v1/users/{userId}/profile",
        scopes: [],
        parameterOrder: [],
        parameters: {},
      },
    }),
    inspect: (request: { operation: string }) => {
      const info = operationInfo[request.operation] ?? { category: "write" as const, service: "gmail" }
      return { account: "personal", operation: request.operation, service: info.service, category: info.category }
    },
    read: async (request: { operation: string }) => ({
      ok: true,
      operation: request.operation,
      category: "read",
      data: readData[request.operation] ?? {},
      truncated: false,
      diagnostics: { exitCode: 0, durationMs: 0, bytes: 0 },
      trust: "untrusted",
    }),
    readDriveFile: async () => PNG,
    imageToken: async () => "fake-token",
    plan: async (request: {
      operation: string
      download?: { path: string; overwrite?: boolean }
    }) => {
      const info = operationInfo[request.operation] ?? { category: request.operation === "gmail.reply" ? ("send" as const) : ("write" as const), service: "gmail" }
      const category = info.category
      return {
        ok: true,
        planId: "gws-plan-1",
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
        category,
        preview: {
          method: "POST",
          params: {},
          ...(category === "send" || category === "share" ? { recipients: ["sam@example.test"] } : {}),
          ...(request.download?.path === undefined ? {} : { destination: request.download.path }),
          ...(request.download?.overwrite === true ? { overwrite: true } : {}),
          account: "personal",
          category,
        },
        dryRun: { dryRun: true },
      }
    },
    commit: async (category: string, request: { planId: string }) => ({
      ok: true,
      planId: request.planId,
      category,
      operation: commitOperations[category] ?? "gmail.users.threads.modify",
      result: { ok: true },
      trust: "untrusted",
    }),
  }
}

describe("all register method answers are JSON clean", () => {
  const dataRoots: string[] = []
  afterEach(() => {
    vi.unstubAllEnvs()
    for (const dir of dataRoots.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  it("covers the 28 register methods", async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), "gws-json-handlers-"))
    dataRoots.push(dataRoot)
    vi.stubEnv("XDG_DATA_HOME", dataRoot)
    const runtime = runtimeStub()
    const table = createHandlers({
      runtime: runtime as never,
      manifest,
      version: "0.0.0",
      state: { hostVersion: "2.6.4", accountProblems: [] },
    })
    const run = (name: string, input: Record<string, unknown>, methodCall = call()) =>
      (table as unknown as Record<string, { run(input: unknown, call: MethodCall): Promise<unknown> }>)[name]!.run(input, methodCall)
    const answers: Record<string, unknown> = {}

    answers.status = await run("status", {})
    answers.accounts_list = await run("accounts_list", {})
    answers.catalog = await run("catalog", { query: "gmail", limit: 5 })
    answers.schema = await run("schema", { operation: "gmail.users.getProfile" })
    answers.read = await run("read", { operation: "drive.files.get", params: { fileId: "f1" } })
    answers.probe = await run("probe", { source: "gmail" })
    answers.events_list = await run("events_list", { source: "gmail", limit: 5 })
    answers.calendar_today = await run("calendar_today", { source: "calendar-today" })
    answers.gmail_attention = await run("gmail_attention", { source: "gmail-attention" })
    answers.images_read = await run("images_read", { url: "https://drive.google.com/file/d/1AbCdEfGhIjKlMnOp/view" })

    const planInputs: Record<string, Record<string, unknown>> = {
      plan_write: { operation: "drive.files.update", params: { fileId: "f1" }, body: { name: "notes" } },
      plan_send: { operation: "chat.spaces.messages.create", params: { parent: "spaces/AAAA" }, body: { text: "Hello" } },
      plan_share: {
        operation: "drive.permissions.create",
        params: { fileId: "f1" },
        body: { role: "reader", type: "user", emailAddress: "sam@example.test" },
      },
      plan_delete: { operation: "drive.files.delete", params: { fileId: "f1" } },
      plan_export: { operation: "drive.files.export", params: { fileId: "f1", mimeType: "text/plain" }, download: { path: "/data/out.txt", overwrite: true } },
      plan_admin: { operation: "drive.files.generateCseToken", reason: "Investigate a reported audit gap." },
    }
    const previews: Record<string, unknown> = {}
    for (const [name, input] of Object.entries(planInputs)) {
      const answer = await run(name, input)
      answers[name] = answer
      previews[name] = answer
      expectJsonClean(answer)
    }
    for (const category of ["write", "send", "share", "delete", "export", "admin"]) {
      const preview = previews[`plan_${category}`]!
      const answer = await run(category, {}, call({ plan: preview }))
      answers[category] = answer
      expectJsonClean(answer)
    }

    const replyPreview = await run("plan_reply_mail", { threadId: "t1", body: "Thanks." })
    answers.plan_reply_mail = replyPreview
    expectJsonClean(replyPreview)
    answers.reply_mail = await run("reply_mail", {}, call({ plan: replyPreview }))
    const archivePreview = await run("plan_archive_mail", { threadId: "t1" })
    answers.plan_archive_mail = archivePreview
    expectJsonClean(archivePreview)
    answers.archive_mail = await run("archive_mail", {}, call({ plan: archivePreview }))
    const revokePreview = await run("plan_revoke", {})
    answers.plan_revoke = revokePreview
    expectJsonClean(revokePreview)
    answers.revoke = await run("revoke", {}, call({ plan: revokePreview }))

    for (const answer of Object.values(answers)) expectJsonClean(answer)
    expect(Object.keys(answers)).toHaveLength(28)
  })
})
