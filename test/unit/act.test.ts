import { randomUUID } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { act, type ActHost } from "@we-the-rebel-alliance/plugin-contract/act"
import { signGrant } from "@we-the-rebel-alliance/plugin-contract/grant"
import { manifestHash, type Manifest } from "@we-the-rebel-alliance/plugin-contract/manifest"
import { PLAN_MAX_BYTES, register } from "@we-the-rebel-alliance/plugin-contract/register"
import { installFakeGwscli } from "../support/fake.js"
import { fixtureKey, grantLedger, registerHost, toolContext } from "../support/register-host.js"
import { createHandlers } from "../../src/handlers/index.js"
import { manifest, packageVersion } from "../../src/manifest.js"
import { loadConfig } from "../../src/provider/domain/config.js"
import { Runtime } from "../../src/provider/index.js"

/**
 * The action door, end to end through the contract's OWN wiring: the handler table goes into a real `register()`, every
 * preview and commit is driven through `act()` over a host that calls the registered tools, and each commit's grant is an
 * Ed25519 token the host signs and `register` verifies. Nothing stubs `ActHost` against `createHandlers()` directly, so a
 * plan over the register's 64 KB ceiling, a grant this plugin's wiring refuses, and a commit that takes more than its
 * planId are all caught where a real host would catch them.
 *
 * The provider is the synthetic fake gwscli, and Google's own send approval is answered by a stub, so nothing reaches a
 * real Workspace account.
 */

const fake = installFakeGwscli()
const writeRoot = mkdtempSync(join(homedir(), ".gws-act-write-"))

afterAll(() => {
  fake.cleanup()
  rmSync(writeRoot, { recursive: true, force: true })
})

const SERVICES = ["gmail", "calendar", "chat", "drive", "tasks", "docs", "sheets", "slides", "people"]
const PACKAGE = "@we-the-rebel-alliance/gws-plugin"
/** The clock every grant in this suite is made at, and the key id the register trusts. */
const NOW = 1_800_000_000
const KID = "host_2026_12"
const keys = fixtureKey()
const installed = { package: PACKAGE, version: packageVersion, directory: process.cwd(), manifest: manifest as Manifest, hash: manifestHash(manifest) }
const granted = (action: { readonly id: string }) => ({ consumer: "consumer:test", action: action.id, account: "work", manifestHash: installed.hash })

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

/**
 * The registered plugin, driven through `act`: a preview or commit goes to the real tool the register installed, and
 * `act` fences and checks the answer exactly as a host does. `commit` signs a fresh Ed25519 grant for the act and the
 * computed input (a planId), so `register` verifies every commit's grant against its configured key.
 */
