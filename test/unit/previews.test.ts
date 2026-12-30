import { randomUUID } from "node:crypto"
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeEach, describe, expect, it } from "vitest"
import { DEFAULT_CONNECTOR_TOKEN_SYMBOL } from "@we-the-rebel-alliance/plugin-contract/credentials"
import { register } from "@we-the-rebel-alliance/plugin-contract/register"
import { createHandlers } from "../../src/handlers/index.js"
import { manifest, packageVersion } from "../../src/manifest.js"
import { commandOf, effectiveCategory } from "../../src/provider/catalogue.js"
import { loadConfig } from "../../src/provider/domain/config.js"
import { Runtime } from "../../src/provider/index.js"
import { evaluatePolicy, extractRecipients } from "../../src/provider/policy.js"
import { installFakeGwscli } from "../support/fake.js"
import { grantLedger, registerHost } from "../support/register-host.js"

const fake = installFakeGwscli()
const scratch = mkdtempSync(join(tmpdir(), "gws-previews-"))
const logPath = join(fake.directory, "previews-calls.jsonl")
const ALLOW = [{ action: "*", resource: "*", effect: "allow" as const }]

function calls(): { argv: string[] }[] {
  if (!existsSync(logPath)) return []
  return readFileSync(logPath, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { argv: string[] })
}

function opCalls(operation: string): number {
  return calls().filter((entry) => `${entry.argv[0]}.${entry.argv[1]}` === operation).length
}

async function createWorld(options: {
  policyRules?: Record<string, unknown>[]
  account?: Record<string, unknown>
  binaryPath?: string
  env?: Record<string, string>
  readRoots?: string[]
} = {}) {
  const config = loadConfig(
    {
      access: "all",
      accounts: {
        work: options.account ?? {
          mode: "access_token",
          enabledServices: ["gmail", "calendar", "chat", "drive", "docs", "sheets", "slides", "tasks"],
          tokenEnv: "GWS_TEST_VALUE",
          domains: ["example.test"],
        },
      },
      binary: { path: options.binaryPath ?? fake.binary },
      audit: { enabled: false },
      ...(options.readRoots === undefined ? {} : { execution: { allowedReadRoots: options.readRoots } }),
      ...(options.policyRules === undefined ? {} : { policy: { rules: options.policyRules } }),
    },
    {},
  )
  const runtime = await Runtime.create(config, {
    pluginVersion: packageVersion,
    projectDirectory: "/home/example/project",
    env: { GWS_TEST_VALUE: "synthetic", FAKE_GWSCLI_LOG: logPath, ...(options.env ?? {}) },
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
  const ledger = grantLedger()
  const registration = await register(host.context, manifest, handlers, {
    execution: { path: join(scratch, `journal-${randomUUID()}.sqlite`) },
    telemetry: { path: join(scratch, "events.jsonl"), version: packageVersion },
    grant: { keys: { keys: {} }, audience: "@we-the-rebel-alliance/gws-plugin", store: ledger.store },
  })
  const call = (method: string, input: Record<string, unknown>, includeAccount = true) =>
    host.call(method, { input: includeAccount ? { account: "work", ...input } : input, consumer: "consumer:test" })
  return {
    host,
    runtime,
    call,
    async close() {
      await registration.dispose()
      await runtime.close()
    },
  }
}

beforeEach(() => {
  rmSync(logPath, { force: true })
})

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true })
  fake.cleanup()
})

