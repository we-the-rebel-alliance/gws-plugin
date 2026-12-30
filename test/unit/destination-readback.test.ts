import { createHash, randomUUID } from "node:crypto"
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeEach, describe, expect, it } from "vitest"
import { register } from "@we-the-rebel-alliance/plugin-contract/register"
import { createHandlers } from "../../src/handlers/index.js"
import { manifest, packageVersion } from "../../src/manifest.js"
import { loadConfig } from "../../src/provider/domain/config.js"
import { Runtime } from "../../src/provider/index.js"
import { installFakeGwscli } from "../support/fake.js"
import { grantLedger, registerHost } from "../support/register-host.js"

/**
 * Destination readback: each preview is compared with the exact command that reaches its synthetic destination, and the
 * destination state is read independently after decline, fresh approval, replay and restart. The provider is the
 * synthetic fake gwscli; every account, file, address and token is invented.
 */

const fake = installFakeGwscli()
const scratch = mkdtempSync(join(tmpdir(), "gws-destination-"))
const logPath = join(fake.directory, "destination-calls.jsonl")
const statePath = join(fake.directory, "destination-state.jsonl")
const ALLOW = [{ action: "*", resource: "*", effect: "allow" as const }]
const TOKENS = { work: "synthetic-work-destination-token", personal: "synthetic-personal-destination-token" } as const
const SERVICES = ["gmail", "calendar", "chat", "drive", "docs", "sheets", "slides", "tasks", "people"]
const tagOf = (token: string) => createHash("sha256").update(token).digest("hex").slice(0, 12)

interface Effect {
  operation: string
  tokenTag?: string | null
  flags?: Record<string, unknown>
  argv?: string[]
}

function effects(): Effect[] {
  if (!existsSync(statePath)) return []
  const text = readFileSync(statePath, "utf8").trim()
  return text === "" ? [] : text.split("\n").map((line) => JSON.parse(line) as Effect)
}

async function world(options: { journalPath?: string; readRoots?: string[]; writeRoots?: string[]; decline?: string[] } = {}) {
  const declined = new Set(options.decline ?? [])
  const journalPath = options.journalPath ?? join(scratch, `journal-${randomUUID()}.sqlite`)
  const config = loadConfig(
    {
      accounts: {
        work: {
          mode: "access_token",
          enabledServices: SERVICES,
          tokenEnv: "GWS_DEST_WORK",
          domains: ["example.test"],
        },
        personal: {
          mode: "access_token",
          enabledServices: ["gmail"],
          tokenEnv: "GWS_DEST_PERSONAL",
          domains: ["example.test"],
        },
      },
      binary: { path: fake.binary },
      audit: { enabled: false },
      execution: {
        allowedReadRoots: options.readRoots ?? [scratch],
        allowedWriteRoots: options.writeRoots ?? [scratch],
      },
    },
    {},
  )
  const runtime = await Runtime.create(config, {
    pluginVersion: packageVersion,
    projectDirectory: "/home/example/project",
    env: {
      GWS_DEST_WORK: TOKENS.work,
      GWS_DEST_PERSONAL: TOKENS.personal,
      FAKE_GWSCLI_LOG: logPath,
      FAKE_GWSCLI_STATE: statePath,
    },
    approval: async () => "ALLOW_ONCE",
  })
  const handlers = createHandlers({
    runtime,
    manifest,
    version: packageVersion,
    state: { hostVersion: "2.6.7", accountProblems: [] },
    revokeAccount: async () => undefined,
  })
  const host = registerHost({
    permissions: ALLOW,
    permissionAssert: async (input) => {
      const action = (input as { action?: string }).action ?? ""
      if (declined.has(action)) throw new Error("the person declined this change")
    },
  })
  const ledger = grantLedger()
  const registration = await register(host.context, manifest, handlers, {
    execution: { path: journalPath },
    telemetry: { path: join(scratch, `events-${randomUUID()}.jsonl`), version: packageVersion },
    grant: { keys: { keys: {} }, audience: "@we-the-rebel-alliance/gws-plugin", store: ledger.store },
  })
  return {
    host,
    journalPath,
    decline(action: string) {
      declined.add(action)
    },
    allow(action: string) {
      declined.delete(action)
    },
    preview: async (method: string, input: Record<string, unknown>) =>
      (await host.call(method, { input: { account: "work", ...input }, consumer: "consumer:test" })) as {
        planId: string
        method: string
        output: Record<string, unknown>
        changes: string[]
        reaches?: { id: string; label?: string }[]
      },
    commit: async (method: string, planId: string) =>
      (await host.call(method, { input: { planId }, consumer: "consumer:test" })) as {
        output: Record<string, unknown>
        trust: string
      },
    async close() {
      await registration.dispose()
      await runtime.close()
    },
  }
}