async function harness() {
  const runtime = await makeRuntime()
  const handlers = createHandlers({
    runtime,
    manifest,
    version: packageVersion,
    state: { hostVersion: "2.6.7", accountProblems: [] },
    revokeAccount: async () => undefined,
  })
  const host = registerHost()
  const ledger = grantLedger()
  const registration = await register(host.context, manifest, handlers, {
    grant: { keys: { keys: { [KID]: keys.publicPem } }, audience: PACKAGE, store: ledger.store, now: () => NOW },
    execution: { path: join(writeRoot, `journal-${randomUUID()}.sqlite`) },
    telemetry: { path: join(writeRoot, "events.jsonl"), version: packageVersion },
  })

  /** The call `act` makes for one phase, over the register's own RPC door, which verifies a commit's grant. */
  const actHost = {
    async openSession() {
      return { sessionID: "ses_act_fixture", async close() {} }
    },
    async status() {
      return { accounts: [{ alias: "work", state: "ready" }, { alias: "personal", state: "ready" }] }
    },
    async call(request: { method: string; input: Readonly<Record<string, unknown>>; grant?: string; consumer?: string; plan?: unknown }) {
      return host.call(
        request.method,
        {
          input: request.input,
          ...(request.grant === undefined ? {} : { grant: request.grant }),
          ...(request.consumer === undefined ? {} : { consumer: request.consumer }),
        },
        { sessionID: "ses_act_fixture" },
      )
    },
  } as unknown as ActHost

  /** A host-signed grant for one act, the input its commit runs and the installed manifest. */
  const sign = (action: { readonly id: string; readonly commit: string }, input: Readonly<Record<string, unknown>>, jti: string) =>
    signGrant({
      key: keys.privatePem,
      kid: KID,
      audience: PACKAGE,
      consumer: "consumer:test",
      capability: `gws.${action.commit}`,
      account: "work",
      act: action.id,
      manifest: installed.hash,
      cfm: true,
      input,
      iat: NOW - 5,
      exp: NOW + 55,
      jti,
    })

  /** A granted act, as every `act` request carries it. */

  return {
    host,
    actHost,
    runtime,
    sign,
    preview: (action: { readonly id: string }, input: Readonly<Record<string, unknown>>) =>
      act(actHost, { installed, action: action.id, grant: granted(action), consumer: "consumer:test", phase: "preview", input }),
    commit: (action: { readonly id: string; readonly commit: string }, planId: string, jti: string) =>
      act(actHost, {
        installed,
        action: action.id,
        grant: granted(action),
        consumer: "consumer:test",
        phase: "commit",
        planId,
        grantToken: sign(action, { planId }, jti),
      }),
    /**
     * A commit over a plan the test tampered with, handed straight to the commit handler as `call.plan`: this is the
     * handler's own re-check of the plan it is given, which the register cannot bypass, proven independently of a door.
     */
    async commitStored(_action: { readonly id: string; readonly commit: string }, _planId: string, plan: unknown) {
      const handlers = createHandlers({
        runtime,
        manifest,
        version: packageVersion,
        state: { hostVersion: "2.6.7", accountProblems: [] },
        revokeAccount: async () => undefined,
      })
      return (await handlers.chat_send!.run({ planId: "plan_stored" }, { ...toolContext("chat_send"), plan } as never)) as unknown
    },
    async close() {
      await registration.dispose()
      await runtime.close()
    },
  }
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
  { id: "gws.calendar.propose-time", input: { eventId: "evt-7f3c9a", startTime: "2026-12-29T10:00:00Z", endTime: "2026-12-29T10:30:00Z" }, commitCarries: "result" },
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
  { id: "gws.slides.update", input: { presentationId: "presentation-example", requests: ['[{"createSlide":{}}]'] }, commitCarries: "result" },
]

