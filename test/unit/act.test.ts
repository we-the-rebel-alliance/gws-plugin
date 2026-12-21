import { mkdtempSync, rmSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { act, type ActHost } from "@we-the-rebel-alliance/plugin-contract/act"
import { manifestHash, type Manifest } from "@we-the-rebel-alliance/plugin-contract/manifest"
import { installFakeGwscli } from "../support/fake.js"
import { createHandlers } from "../../src/handlers/index.js"
import { manifest, packageVersion } from "../../src/manifest.js"
import { loadConfig } from "../../src/provider/domain/config.js"
import { Runtime } from "../../src/provider/index.js"

/**
 * The action door, end to end: every action's preview is run through the real handler table and `act()` from
 * `plugin-contract/act`, which checks the action's declared input and output schemas and the contract's preview bounds,
 * and the commit it then runs is checked against the same declared output. The provider is the synthetic fake gwscli,
 * and Google's own send approval is answered by a stub, so nothing reaches a real Workspace account.
 */

const fake = installFakeGwscli()
const writeRoot = mkdtempSync(join(homedir(), ".gws-act-write-"))

afterAll(() => {
  fake.cleanup()
  rmSync(writeRoot, { recursive: true, force: true })
})

const SERVICES = ["gmail", "calendar", "chat", "drive", "tasks", "docs", "sheets", "people"]

/** A runtime over the fake gwscli, with the send approval answered. */
async function makeRuntime() {
  const config = loadConfig(
    {
      accounts: { work: { mode: "access_token", enabledServices: SERVICES, tokenEnv: "GWS_ACTION_VALUE" } },
      binary: { path: fake.binary },
      audit: { enabled: false },
      execution: { allowedWriteRoots: [writeRoot] },
    },
    {},
  )
  return Runtime.create(config, {
    pluginVersion: packageVersion,
    projectDirectory: "/home/example/project",
    env: { GWS_ACTION_VALUE: "synthetic-token" },
    approval: async () => "ALLOW_ONCE",
  })
}

/** The call a handler's `run` takes: the account, a cancellation signal and a no-op progress. */
function callOf(account: string, plan?: unknown) {
  return {
    sessionID: "session-act",
    agentID: "agent-act",
    agent: "agent-act",
    messageID: "message-act",
    id: "id-act",
    signal: new AbortController().signal,
    progress: async () => undefined,
    account,
    traceparent: "00-00000000000000000000000000000000-0000000000000000-01",
    bus: { emit: async () => ({ ok: true }) },
    unguardedAgents: async () => ({ ok: true, agents: [] }),
    door: "tool" as const,
    ...(plan === undefined ? {} : { plan }),
  } as never
}

/**
 * An `act` host over the real handler table: a preview stores the plan the register would mint, and a commit runs the
 * commit handler with that exact plan. Google's own approval is the fake's one stdin prompt, which the runtime's stub
 * answers.
 */
function actHost(handlers: ReturnType<typeof createHandlers>) {
  let plan: unknown
  const used = new Set<string>()
  const host: ActHost = {
    async openSession() {
      return { sessionID: "ses_act_fixture", async close() {} }
    },
    async status() {
      return { accounts: [{ alias: "work", state: "ready" }] }
    },
    async call(request) {
      const handler = handlers[request.method]
      if (handler === undefined) throw new Error(`no handler ${request.method}`)
      const input = request.input
      if (request.grant === undefined) {
        const answer = (await handler.run(input, callOf("work"))) as Record<string, unknown>
        plan = { ...answer, planId: "plan_act_fixture", method: answer["method"] }
        return plan
      }
      return await handler.run(input, callOf("work", plan))
    },
  }
  return { host, used }
}

/** One action's preview input and the output fields its declared schema requires of a commit. */
interface Case {
  readonly id: string
  readonly input: Readonly<Record<string, unknown>>
  /** A field the commit's output must carry, proving the commit's own result and not the preview's. */
  readonly commitCarries: string
}

const CASES: readonly Case[] = [
  { id: "gws.write", input: { operation: "drive.create_file", input: { title: "Example" } }, commitCarries: "result" },
  { id: "gws.send", input: { operation: "chat.send_message", input: { conversationId: "spaces/AAAA", messageText: "Late." } }, commitCarries: "result" },
  { id: "gws.share", input: { operation: "drive.share_file", input: { fileId: "file-example", role: "reader", emailAddress: "ana.silva@example.test" } }, commitCarries: "result" },
  { id: "gws.delete", input: { operation: "drive.trash_file", input: { fileId: "file-example" } }, commitCarries: "result" },
  { id: "gws.export", input: { operation: "drive.download_file_content", input: { fileId: "file-example", destinationPath: join(writeRoot, "export.txt") } }, commitCarries: "result" },
  { id: "gws.revoke", input: {}, commitCarries: "revoked" },
  { id: "gws.mail.reply", input: { threadId: "thread-example", body: "Thank you." }, commitCarries: "subject" },
  { id: "gws.mail.archive", input: { threadId: "thread-example" }, commitCarries: "subject" },
  { id: "gws.mail.send", input: { to: ["ana.silva@example.test"], subject: "Example", body: "Body." }, commitCarries: "result" },
  { id: "gws.mail.forward", input: { messageId: "message-example", to: ["ana.silva@example.test"] }, commitCarries: "result" },
  { id: "gws.mail.draft", input: { to: ["ana.silva@example.test"], subject: "Example" }, commitCarries: "result" },
  { id: "gws.mail.label", input: { threadId: "thread-example", labelIds: ["Label_1"] }, commitCarries: "result" },
  { id: "gws.mail.trash", input: { threadId: "thread-example" }, commitCarries: "result" },
  { id: "gws.calendar.rsvp", input: { eventId: "evt-7f3c9a", responseStatus: "accepted" }, commitCarries: "result" },
  { id: "gws.calendar.event-create", input: { summary: "Quarterly review", startTime: "2026-11-20T10:00:00Z", endTime: "2026-11-20T11:00:00Z" }, commitCarries: "result" },
  { id: "gws.calendar.event-update", input: { eventId: "evt-7f3c9a", summary: "Moved" }, commitCarries: "result" },
  { id: "gws.calendar.event-delete", input: { eventId: "evt-7f3c9a" }, commitCarries: "result" },
  { id: "gws.chat.send", input: { conversationId: "spaces/AAAA", messageText: "Running late." }, commitCarries: "result" },
  { id: "gws.chat.react", input: { messageId: "spaces/AAAA/messages/msg-1", emoji: "👍" }, commitCarries: "result" },
  { id: "gws.chat.mark-read", input: { conversationIds: ["spaces/AAAA"] }, commitCarries: "result" },
  { id: "gws.tasks.create", input: { title: "Send the budget" }, commitCarries: "result" },
  { id: "gws.tasks.complete", input: { taskId: "task-1" }, commitCarries: "result" },
  { id: "gws.tasks.delete", input: { taskId: "task-1" }, commitCarries: "result" },
  { id: "gws.drive.share", input: { fileId: "file-example", role: "reader", emailAddress: "ana.silva@example.test" }, commitCarries: "result" },
  { id: "gws.drive.comment", input: { commentId: "comment-1", fileId: "file-example", replyContent: "Thank you." }, commitCarries: "result" },
  { id: "gws.drive.trash", input: { fileId: "file-example" }, commitCarries: "result" },
  { id: "gws.docs.update", input: { documentId: "document-example", requests: ['[{"insertText":{"text":"Hi"}}]'] }, commitCarries: "result" },
  { id: "gws.sheets.append", input: { spreadsheetId: "sheet-example", range: "Sheet1!A1", values: ["one,two"] }, commitCarries: "result" },
]

describe("every action through the register and act", () => {
  it("covers exactly the manifest's actions", () => {
    expect(CASES.map((entry) => entry.id).sort()).toEqual(manifest.actions.map((action) => action.id).sort())
  })

  it("previews and commits each action, and both answers pass the declared schema", async () => {
    const runtime = await makeRuntime()
    try {
      const handlers = createHandlers({
        runtime,
        manifest,
        version: packageVersion,
        state: { hostVersion: "2.6.4", accountProblems: [] },
        revokeAccount: async () => undefined,
      })
      const { host } = actHost(handlers)
      const installed = { package: "@we-the-rebel-alliance/gws-plugin", version: packageVersion, directory: process.cwd(), manifest: manifest as Manifest, hash: manifestHash(manifest) }
      for (const entry of CASES) {
        const action = manifest.actions.find((candidate) => candidate.id === entry.id)
        expect(action, entry.id).toBeDefined()
        if (action === undefined) continue
        const grant = { consumer: "consumer:test", action: action.id, account: "work", manifestHash: installed.hash }
        const preview = await act(host, { installed, action: action.id, grant, consumer: "consumer:test", phase: "preview", input: entry.input })
        expect(preview.ok, `${entry.id} preview: ${preview.ok ? "" : preview.failure.message}`).toBe(true)
        if (!preview.ok || preview.phase !== "preview") continue
        expect(preview.preview.method, `${entry.id} method`).toBe(action.commit)
        expect(preview.preview.trust).toBe("untrusted")
        // A typed action's preview names what it will do and carries gwscli's answer only on the commit; a mail
        // action's preview already answers its whole shape, and a revoke names what it revokes.
        if (entry.commitCarries === "result") {
          expect((preview.preview.output as Record<string, unknown>)["result"], `${entry.id} preview output`).toBeUndefined()
        }
        const commit = await act(host, {
          installed,
          action: action.id,
          grant,
          consumer: "consumer:test",
          phase: "commit",
          planId: preview.preview.planId,
          grantToken: "fixture",
        })
        expect(commit.ok, `${entry.id} commit: ${commit.ok ? "" : commit.failure.message}`).toBe(true)
        if (commit.ok && commit.phase === "commit") {
          expect((commit.result.output as Record<string, unknown>)[entry.commitCarries], `${entry.id} commit output`).toBeDefined()
        }
      }
    } finally {
      await runtime.close()
    }
  })

  it("refuses a commit whose plan names another action, another account or a widened output", async () => {
    const runtime = await makeRuntime()
    try {
      const handlers = createHandlers({
        runtime,
        manifest,
        version: packageVersion,
        state: { hostVersion: "2.6.4", accountProblems: [] },
        revokeAccount: async () => undefined,
      })
      const previewed = (await handlers.plan_chat_send!.run({ conversationId: "spaces/AAAA", messageText: "Late." }, callOf("work"))) as Record<string, unknown>
      // Another action's plan is refused by the method it names.
      const otherAction = { ...previewed, planId: "plan_act_fixture", method: "commit_chat_send", action: { ...(previewed["action"] as Record<string, unknown>), id: "gws.calendar.rsvp" } }
      await expect(handlers.chat_send!.run({ planId: "plan_act_fixture" }, callOf("personal", otherAction))).rejects.toMatchObject({ refusal: { code: "PLAN_INVALID" } })
      // Another account's plan is refused.
      await expect(handlers.chat_send!.run({ planId: "plan_act_fixture" }, callOf("personal", { ...previewed, planId: "plan_act_fixture", method: "commit_chat_send" }))).rejects.toMatchObject({
        refusal: { code: "PLAN_INVALID" },
      })
      // A plan whose output does not name the action is refused before anything runs.
      const widened = { ...previewed, planId: "plan_act_fixture", method: "commit_chat_send", output: { account: "work", action: "gws.mail.send", operation: "chat.send_message", category: "send" } }
      await expect(handlers.chat_send!.run({ planId: "plan_act_fixture" }, callOf("work", widened))).rejects.toMatchObject({ refusal: { code: "PLAN_INVALID" } })
    } finally {
      await runtime.close()
    }
  })

  it("reads a snapshot with source left out, and refuses a source or fileId the method does not serve", async () => {
    const runtime = await makeRuntime()
    try {
      const handlers = createHandlers({
        runtime,
        manifest,
        version: packageVersion,
        state: { hostVersion: "2.6.4", accountProblems: [] },
        revokeAccount: async () => undefined,
      })
      // Leaving source out reads the handler's own source.
      const attention = (await handlers.gmail_attention!.run({}, callOf("work"))) as { data: { items: { id: string }[] } }
      expect(attention.data.items[0]?.id).toBe("thread-example")
      // Naming the handler's own source reads the same.
      await expect(handlers.gmail_attention!.run({ source: "gmail-attention" }, callOf("work"))).resolves.toBeDefined()
      // Another source's name is SOURCE_UNKNOWN.
      await expect(handlers.gmail_attention!.run({ source: "tasks" }, callOf("work"))).rejects.toMatchObject({ refusal: { code: "SOURCE_UNKNOWN" } })
      // A file id is only on the picture snapshot: the register's own schema refuses it elsewhere before the handler runs.
      await expect(handlers.tasks_list!.run({ fileId: "file-example" }, callOf("work"))).resolves.toBeDefined()
      const image = (await handlers.images_read!.run({ source: "image", fileId: "file-example" }, callOf("work"))) as { data: { dataUri: string }; trust: string }
      expect(image.data.dataUri.startsWith("data:image/png;base64,")).toBe(true)
      expect(image.trust).toBe("untrusted")
      await expect(handlers.images_read!.run({}, callOf("work"))).rejects.toMatchObject({ refusal: { code: "INPUT_INVALID" } })
    } finally {
      await runtime.close()
    }
  })

  it("validates probe's source against the declared sources", async () => {
    const runtime = await makeRuntime()
    try {
      const handlers = createHandlers({
        runtime,
        manifest,
        version: packageVersion,
        state: { hostVersion: "2.6.4", accountProblems: [] },
        revokeAccount: async () => undefined,
      })
      await expect(handlers.probe!.run({ source: "gmail" }, callOf("work"))).resolves.toMatchObject({ account: "work", source: "gmail" })
      await expect(handlers.probe!.run({ source: "not-a-source" }, callOf("work"))).rejects.toMatchObject({ refusal: { code: "SOURCE_UNKNOWN" } })
    } finally {
      await runtime.close()
    }
  })

  it("refuses a preview the person's policy denies, before anything is confirmed", async () => {
    const config = loadConfig(
      {
        accounts: { work: { mode: "access_token", enabledServices: SERVICES, tokenEnv: "GWS_ACTION_VALUE" } },
        binary: { path: fake.binary },
        audit: { enabled: false },
        policy: { rules: [{ id: "no-chat", effect: "deny", services: ["chat"] }] },
      },
      {},
    )
    const runtime = await Runtime.create(config, { pluginVersion: packageVersion, projectDirectory: "/home/example/project", env: { GWS_ACTION_VALUE: "synthetic-token" } })
    try {
      const handlers = createHandlers({
        runtime,
        manifest,
        version: packageVersion,
        state: { hostVersion: "2.6.4", accountProblems: [] },
        revokeAccount: async () => undefined,
      })
      await expect(handlers.plan_chat_send!.run({ conversationId: "spaces/AAAA", messageText: "Late." }, callOf("work"))).rejects.toMatchObject({ refusal: { code: "PERMISSION_DENIED" } })
    } finally {
      await runtime.close()
    }
  })

  it("refuses a preview whose recipient the policy forbids, before anything is confirmed", async () => {
    const config = loadConfig(
      {
        accounts: { work: { mode: "access_token", enabledServices: SERVICES, tokenEnv: "GWS_ACTION_VALUE", domains: ["example.test"] } },
        binary: { path: fake.binary },
        audit: { enabled: false },
        policy: { rules: [{ id: "internal-only", effect: "deny", allowExternalRecipients: false }] },
      },
      {},
    )
    const runtime = await Runtime.create(config, { pluginVersion: packageVersion, projectDirectory: "/home/example/project", env: { GWS_ACTION_VALUE: "synthetic-token" } })
    try {
      const handlers = createHandlers({
        runtime,
        manifest,
        version: packageVersion,
        state: { hostVersion: "2.6.4", accountProblems: [] },
        revokeAccount: async () => undefined,
      })
      await expect(handlers.plan_send_mail!.run({ to: ["someone@elsewhere.test"], subject: "Example" }, callOf("work"))).rejects.toMatchObject({ refusal: { code: "PERMISSION_DENIED" } })
      // An internal recipient is allowed and plans.
      const allowed = await handlers.plan_send_mail!.run({ to: ["ana.silva@example.test"], subject: "Example" }, callOf("work"))
      expect(allowed).toMatchObject({ method: "send_mail", output: { account: "work", action: "gws.mail.send", operation: "gmail.send_message", category: "send" } })
    } finally {
      await runtime.close()
    }
  })

})