describe("operation classes", () => {
  it("classifies sensitive Gmail labels as delete, Chat conversation creation as share, and Drive permission/folder moves as share", () => {
    expect(commandOf("gmail.apply_sensitive_message_label")?.category).toBe("delete")
    expect(commandOf("gmail.apply_sensitive_thread_label")?.category).toBe("delete")
    expect(commandOf("chat.create_conversation")?.category).toBe("share")
    const update = commandOf("drive.update_file")!
    expect(effectiveCategory(update, { fileId: "f1", title: "Renamed" })).toBe("write")
    expect(effectiveCategory(update, { fileId: "f1", parentId: "folder-2" })).toBe("share")
    expect(effectiveCategory(update, { fileId: "f1", writersCanShare: false })).toBe("share")
    expect(effectiveCategory(update, { fileId: "f1", inheritedPermissionsDisabled: true })).toBe("share")
  })

  it("refuses reclassified operations through plan_write and routes them through delete/share", async () => {
    const world = await createWorld()
    try {
      await expect(
        world.call("plan_write", { operation: "gmail.apply_sensitive_message_label", input: { messageId: "m1", labelOption: "TRASH" } }),
      ).rejects.toMatchObject({ code: "PLAN_INVALID" })
      await expect(
        world.call("plan_write", { operation: "gmail.apply_sensitive_thread_label", input: { threadId: "t1", labelOption: "TRASH" } }),
      ).rejects.toMatchObject({ code: "PLAN_INVALID" })
      await expect(
        world.call("plan_write", { operation: "chat.create_conversation", input: { members: ["outsider@elsewhere.test"], externalUserAllowed: true } }),
      ).rejects.toMatchObject({ code: "PLAN_INVALID" })
      await expect(
        world.call("plan_write", { operation: "drive.update_file", input: { fileId: "f1", parentId: "folder-2" } }),
      ).rejects.toMatchObject({ code: "PLAN_INVALID" })
      await expect(
        world.call("plan_write", { operation: "drive.update_file", input: { fileId: "f1", writersCanShare: false } }),
      ).rejects.toMatchObject({ code: "PLAN_INVALID" })
      await expect(
        world.call("plan_write", { operation: "drive.update_file", input: { fileId: "f1", inheritedPermissionsDisabled: true } }),
      ).rejects.toMatchObject({ code: "PLAN_INVALID" })

      const del = (await world.call("plan_delete", { operation: "gmail.apply_sensitive_thread_label", input: { threadId: "t1", labelOption: "TRASH" } })) as { method: string }
      expect(del.method).toBe("commit_delete")
      const shareChat = (await world.call("plan_share", { operation: "chat.create_conversation", input: { members: ["ana.silva@example.test"] } })) as { method: string }
      expect(shareChat.method).toBe("commit_share")
      const shareMove = (await world.call("plan_share", { operation: "drive.update_file", input: { fileId: "f1", parentId: "folder-2" } })) as { method: string }
      expect(shareMove.method).toBe("commit_share")
      const rename = (await world.call("plan_write", { operation: "drive.update_file", input: { fileId: "f1", title: "Renamed" } })) as { method: string }
      expect(rename.method).toBe("commit_write")
      expect(opCalls("gmail.apply_sensitive_thread_label")).toBe(0)
      expect(opCalls("chat.create_conversation")).toBe(0)
      expect(opCalls("drive.update_file")).toBe(0)
      expect(manifest.methods["commit_delete"]?.effect).toBe("ask")
      expect(manifest.methods["commit_share"]?.effect).toBe("ask")
    } finally {
      await world.close()
    }
  })
})