beforeEach(() => {
  rmSync(logPath, { force: true })
  rmSync(statePath, { force: true })
  for (const name of ["declined-export.txt", "approved-export.txt", "replay-export.txt"]) rmSync(join(scratch, name), { force: true })
})

afterAll(() => {
  fake.cleanup()
  rmSync(scratch, { recursive: true, force: true })
})

describe("preview compared with synthetic destination state", () => {
  it("Gmail thread reply reaches the previewed recipient once after decline, fresh approval, replay and restart", async () => {
    const declined = await world({ decline: ["gws.reply_mail"] })
    let planId = ""
    let committed: { output: Record<string, unknown>; trust: string } | undefined
    let preview: Awaited<ReturnType<typeof declined.preview>>
    try {
      preview = await declined.preview("plan_reply_mail", { threadId: "thread-example", body: "Thank you." })
      expect(preview.output).toMatchObject({
        threadId: "thread-example",
        subject: "Re: Quarterly plan",
        to: ["ana.silva@example.test"],
        body: "Thank you.",
      })
      expect(preview.reaches?.map((entry) => entry.id)).toEqual(["ana.silva@example.test"])
      expect(preview.changes.join(" ")).toContain("To: ana.silva@example.test")
      await expect(declined.commit("reply_mail", preview.planId)).rejects.toMatchObject({ code: "PERMISSION_DENIED" })
      expect(effects()).toEqual([])

      declined.allow("gws.reply_mail")
      const fresh = await declined.preview("plan_reply_mail", { threadId: "thread-example", body: "Thank you." })
      expect(fresh.planId).not.toBe(preview.planId)
      committed = await declined.commit("reply_mail", fresh.planId)
      expect(committed.output).toMatchObject(preview.output)
      const sent = effects()
      expect(sent).toHaveLength(1)
      expect(sent[0]).toMatchObject({
        operation: "gmail.reply",
        tokenTag: tagOf(TOKENS.work),
        flags: { messageId: "message-thread-example", to: "ana.silva@example.test", body: "Thank you." },
      })
      expect([sent[0]?.flags?.["to"]].flat()).toEqual(preview.reaches?.map((entry) => entry.id))

      await expect(declined.commit("reply_mail", fresh.planId)).resolves.toEqual(committed)
      expect(effects()).toHaveLength(1)
      planId = fresh.planId
    } finally {
      await declined.close()
    }

    const restarted = await world({ journalPath: declined.journalPath })
    try {
      await expect(restarted.commit("reply_mail", planId)).resolves.toEqual(committed)
      expect(effects()).toHaveLength(1)
      expect(effects()[0]).toMatchObject({ operation: "gmail.reply", tokenTag: tagOf(TOKENS.work) })
    } finally {
      await restarted.close()
    }
  })

  it("Calendar event attachments are previewed and committed to the same attachment set through the generic entrypoint", async () => {
    const attachment = join(scratch, "example-brief.pdf")
    writeFileSync(attachment, "synthetic attachment bytes")
    const declined = await world({ decline: ["gws.commit_send"], readRoots: [scratch] })
    const input = {
      eventId: "evt-7f3c9a",
      addedAttachments: [attachment],
      removedAttachmentFileUrls: ["https://drive.google.com/file/d/example-old/view"],
      addedAttendeeEmails: ["new.guest@example.test"],
    }
    let planId = ""
    let committed: { output: Record<string, unknown>; trust: string } | undefined
    let preview: Awaited<ReturnType<typeof declined.preview>>
    try {
      preview = await declined.preview("plan_send", { operation: "calendar.update_event", input })
      expect(preview.changes.join(" ")).toContain(`Add attachment(s) ${attachment} to the event.`)
      expect(preview.changes.join(" ")).toContain("Remove attachment(s) https://drive.google.com/file/d/example-old/view from the event.")
      expect(preview.reaches).toContainEqual({ id: "new.guest@example.test" })
      expect((preview.output["preview"] as { args: string[] }).args).toContain(`--addedAttachments=${attachment}`)
      await expect(declined.commit("commit_send", preview.planId)).rejects.toMatchObject({ code: "PERMISSION_DENIED" })
      expect(effects()).toEqual([])

      declined.allow("gws.commit_send")
      const fresh = await declined.preview("plan_send", { operation: "calendar.update_event", input })
      committed = await declined.commit("commit_send", fresh.planId)
      const updated = effects()
      expect(updated).toHaveLength(1)
      expect(updated[0]).toMatchObject({
        operation: "calendar.update_event",
        tokenTag: tagOf(TOKENS.work),
        flags: {
          eventId: "evt-7f3c9a",
          addedAttachments: attachment,
          removedAttachmentFileUrls: "https://drive.google.com/file/d/example-old/view",
          addedAttendeeEmails: "new.guest@example.test",
        },
      })
      await expect(declined.commit("commit_send", fresh.planId)).resolves.toEqual(committed)
      expect(effects()).toHaveLength(1)
      planId = fresh.planId
    } finally {
      await declined.close()
    }

    const restarted = await world({ journalPath: declined.journalPath, readRoots: [scratch] })
    try {
      await expect(restarted.commit("commit_send", planId)).resolves.toEqual(committed)
      expect(effects()).toHaveLength(1)
    } finally {
      await restarted.close()
    }
  })

  it("restricted Drive share commits exactly the previewed audience and role once", async () => {
    const declined = await world({ decline: ["gws.drive_share"] })
    const input = { fileId: "example-file-id", role: "reader", emailAddress: "recipient@example.test" }
    let planId = ""
    let committed: { output: Record<string, unknown>; trust: string } | undefined
    try {
      const preview = await declined.preview("plan_drive_share", input)
      expect(preview.changes.join(" ")).toContain("Share the Drive file example-file-id with recipient@example.test as reader.")
      expect(preview.reaches).toEqual([{ id: "recipient@example.test" }])
      expect(JSON.stringify(preview.output)).not.toContain("anyoneWithLink")
      await expect(declined.commit("drive_share", preview.planId)).rejects.toMatchObject({ code: "PERMISSION_DENIED" })
      expect(effects()).toEqual([])

      declined.allow("gws.drive_share")
      const fresh = await declined.preview("plan_drive_share", input)
      committed = await declined.commit("drive_share", fresh.planId)
      const shared = effects()
      expect(shared).toHaveLength(1)
      expect(shared[0]).toMatchObject({
        operation: "drive.share_file",
        tokenTag: tagOf(TOKENS.work),
        flags: { fileId: "example-file-id", role: "reader", emailAddress: "recipient@example.test" },
      })
      await expect(declined.commit("drive_share", fresh.planId)).resolves.toEqual(committed)
      expect(effects()).toHaveLength(1)
      planId = fresh.planId
    } finally {
      await declined.close()
    }

    const restarted = await world({ journalPath: declined.journalPath })
    try {
      await expect(restarted.commit("drive_share", planId)).resolves.toEqual(committed)
      expect(effects()).toHaveLength(1)
    } finally {
      await restarted.close()
    }
  })

  it("Docs update and Sheet append commit the previewed request and rows once each", async () => {
    const declined = await world({ decline: ["gws.docs_update", "gws.sheets_append"] })
    const request = JSON.stringify({ insertText: { text: "Hello from the preview.", location: { index: 1 } } })
    const rows = ["one,two", "three,four"]
    let docsPlanId = ""
    let sheetsPlanId = ""
    let docsCommitted: { output: Record<string, unknown>; trust: string } | undefined
    let sheetsCommitted: { output: Record<string, unknown>; trust: string } | undefined
    try {
      const docsPreview = await declined.preview("plan_docs_update", { documentId: "document-example", requests: [request] })
      expect(docsPreview.changes.join(" ")).toContain('insertText "Hello from the preview."')
      await expect(declined.commit("docs_update", docsPreview.planId)).rejects.toMatchObject({ code: "PERMISSION_DENIED" })
      const sheetsPreview = await declined.preview("plan_sheets_append", {
        spreadsheetId: "sheet-example",
        range: "Sheet1!A1",
        values: rows,
      })
      expect(sheetsPreview.changes.join(" ")).toContain("one,two")
      expect(sheetsPreview.changes.join(" ")).toContain("three,four")
      expect(sheetsPreview.changes.join(" ")).toContain("Sheet1!A1")
      await expect(declined.commit("sheets_append", sheetsPreview.planId)).rejects.toMatchObject({ code: "PERMISSION_DENIED" })
      expect(effects()).toEqual([])

      declined.allow("gws.docs_update")
      declined.allow("gws.sheets_append")
      const freshDocs = await declined.preview("plan_docs_update", { documentId: "document-example", requests: [request] })
      docsCommitted = await declined.commit("docs_update", freshDocs.planId)
      const freshSheets = await declined.preview("plan_sheets_append", {
        spreadsheetId: "sheet-example",
        range: "Sheet1!A1",
        values: rows,
      })
      sheetsCommitted = await declined.commit("sheets_append", freshSheets.planId)
      const state = effects()
      expect(state).toHaveLength(2)
      expect(state.find((entry) => entry.operation === "docs.update_doc")).toMatchObject({
        tokenTag: tagOf(TOKENS.work),
        flags: { documentId: "document-example", requests: request },
      })
      expect(state.find((entry) => entry.operation === "sheets.append_values")).toMatchObject({
        tokenTag: tagOf(TOKENS.work),
        flags: { spreadsheetId: "sheet-example", range: "Sheet1!A1", values: rows },
      })
      await expect(declined.commit("docs_update", freshDocs.planId)).resolves.toEqual(docsCommitted)
      await expect(declined.commit("sheets_append", freshSheets.planId)).resolves.toEqual(sheetsCommitted)
      expect(effects()).toHaveLength(2)
      docsPlanId = freshDocs.planId
      sheetsPlanId = freshSheets.planId
    } finally {
      await declined.close()
    }

    const restarted = await world({ journalPath: declined.journalPath })
    try {
      await expect(restarted.commit("docs_update", docsPlanId)).resolves.toEqual(docsCommitted)
      await expect(restarted.commit("sheets_append", sheetsPlanId)).resolves.toEqual(sheetsCommitted)
      expect(effects()).toHaveLength(2)
    } finally {
      await restarted.close()
    }
  })

  it("local file export writes the previewed destination once with a verifiable hash and leaves declined files absent", async () => {
    const declinedDestination = join(scratch, "declined-export.txt")
    const destination = join(scratch, "approved-export.txt")
    const declined = await world({ decline: ["gws.commit_export"] })
    let planId = ""
    let committed: { output: Record<string, unknown>; trust: string } | undefined
    try {
      const preview = await declined.preview("plan_export", {
        operation: "drive.download_file_content",
        input: { fileId: "file-example", destinationPath: declinedDestination },
      })
      expect(preview.changes.join(" ")).toContain(`Write ${declinedDestination}`)
      expect((preview.output["preview"] as { destinationPath?: string }).destinationPath).toBe(declinedDestination)
      expect(existsSync(declinedDestination)).toBe(false)
      await expect(declined.commit("commit_export", preview.planId)).rejects.toMatchObject({ code: "PERMISSION_DENIED" })
      expect(existsSync(declinedDestination)).toBe(false)
      expect(effects()).toEqual([])

      declined.allow("gws.commit_export")
      const fresh = await declined.preview("plan_export", {
        operation: "drive.download_file_content",
        input: { fileId: "file-example", destinationPath: destination },
      })
      expect(fresh.changes.join(" ")).toContain(`Write ${destination}`)
      expect(existsSync(destination)).toBe(false)
      committed = await declined.commit("commit_export", fresh.planId)
      const written = readFileSync(destination, "utf8")
      expect(written).toBe("synthetic export for file-example\n")
      const expectedSha = createHash("sha256").update(written).digest("hex")
      expect(committed.output["file"]).toEqual({
        path: destination,
        bytes: statSync(destination).size,
        sha256: expectedSha,
      })
      expect((fresh.output["preview"] as { destinationPath?: string }).destinationPath).toBe(destination)
      expect(effects()).toHaveLength(1)
      expect(effects()[0]).toMatchObject({
        operation: "drive.download_file_content",
        tokenTag: tagOf(TOKENS.work),
        flags: { fileId: "file-example", destinationPath: destination },
      })
      const beforeReplay = statSync(destination).mtimeMs
      await expect(declined.commit("commit_export", fresh.planId)).resolves.toEqual(committed)
      expect(effects()).toHaveLength(1)
      expect(readFileSync(destination, "utf8")).toBe(written)
      expect(statSync(destination).mtimeMs).toBe(beforeReplay)
      planId = fresh.planId
    } finally {
      await declined.close()
    }

    const restarted = await world({ journalPath: declined.journalPath })
    try {
      await expect(restarted.commit("commit_export", planId)).resolves.toEqual(committed)
      expect(effects()).toHaveLength(1)
      expect(readFileSync(destination, "utf8")).toBe("synthetic export for file-example\n")
    } finally {
      await restarted.close()
    }
  })
})