describe("every action through the real register, act and a host-signed grant", () => {
  it("covers exactly the manifest's actions", () => {
    expect(CASES.map((entry) => entry.id).sort()).toEqual(manifest.actions.map((action) => action.id).sort())
  })

  it("replays the recorded preview and commit of every action through the consumer", async () => {
    const recorded = JSON.parse(readFileSync(join(process.cwd(), "fixtures", "conformance.json"), "utf8")) as {
      actions: { id: string; preview: { answer: { output: Record<string, unknown> } }; commit: { answer: unknown } }[]
    }
    expect(recorded.actions.map(({ id }) => id).sort()).toEqual(CASES.map(({ id }) => id).sort())
    for (const { id, input } of CASES) {
      const action = manifest.actions.find((item) => item.id === id)!
      const entry = recorded.actions.find((item) => item.id === id)!
      const host: ActHost = {
        status: async () => ({ accounts: [{ alias: "work" }] }),
        openSession: async () => ({ sessionID: "fixture", close: async () => {} }),
        call: async ({ method }) => {
          if (method === action.preview) return { ...entry.preview.answer, planId: "fixture", method: action.commit }
          expect(method).toBe(action.commit)
          return entry.commit.answer
        },
      }
      const request = { installed, action: id, consumer: "consumer:test", grant: granted(action) }
      const preview = await act(host, { ...request, phase: "preview", input })
      expect(preview.ok, `${id} preview: ${preview.ok ? "" : preview.failure.message}`).toBe(true)
      expect(entry.preview.answer.output).not.toHaveProperty("result")
      if (!preview.ok || preview.phase !== "preview") continue
      const commit = await act(host, { ...request, phase: "commit", planId: preview.preview.planId })
      expect(commit.ok, `${id} commit: ${commit.ok ? "" : commit.failure.message}`).toBe(true)
    }
  })

  it("previews and commits each action over a signed grant, and both answers pass the declared schema", async () => {
    const plugin = await harness()
    try {
      for (const entry of CASES) {
        const action = manifest.actions.find((candidate) => candidate.id === entry.id)
        expect(action, entry.id).toBeDefined()
        if (action === undefined) continue
        const preview = await plugin.preview(action, entry.input)
        expect(preview.ok, `${entry.id} preview: ${preview.ok ? "" : preview.failure.message}`).toBe(true)
        if (!preview.ok || preview.phase !== "preview") continue
        expect(preview.preview.method, `${entry.id} method`).toBe(action.commit)
        expect(preview.preview.trust).toBe("untrusted")
        // The register mints the planId, and the stored copy the register kept is under its own ceiling.
        expect(typeof preview.preview.planId).toBe("string")
        expect(Buffer.byteLength(JSON.stringify(preview.preview))).toBeLessThanOrEqual(PLAN_MAX_BYTES)
        // A typed action's preview names what it will do and carries gwscli's answer only on the commit; a mail
        // action's preview already answers its whole shape, and a revoke names what it revokes.
        if (entry.commitCarries === "result") {
          expect((preview.preview.output as Record<string, unknown>)["result"], `${entry.id} preview output`).toBeUndefined()
        }
        const commit = await plugin.commit(action, preview.preview.planId, `${entry.id.replace(/[^a-z0-9]+/giu, "_")}_commit`)
        expect(commit.ok, `${entry.id} commit: ${commit.ok ? "" : commit.failure.message}`).toBe(true)
        if (commit.ok && commit.phase === "commit") {
          expect((commit.result.output as Record<string, unknown>)[entry.commitCarries], `${entry.id} commit output`).toBeDefined()
        }
      }
    } finally {
      await plugin.close()
    }
  })

  it("runs an unhosted commit through the forced permission ask and refuses a bad signed grant", async () => {
    const plugin = await harness()
    try {
      const action = manifest.actions.find((candidate) => candidate.id === "gws.chat.send")
      expect(action).toBeDefined()
      if (action === undefined) return
      const preview = await plugin.preview(action, { conversationId: "spaces/AAAA", messageText: "Late." })
      expect(preview.ok).toBe(true)
      if (!preview.ok || preview.phase !== "preview") return
      // No grant token: the unhosted commit runs through a forced ctx.permission.assert question and the local journal.
      const unsigned = await act(plugin.actHost, {
        installed,
        action: action.id,
        grant: { consumer: "consumer:test", action: action.id, account: "work", manifestHash: installed.hash },
        consumer: "consumer:test",
        phase: "commit",
        planId: preview.preview.planId,
      })
      expect(unsigned.ok, unsigned.ok ? "" : unsigned.failure.message).toBe(true)
      const ask = plugin.host.requested.find((entry) => entry.action === "gws.chat_send")
      expect(ask?.metadata).toMatchObject({ required: true, input: expect.any(Object) })
      expect(ask?.save).toBeUndefined()
      // A grant signed for another act's input is still refused by the digest the register checks, leaving its plan unspent.
      const badPreview = await plugin.preview(action, { conversationId: "spaces/AAAA", messageText: "Later." })
      expect(badPreview.ok).toBe(true)
      if (!badPreview.ok || badPreview.phase !== "preview") return
      const wrong = await act(plugin.actHost, {
        installed,
        action: action.id,
        grant: { consumer: "consumer:test", action: action.id, account: "work", manifestHash: installed.hash },
        consumer: "consumer:test",
        phase: "commit",
        planId: badPreview.preview.planId,
        grantToken: signGrant({
          key: keys.privatePem,
          kid: KID,
          audience: PACKAGE,
          consumer: "consumer:test",
          capability: "gws.chat_send",
          account: "work",
          act: action.id,
          manifest: installed.hash,
          cfm: true,
          input: { planId: "plan_another" },
          iat: NOW - 5,
          exp: NOW + 55,
          jti: "wrong_digest",
        }),
      })
      expect(wrong.ok).toBe(false)
    } finally {
      await plugin.close()
    }
  })

  it("refuses a commit whose plan names another action, another account or a widened output", async () => {
    const plugin = await harness()
    try {
      const action = manifest.actions.find((candidate) => candidate.id === "gws.chat.send")
      expect(action).toBeDefined()
      if (action === undefined) return
      // The register's stored plan is what a real host's commit sees: read it back from the RPC door's own preview, so
      // every tampered copy below starts from the answer the person was shown.
      const stored = (await plugin.host.call("plan_chat_send", { input: { conversationId: "spaces/AAAA", messageText: "Late.", account: "work" }, consumer: "consumer:test" })) as Record<string, unknown>
      const planId = String(stored["planId"])
      expect(typeof planId).toBe("string")
      // Another action's plan is refused by the action id it names, and another account's by the account it names.
      const otherAction = { ...stored, action: { ...(stored["action"] as Record<string, unknown>), id: "gws.calendar.rsvp" } }
      await expect(plugin.commitStored(action, planId, otherAction)).rejects.toMatchObject({ refusal: { code: "PLAN_INVALID" } })
      const otherAccount = { ...stored, output: { ...(stored["output"] as Record<string, unknown>), account: "personal" } }
      await expect(plugin.commitStored(action, planId, otherAccount)).rejects.toMatchObject({ refusal: { code: "PLAN_INVALID" } })
      // A plan whose output does not name the action is refused before anything runs.
      const widened = { ...stored, output: { account: "work", action: "gws.mail.send", operation: "chat.send_message", category: "send" } }
      await expect(plugin.commitStored(action, planId, widened)).rejects.toMatchObject({ refusal: { code: "PLAN_INVALID" } })
    } finally {
      await plugin.close()
    }
  })

  it("refuses an over-budget multi-byte plan at the preview, cleanly, for send, docs, write and reply", async () => {
    const plugin = await harness()
    try {
      // Each input is larger than the register's 64 KB JSON ceiling once multi-byte text is counted: 50 recipient
      // addresses of 320 characters are 64 KB of emoji, two Docs requests of 12,000 characters are 72 KB, and a reply
      // body of 20,000 characters is 80 KB once the plan carries it twice. The provider must refuse each at the preview,
      // with a next step, rather than crash the register's plan store after a person has been shown a confirm.
      const recipients = Array.from({ length: 50 }, () => "🙂".repeat(160))
      // Two items, each inside the schema's own 16,000-character bound, whose bytes together pass the plan's ceiling.
      const request = `[{"insertText":{"text":"${"🙂".repeat(12_000)}"}}]`
      const docsInput = { documentId: "document-example", requests: [request, request] }
      const cases: { id: string; input: Record<string, unknown>; bytes: number }[] = [
        { id: "gws.mail.send", input: { to: recipients, cc: recipients, bcc: recipients, subject: "Plus grand", body: "Bonjour" }, bytes: Buffer.byteLength(JSON.stringify({ to: recipients, cc: recipients, bcc: recipients })) },
        { id: "gws.docs.update", input: docsInput, bytes: Buffer.byteLength(JSON.stringify(docsInput)) },
        { id: "gws.write", input: { operation: "docs.update_doc", input: docsInput }, bytes: Buffer.byteLength(JSON.stringify(docsInput)) },
        { id: "gws.mail.reply", input: { threadId: "thread-example", body: "🙂".repeat(20_000) }, bytes: Buffer.byteLength(JSON.stringify({ threadId: "thread-example", body: "🙂".repeat(20_000), to: ["ana.silva@example.test"] })) },
      ]
      for (const entry of cases) {
        // The case really is over the register's 65,536-byte plan ceiling, so the refusal it proves is the budget's.
        expect(entry.bytes, `${entry.id} input is over 65,536 bytes`).toBeGreaterThan(PLAN_MAX_BYTES)
        const action = manifest.actions.find((candidate) => candidate.id === entry.id)
        expect(action, entry.id).toBeDefined()
        if (action === undefined) continue
        const answer = await plugin.preview(action, entry.input)
        expect(answer.ok, `${entry.id} must refuse an over-budget plan, not throw`).toBe(false)
        if (answer.ok) continue
        expect(answer.failure.code, `${entry.id} code`).toBe("INPUT_INVALID")
        // The refusal names an action a person can take, and never dumps the body back.
        expect(answer.failure.next.length).toBeGreaterThan(0)
        expect(answer.failure.message).not.toContain("🙂")
      }
    } finally {
      await plugin.close()
    }
  })

  it("reads a snapshot with source left out, and refuses a source or fileId the method does not serve", async () => {
    const plugin = await harness()
    try {
      // The snapshots are read through the register's tool door, where `account` is the input's (the RPC door takes it
      // from the fence). Leaving `source` out reads the handler's own source.
      const call = (method: string, input: Record<string, unknown>) => {
        const tool = plugin.host.tools.get(method)
        if (tool === undefined) throw new Error(`register gave no tool ${method}`)
        return tool.execute({ ...input, account: "work" }, toolContext(method))
      }
      const attention = (await call("gmail_attention", {})) as { output: { data: { items: { id: string }[] } } }
      expect(attention.output.data.items[0]?.id).toBe("thread-example")
      // Naming the handler's own source reads the same.
      await expect(call("gmail_attention", { source: "gmail-attention" })).resolves.toBeDefined()
      // Another source's name is what the register's own schema refuses, before the handler runs.
      await expect(call("gmail_attention", { source: "tasks" })).rejects.toThrow(/INPUT_INVALID/)
      // The handler's own check is the second door: a malformed source is SOURCE_UNKNOWN.
      const handlers = createHandlers({ runtime: plugin.runtime, manifest, version: packageVersion, state: { hostVersion: "2.6.7", accountProblems: [] }, revokeAccount: async () => undefined })
      await expect(handlers.gmail_attention!.run({ source: 7 }, toolContext("gmail_attention") as never)).rejects.toMatchObject({ refusal: { code: "SOURCE_UNKNOWN" } })
      const image = (await call("images_read", { source: "image", fileId: "file-example" })) as { output: { data: { dataUri: string }; trust: string } }
      expect(image.output.data.dataUri.startsWith("data:image/png;base64,")).toBe(true)
      expect(image.output.trust).toBe("untrusted")
      await expect(call("images_read", {})).rejects.toThrow(/INPUT_INVALID/)
    } finally {
      await plugin.close()
    }
  })

  it("validates probe's source against the declared sources", async () => {
    const plugin = await harness()
    try {
      const tool = plugin.host.tools.get("probe")
      expect(tool).toBeDefined()
      if (tool === undefined) return
      await expect(tool.execute({ source: "gmail", account: "work" }, toolContext("probe"))).resolves.toMatchObject({ output: { account: "work", source: "gmail" } })
      await expect(tool.execute({ source: "not-a-source", account: "work" }, toolContext("probe"))).rejects.toThrow(/SOURCE_UNKNOWN/)
    } finally {
      await plugin.close()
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
      const handlers = createHandlers({ runtime, manifest, version: packageVersion, state: { hostVersion: "2.6.7", accountProblems: [] }, revokeAccount: async () => undefined })
      await expect(handlers.plan_chat_send!.run({ conversationId: "spaces/AAAA", messageText: "Late." }, toolContext("plan_chat_send") as never)).rejects.toMatchObject({ refusal: { code: "PERMISSION_DENIED" } })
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
      const handlers = createHandlers({ runtime, manifest, version: packageVersion, state: { hostVersion: "2.6.7", accountProblems: [] }, revokeAccount: async () => undefined })
      await expect(handlers.plan_send_mail!.run({ to: ["someone@elsewhere.test"], subject: "Example" }, toolContext("plan_send_mail") as never)).rejects.toMatchObject({ refusal: { code: "PERMISSION_DENIED" } })
      // An internal recipient is allowed and plans.
      const allowed = await handlers.plan_send_mail!.run({ to: ["ana.silva@example.test"], subject: "Example" }, toolContext("plan_send_mail") as never)
      expect(allowed).toMatchObject({ method: "send_mail", output: { account: "work", action: "gws.mail.send", operation: "gmail.send_message", category: "send" } })
    } finally {
      await runtime.close()
    }
  })
})