describe("preview contents", () => {
  it("discloses public link sharing, Chat space sharing, Calendar guests, mail recipients/text, comments, Docs changes and series deletion", async () => {
    const world = await createWorld()
    try {
      // Public link (typed and generic)
      const pubTyped = (await world.call("plan_drive_share", { fileId: "file-1", role: "writer", permissionId: "anyoneWithLink" })) as {
        changes: string[]
        reaches?: { id: string; label?: string }[]
      }
      expect(pubTyped.changes[0]).toContain("Anyone with the link can edit")
      expect(pubTyped.reaches).toContainEqual({ id: "anyone with the link" })

      const pubGeneric = (await world.call("plan_share", { operation: "drive.share_file", input: { fileId: "file-1", role: "writer", permissionId: "anyoneWithLink" } })) as {
        changes: string[]
        reaches?: { id: string; label?: string }[]
      }
      expect(pubGeneric.changes[0]).toContain("Anyone with the link can edit")
      expect(pubGeneric.reaches).toContainEqual({ id: "anyone with the link" })

      // Chat space sharing
      const space = (await world.call("plan_drive_share", { fileId: "file-1", role: "reader", chatSpaceId: "spaces/TEAM" })) as {
        changes: string[]
        reaches?: { id: string; label?: string }[]
      }
      expect(space.changes[0]).toContain("Chat space spaces/TEAM")
      expect(space.changes[0]).not.toContain("with a link")
      expect(space.reaches).toContainEqual({ id: "spaces/TEAM", label: "Chat space" })

      // Calendar delete and update read guests and state Google mails them
      const calDel = (await world.call("plan_calendar_event_delete", { eventId: "evt-7f3c9a" })) as {
        changes: string[]
        reaches?: { id: string; label?: string }[]
      }
      expect(calDel.changes.join(" ")).toMatch(/Google will mail 1 guest\(s\)/i)
      expect(calDel.changes.join(" ")).toContain("notificationLevel ALL")
      expect(calDel.reaches).toContainEqual({ id: "sam.okafor@example.test", label: "guest" })

      const calUpd = (await world.call("plan_calendar_event_update", { eventId: "evt-7f3c9a", summary: "Moved", addedAttendeeEmails: ["new@example.test"] })) as {
        changes: string[]
        reaches?: { id: string; label?: string }[]
      }
      expect(calUpd.changes.join(" ")).toMatch(/Google will mail 1 existing guest\(s\)/i)
      expect(calUpd.reaches).toContainEqual({ id: "sam.okafor@example.test", label: "guest" })
      expect(calUpd.reaches).toContainEqual({ id: "new@example.test" })

      // Mail send: cc/bcc separate from to, start and end + omitted count + full text location when over 600 chars
      const longBody = `TEXT-START-${"b".repeat(720)}-TEXT-END`
      const htmlBody = "<p>DIFFERENT-HTML</p>"
      const send = (await world.call("plan_send_mail", {
        to: ["to@example.test"],
        cc: ["cc@example.test"],
        bcc: ["bcc@example.test"],
        subject: "Quarterly update",
        body: longBody,
        htmlBody,
      })) as { changes: string[]; reaches?: { id: string; label?: string }[]; output: Record<string, unknown> }
      expect(send.reaches).toContainEqual({ id: "to@example.test" })
      expect(send.reaches).toContainEqual({ id: "cc@example.test", label: "cc" })
      expect(send.reaches).toContainEqual({ id: "bcc@example.test", label: "bcc" })
      const sendText = send.changes.join(" ")
      expect(sendText).toContain("To: to@example.test")
      expect(sendText).toContain("Cc: cc@example.test")
      expect(sendText).toContain("Bcc: bcc@example.test")
      expect(sendText).toContain(`Body (${longBody.length} chars, ${longBody.length - 600} omitted; full text in output):`)
      expect(sendText).not.toContain("full text redacted in output")
      expect(send.changes.join("").includes(longBody.slice(0, 300))).toBe(true)
      expect(send.changes.join("").includes(longBody.slice(-300))).toBe(true)
      expect(sendText).toContain("DIFFERENT-HTML")
      expect(send.output["body"]).toBe(longBody)
      expect(send.output["htmlBody"]).toBe(htmlBody)
      expect(send.changes.every((line) => line.length <= 500)).toBe(true)

      // Long recipient list preserves start and end with omitted count inside CHANGE_MAX
      const manyRecipients = Array.from({ length: 20 }, (_, index) => `example-recipient-${String(index).padStart(2, "0")}-team@example.test`)
      const manySend = (await world.call("plan_send_mail", {
        to: manyRecipients,
        subject: "Many recipients",
        body: "Hello.",
      })) as { changes: string[]; reaches?: { id: string; label?: string }[] }
      const toLine = manySend.changes.find((line) => line.startsWith("To (20): "))
      expect(toLine).toBeDefined()
      expect(toLine!.length).toBeLessThanOrEqual(500)
      expect(toLine).toContain("example-recipient-00-team@example.test")
      expect(toLine).toContain("example-recipient-19-team@example.test")
      expect(toLine).toMatch(/… \(\d+ more\)/)

      // Long first and last recipients (260-320 chars each) keep both start and end inside CHANGE_MAX
      const longFirst = `first-${"a".repeat(280)}@first.example.test`
      const longLast = `last-${"z".repeat(280)}@last.example.test`
      const longPairSend = (await world.call("plan_send_mail", {
        to: [longFirst, "mid@example.test", longLast],
        subject: "Long endpoints",
        body: "Hello.",
      })) as { changes: string[]; reaches?: { id: string; label?: string }[] }
      const longPairLine = longPairSend.changes.find((line) => line.startsWith("To (3): "))
      expect(longPairLine).toBeDefined()
      expect(longPairLine!.length).toBeLessThanOrEqual(500)
      expect(longPairLine).toContain("first-")
      expect(longPairLine).toContain("@last.example.test")
      expect(longPairLine).toContain("… (3 total)…")

      // Generic plan_send route redacts long text in preview args and does not claim full text in output
      const genericBody = `GEN-START-${"g".repeat(650)}-GEN-END`
      const genericSend = (await world.call("plan_send", {
        operation: "gmail.send_message",
        input: { to: ["to@example.test"], subject: "Generic send", body: genericBody },
      })) as { changes: string[]; output: { preview: { args: string[] } } }
      const genericText = genericSend.changes.join(" ")
      expect(genericText).toContain(`Body (${genericBody.length} chars, ${genericBody.length - 600} omitted; full text redacted in output):`)
      expect(genericText).not.toContain("full text in output")
      expect(genericSend.changes.join("")).toContain("GEN-START-")
      expect(genericSend.changes.join("")).toContain("-GEN-END")
      expect(genericSend.output.preview.args).toContain("--body=[redacted]")
      expect(genericSend.changes.every((line) => line.length <= 500)).toBe(true)

      // Reply mail: full unredacted body in output, so long body says "full text in output"
      const replyBody = `RPL-START-${"r".repeat(650)}-RPL-END`
      const replyPreview = (await world.call("plan_reply_mail", { threadId: "thread-example", body: replyBody })) as {
        changes: string[]
        output: Record<string, unknown>
      }
      const replyPreviewText = replyPreview.changes.join(" ")
      expect(replyPreviewText).toContain(`Body (${replyBody.length} chars, ${replyBody.length - 600} omitted; full text in output):`)
      expect(replyPreviewText).not.toContain("full text redacted in output")
      expect(replyPreview.changes.join("")).toContain("RPL-START-")
      expect(replyPreview.changes.join("")).toContain("-RPL-END")
      expect(replyPreview.output["body"]).toBe(replyBody)
      expect(replyPreview.changes.every((line) => line.length <= 500)).toBe(true)

      // Forward note: start and end + omitted count + full text location when over 600 chars
      const note = `FWD-START-${"n".repeat(650)}-FWD-END`
      const fwd = (await world.call("plan_forward_mail", { messageId: "m1", to: ["to@example.test"], cc: ["cc@example.test"], forwardText: note })) as {
        changes: string[]
        reaches?: { id: string; label?: string }[]
        output: Record<string, unknown>
      }
      expect(fwd.reaches).toContainEqual({ id: "cc@example.test", label: "cc" })
      expect(fwd.changes.join(" ")).toContain(`Forward note (${note.length} chars, ${note.length - 600} omitted; full text in output):`)
      expect(fwd.changes.join(" ")).not.toContain("full text redacted in output")
      expect(fwd.changes.join("")).toContain("FWD-START-")
      expect(fwd.changes.join("")).toContain("-FWD-END")
      expect(fwd.output["forwardText"]).toBe(note)

      // Drive comment: start and end + omitted count + full text location when over 600 chars
      const comment = `CMT-START-${"c".repeat(650)}-CMT-END`
      const cmt = (await world.call("plan_drive_comment", { fileId: "f1", commentId: "c1", replyContent: comment })) as {
        changes: string[]
        output: Record<string, unknown>
      }
      expect(cmt.changes.join(" ")).toContain(`Comment (${comment.length} chars, ${comment.length - 600} omitted; full text in output):`)
      expect(cmt.changes.join(" ")).not.toContain("full text redacted in output")
      expect(cmt.changes.join("")).toContain("CMT-START-")
      expect(cmt.changes.join("")).toContain("-CMT-END")
      expect(cmt.output["replyContent"]).toBe(comment)
      expect(cmt.changes.every((line) => line.length <= 500)).toBe(true)

      // Calendar update names added and removed attachments on the generic route
      const attachDir = mkdtempSync(join(scratch, "attach-"))
      const attachPath = join(attachDir, "example-brief.pdf")
      writeFileSync(attachPath, "example-pdf-bytes")
      const attachWorld = await createWorld({ readRoots: [attachDir] })
      try {
        const calAttach = (await attachWorld.call("plan_send", {
          operation: "calendar.update_event",
          input: {
            eventId: "evt-7f3c9a",
            addedAttachments: [attachPath],
            removedAttachmentFileUrls: ["https://drive.google.com/file/d/example-old/view"],
          },
        })) as { changes: string[] }
        const calAttachText = calAttach.changes.join(" ")
        expect(calAttachText).toContain(`Add attachment(s) ${attachPath} to the event.`)
        expect(calAttachText).toContain("Remove attachment(s) https://drive.google.com/file/d/example-old/view from the event.")
      } finally {
        await attachWorld.close()
      }

      // Docs update discloses concrete request details
      const docs = (await world.call("plan_docs_update", {
        documentId: "doc-1",
        requests: [JSON.stringify({ deleteContentRange: { range: { startIndex: 1, endIndex: 500 } } })],
      })) as { changes: string[] }
      expect(docs.changes.join(" ")).toContain("deleteContentRange 1..500")

      // Slides update discloses concrete request details too
      const slides = (await world.call("plan_slides_update", {
        presentationId: "presentation-1",
        requests: [JSON.stringify({ createSlide: {} })],
      })) as { changes: string[] }
      expect(slides.changes.join(" ")).toContain("createSlide")

      // An outside member and a folder move are named, and a reply shows its text
      const move = (await world.call("plan_share", { operation: "drive.update_file", input: { fileId: "f1", parentId: "folder-2" } })) as { changes: string[] }
      expect(move.changes.join(" ")).toContain("to the folder folder-2")
      const room = (await world.call("plan_share", { operation: "chat.create_conversation", input: { displayName: "Team", members: ["to@example.test"], externalUserAllowed: true } })) as { changes: string[] }
      expect(room.changes.join(" ")).toContain("people outside the organisation can join")
      const reply = (await world.call("plan_send", { operation: "gmail.reply", input: { messageId: "m1", to: ["to@example.test"], htmlBody: "<p>Hello</p>" } })) as { changes: string[] }
      expect(reply.changes.join(" ")).toContain("<p>Hello</p>")
      const crowd = Array.from({ length: 20 }, (_, index) => `guest${index}@example.test`)
      const added = (await world.call("plan_calendar_event_update", { eventId: "evt-7f3c9a", addedAttendeeEmails: crowd })) as { reaches: unknown[] }
      expect(added.reaches).toHaveLength(20)

      // Task series deletion discloses irreversibility
      const series = (await world.call("plan_tasks_delete", { taskId: "task-1", deleteSeries: true })) as { changes: string[] }
      expect(series.changes.join(" ")).toContain("cannot restore")
    } finally {
      await world.close()
    }
  })
})

describe("reply recipients and subjects", () => {
  it("flags gmail.reply without to as unknown even when cc is provided and refuses plan_send pointing to plan_reply_mail", async () => {
    const info = extractRecipients("gmail.reply", { messageId: "m1", cc: ["boss@example.test"] })
    expect(info.unknown).toBeDefined()
    const config = loadConfig(
      {
        accounts: { work: { mode: "interactive", enabledServices: ["gmail"], domains: ["example.test"] } },
        policy: { rules: [{ id: "r1", effect: "deny", categories: ["send"], allowedRecipientDomains: ["example.test"] }] },
      },
      {},
    )
    const outcome = evaluatePolicy(config, {
      account: "work",
      profile: config.accounts["work"]!,
      service: "gmail",
      category: "send",
      operation: "gmail.reply",
      input: { messageId: "m1", cc: ["boss@example.test"], body: "Hi" },
    })
    expect(outcome.effect).toBe("deny")
    expect(outcome.code).toBe("RECIPIENTS_UNKNOWN")

    const world = await createWorld({
      policyRules: [{ id: "r1", effect: "deny", categories: ["send"], allowedRecipientDomains: ["example.test"] }],
    })
    try {
      await expect(
        world.call("plan_send", { operation: "gmail.reply", input: { messageId: "m1", cc: ["boss@example.test"], body: "Hi" } }),
      ).rejects.toMatchObject({ code: "INPUT_INVALID" })
      const err = (await world.call("plan_send", { operation: "gmail.reply", input: { messageId: "m1", cc: ["boss@example.test"], body: "Hi" } }).catch((e) => e)) as Error
      expect(err.message).toContain("plan_reply_mail")
    } finally {
      await world.close()
    }
  })

  it("refuses control characters and line breaks in subjects", async () => {
    const world = await createWorld()
    try {
      await expect(
        world.call("plan_send_mail", { to: ["ana.silva@example.test"], subject: "Hello\r\nthere", body: "Hello" }),
      ).rejects.toMatchObject({ code: "INPUT_INVALID" })
      await expect(
        world.call("plan_send", { operation: "gmail.send_message", input: { to: ["ana.silva@example.test"], subject: "Hello\nthere", body: "Hello" } }),
      ).rejects.toMatchObject({ code: "INPUT_INVALID" })
    } finally {
      await world.close()
    }
  })
})

describe("broker sign-in", () => {
  it("never retries a non-read command in broker mode and only retries reads on genuine 401", async () => {
    const dir = mkdtempSync(join(homedir(), ".gws-broker-test-"))
    const script = join(dir, "gwscli")
    const counter = join(dir, "count.json")
    writeFileSync(
      script,
      `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "version") { console.log("gwscli version 1.0.24.1047115588"); process.exit(0); }
const key = args[0] + "." + args[1];
const state = fs.existsSync(${JSON.stringify(counter)}) ? JSON.parse(fs.readFileSync(${JSON.stringify(counter)}, "utf8")) : {};
state[key] = (state[key] || 0) + 1;
fs.writeFileSync(${JSON.stringify(counter)}, JSON.stringify(state));
if (key === "gmail.send_message") {
  if (process.env.TEST_MODE === "reqid") { process.stderr.write("deadline exceeded, request id 7f840133\\n"); process.exit(1); }
  process.stderr.write("HTTP 401 Unauthorized\\n"); process.exit(1);
}
if (key === "gmail.list_labels") {
  if (state[key] === 1) { process.stderr.write("HTTP 401 Unauthorized\\n"); process.exit(1); }
  console.log(JSON.stringify({ labels: [{ id: "INBOX", name: "Inbox" }] }));
  process.exit(0);
}
console.log("{}");
`,
      { mode: 0o700 },
    )
    chmodSync(script, 0o700)
    const countOf = (op: string) => (existsSync(counter) ? (JSON.parse(readFileSync(counter, "utf8"))[op] ?? 0) : 0)

    const store = globalThis as unknown as Record<symbol, unknown>
    const sym = Symbol.for(DEFAULT_CONNECTOR_TOKEN_SYMBOL)
    const previousBridge = store[sym]
    let refreshes = 0
    store[sym] = async (_kind: string, options: { forceRefresh?: boolean } = {}) => {
      if (options.forceRefresh) refreshes += 1
      return { accessToken: `tok-${refreshes}`, token: `tok-${refreshes}`, email: "work@example.test" }
    }

    try {
      const world = await createWorld({
        binaryPath: script,
        account: { mode: "broker", enabledServices: ["gmail"] },
        env: { TEST_MODE: "reqid" },
      })
      try {
        const plan1 = (await world.call("plan_send_mail", { to: ["ana.silva@example.test"], subject: "Hello", body: "Once" })) as { planId: string }
        await expect(world.call("send_mail", { planId: plan1.planId }, false)).rejects.toMatchObject({ code: "UNAVAILABLE" })
        expect(countOf("gmail.send_message")).toBe(1)
        expect(refreshes).toBe(0)

        // Read operation retries once on genuine 401 and succeeds.
        const labels = (await world.call("read", { operation: "gmail.list_labels", input: {} })) as { data?: unknown }
        expect(countOf("gmail.list_labels")).toBe(2)
        expect(refreshes).toBe(1)
        expect(labels.data).toEqual({ labels: [{ id: "INBOX", name: "Inbox" }] })
      } finally {
        await world.close()
      }

      // Even a genuine 401 on a non-read mutation must NOT retry.
      rmSync(counter, { force: true })
      const world401 = await createWorld({
        binaryPath: script,
        account: { mode: "broker", enabledServices: ["gmail"] },
        env: { TEST_MODE: "401" },
      })
      try {
        const plan2 = (await world401.call("plan_send_mail", { to: ["ana.silva@example.test"], subject: "Hello", body: "Once" })) as { planId: string }
        await expect(world401.call("send_mail", { planId: plan2.planId }, false)).rejects.toMatchObject({ code: "NEEDS_SIGN_IN" })
        expect(countOf("gmail.send_message")).toBe(1)
        expect(refreshes).toBe(1)
      } finally {
        await world401.close()
      }
    } finally {
      if (previousBridge === undefined) delete store[sym]
      else store[sym] = previousBridge
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
