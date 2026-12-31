import { createHash, randomUUID } from "node:crypto"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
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
 * Every one of the 29 plan/commit methods that still needed positive replay evidence previews a valid plan, commits it,
 * replays the same plan, restarts over the same execution journal and replays again. Each operation changes the
 * independent synthetic destination state exactly once, and a replay never dispatches gwscli again.
 */

const fake = installFakeGwscli()
const scratch = mkdtempSync(join(tmpdir(), "gws-replay-restart-"))
const logPath = join(fake.directory, "replay-calls.jsonl")
const statePath = join(fake.directory, "replay-state.json")
const ALLOW = [{ action: "*", resource: "*", effect: "allow" as const }]
const ACCESS_VALUE = "synthetic-replay-restart-value"
const tagOf = (token: string) => createHash("sha256").update(token).digest("hex").slice(0, 12)
const SERVICES = ["gmail", "calendar", "chat", "drive", "docs", "sheets", "slides", "tasks", "people"]
const JOURNAL = join(scratch, "shared-journal.sqlite")

function stateText(): string | null {
  return existsSync(statePath) ? readFileSync(statePath, "utf8") : null
}

function calls(): { argv: string[] }[] {
  if (!existsSync(logPath)) return []
  const text = readFileSync(logPath, "utf8").trim()
  return text === "" ? [] : text.split("\n").map((line) => JSON.parse(line) as { argv: string[] })
}

function dispatchCount(operation: string): number {
  return calls().filter((call) => `${call.argv[0]}.${call.argv[1]}` === operation).length
}

async function world() {
  const config = loadConfig(
    {
      accounts: {
        work: {
          mode: "access_token",
          enabledServices: SERVICES,
          tokenEnv: "GWS_REPLAY_WORK",
          domains: ["example.test"],
        },
      },
      binary: { path: fake.binary },
      audit: { enabled: false },
      execution: { allowedReadRoots: [scratch], allowedWriteRoots: [scratch] },
    },
    {},
  )
  const runtime = await Runtime.create(config, {
    pluginVersion: packageVersion,
    projectDirectory: "/home/example/project",
    env: { GWS_REPLAY_WORK: ACCESS_VALUE, FAKE_GWSCLI_LOG: logPath, FAKE_GWSCLI_STATE: statePath },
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
    execution: { path: JOURNAL },
    telemetry: { path: join(scratch, `events-${randomUUID()}.jsonl`), version: packageVersion },
    grant: { keys: { keys: {} }, audience: "@we-the-rebel-alliance/gws-plugin", store: ledger.store },
  })
  return {
    host,
    plan: async (method: string, input: Record<string, unknown>) =>
      (await host.call(method, { input: { account: "work", ...input }, consumer: "consumer:test" })) as {
        planId: string
        method: string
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

interface Case {
  readonly planMethod: string
  readonly commitMethod: string
  readonly input: Record<string, unknown>
  readonly operation: string
}

const exportDestination = join(scratch, "replay-export.txt")
const CASES: readonly Case[] = [
  {
    planMethod: "plan_write",
    commitMethod: "commit_write",
    operation: "drive.create_file",
    input: { operation: "drive.create_file", input: { title: "Replay report" } },
  },
  {
    planMethod: "plan_send",
    commitMethod: "commit_send",
    operation: "gmail.send_message",
    input: { operation: "gmail.send_message", input: { to: ["ana.silva@example.test"], subject: "Replay", body: "Body." } },
  },
  {
    planMethod: "plan_share",
    commitMethod: "commit_share",
    operation: "drive.share_file",
    input: { operation: "drive.share_file", input: { fileId: "file-example", role: "reader", emailAddress: "ana.silva@example.test" } },
  },
  {
    planMethod: "plan_delete",
    commitMethod: "commit_delete",
    operation: "drive.trash_file",
    input: { operation: "drive.trash_file", input: { fileId: "file-example" } },
  },
  {
    planMethod: "plan_export",
    commitMethod: "commit_export",
    operation: "drive.download_file_content",
    input: { operation: "drive.download_file_content", input: { fileId: "file-example", destinationPath: exportDestination } },
  },
  { planMethod: "plan_reply_mail", commitMethod: "reply_mail", operation: "gmail.reply", input: { threadId: "thread-example", body: "Thank you." } },
  { planMethod: "plan_archive_mail", commitMethod: "archive_mail", operation: "gmail.unlabel_thread", input: { threadId: "thread-example" } },
  {
    planMethod: "plan_send_mail",
    commitMethod: "send_mail",
    operation: "gmail.send_message",
    input: { to: ["ana.silva@example.test"], subject: "Replay", body: "Body." },
  },
  { planMethod: "plan_forward_mail", commitMethod: "forward_mail", operation: "gmail.forward", input: { messageId: "message-example", to: ["ana.silva@example.test"] } },
  { planMethod: "plan_draft_mail", commitMethod: "draft_mail", operation: "gmail.create_draft", input: { to: ["ana.silva@example.test"], subject: "Draft", body: "Body." } },
  { planMethod: "plan_label_mail", commitMethod: "label_mail", operation: "gmail.label_thread", input: { threadId: "thread-example", labelIds: ["Label_1"] } },
  { planMethod: "plan_trash_mail", commitMethod: "trash_mail", operation: "gmail.trash_thread", input: { threadId: "thread-example" } },
  { planMethod: "plan_calendar_rsvp", commitMethod: "calendar_rsvp", operation: "calendar.respond_to_event", input: { eventId: "evt-7f3c9a", responseStatus: "accepted" } },
  {
    planMethod: "plan_calendar_propose_time",
    commitMethod: "calendar_propose_time",
    operation: "calendar.respond_to_event",
    input: { eventId: "evt-7f3c9a", startTime: "2026-12-29T10:00:00Z", endTime: "2026-12-29T10:30:00Z" },
  },
  {
    planMethod: "plan_calendar_event_create",
    commitMethod: "calendar_event_create",
    operation: "calendar.create_event",
    input: { summary: "Replay review", startTime: "2026-11-20T10:00:00Z", endTime: "2026-11-20T11:00:00Z" },
  },
  {
    planMethod: "plan_calendar_event_update",
    commitMethod: "calendar_event_update",
    operation: "calendar.update_event",
    input: { eventId: "evt-7f3c9a", summary: "Replay review, moved" },
  },
  { planMethod: "plan_calendar_event_delete", commitMethod: "calendar_event_delete", operation: "calendar.delete_event", input: { eventId: "evt-7f3c9a" } },
  { planMethod: "plan_chat_send", commitMethod: "chat_send", operation: "chat.send_message", input: { conversationId: "spaces/AAAA", messageText: "Replay message." } },
  { planMethod: "plan_chat_react", commitMethod: "chat_react", operation: "chat.add_reaction", input: { messageId: "spaces/AAAA/messages/msg-1", emoji: "👍" } },
  { planMethod: "plan_chat_mark_read", commitMethod: "chat_mark_read", operation: "chat.mark_as_read", input: { conversationIds: ["spaces/AAAA"] } },
  { planMethod: "plan_tasks_create", commitMethod: "tasks_create", operation: "tasks.create_task", input: { title: "Replay task" } },
  { planMethod: "plan_tasks_complete", commitMethod: "tasks_complete", operation: "tasks.complete_task", input: { taskId: "task-1" } },
  { planMethod: "plan_tasks_delete", commitMethod: "tasks_delete", operation: "tasks.delete_task", input: { taskId: "task-1" } },
  {
    planMethod: "plan_drive_share",
    commitMethod: "drive_share",
    operation: "drive.share_file",
    input: { fileId: "file-example", role: "reader", emailAddress: "ana.silva@example.test" },
  },
  {
    planMethod: "plan_drive_comment",
    commitMethod: "drive_comment",
    operation: "drive.add_comment_reply",
    input: { commentId: "comment-1", fileId: "file-example", replyContent: "Thank you." },
  },
  { planMethod: "plan_drive_trash", commitMethod: "drive_trash", operation: "drive.trash_file", input: { fileId: "file-other" } },
  {
    planMethod: "plan_docs_update",
    commitMethod: "docs_update",
    operation: "docs.update_doc",
    input: { documentId: "document-example", requests: ['[{"insertText":{"text":"Hi"}}]'] },
  },
  {
    planMethod: "plan_sheets_append",
    commitMethod: "sheets_append",
    operation: "sheets.append_values",
    input: { spreadsheetId: "sheet-example", range: "Sheet1!A1", values: ["one,two"] },
  },
  {
    planMethod: "plan_slides_update",
    commitMethod: "slides_update",
    operation: "slides.update_presentation",
    input: { presentationId: "presentation-example", requests: ['[{"createSlide":{}}]'] },
  },
]

beforeEach(() => {
  rmSync(logPath, { force: true })
  rmSync(statePath, { force: true })
  rmSync(JOURNAL, { force: true })
})

afterAll(() => {
  fake.cleanup()
  rmSync(scratch, { recursive: true, force: true })
})

describe("all 29 unproven replay-safe commit paths", () => {
  it("covers every commit method that still needed positive replay evidence", () => {
    const covered = CASES.map((entry) => entry.commitMethod).sort()
    const expected = Object.entries(manifest.methods)
      .filter(([name, item]) => item.commits !== undefined && name !== "commit_revoke" && !name.startsWith("mcp:"))
      .map(([name]) => name)
      .sort()
    expect(covered).toEqual(expected)
    expect(covered).toHaveLength(29)
  })

  it("commits each preview once, replays the same answer, restarts over the journal and replays without a second state change", async () => {
    const committed: {
      planId: string
      commitMethod: string
      operation: string
      answer: { output: Record<string, unknown>; trust: string }
    }[] = []
    let finalState = ""
    const first = await world()
    try {
      for (const entry of CASES) {
        const beforePreview = stateText()
        const preview = await first.plan(entry.planMethod, entry.input)
        expect(preview.method, entry.planMethod).toBe(entry.commitMethod)
        expect(typeof preview.planId, entry.planMethod).toBe("string")
        expect(stateText(), `${entry.planMethod} preview writes nothing`).toBe(beforePreview)

        const beforeCommit = stateText()
        const beforeDispatch = dispatchCount(entry.operation)
        const answer = await first.commit(entry.commitMethod, preview.planId)
        const afterCommit = stateText()
        expect(afterCommit, `${entry.commitMethod} commits destination state`).not.toBeNull()
        expect(afterCommit, `${entry.commitMethod} commits one state change`).not.toBe(beforeCommit)
        expect(dispatchCount(entry.operation), `${entry.commitMethod} dispatches once`).toBe(beforeDispatch + 1)
        const parsed = JSON.parse(afterCommit!)
        expect(Object.keys(parsed.accounts), `${entry.commitMethod} account isolation`).toEqual([tagOf(ACCESS_VALUE)])

        const replayed = await first.commit(entry.commitMethod, preview.planId)
        expect(replayed, `${entry.commitMethod} replay`).toEqual(answer)
        expect(stateText(), `${entry.commitMethod} replay adds no state change`).toBe(afterCommit)
        expect(dispatchCount(entry.operation), `${entry.commitMethod} replay dispatches nothing`).toBe(beforeDispatch + 1)
        committed.push({ planId: preview.planId, commitMethod: entry.commitMethod, operation: entry.operation, answer })
      }
      finalState = stateText() ?? ""
    } finally {
      await first.close()
    }
    expect(committed).toHaveLength(29)
    expect(finalState).not.toBe("")
    const finalAccounts = JSON.parse(finalState).accounts
    expect(Object.keys(finalAccounts)).toEqual([tagOf(ACCESS_VALUE)])
    expect(finalAccounts[tagOf(ACCESS_VALUE)]).toMatchObject({
      gmail: { threads: { "thread-example": { labels: ["UNREAD", "Label_1", "TRASH"] } } },
      calendar: { events: { "evt-created-1": { id: "evt-created-1" } }, deletions: [{ eventId: "evt-7f3c9a" }] },
      drive: { permissions: expect.arrayContaining([{ fileId: "file-example", role: "reader", emailAddress: "ana.silva@example.test" }]), exports: [{ fileId: "file-example" }] },
      docs: { documents: { "document-example": { documentId: "document-example" } } },
      sheets: { spreadsheets: { "sheet-example": { spreadsheetId: "sheet-example" } } },
      slides: { presentations: { "presentation-example": { presentationId: "presentation-example", slideCount: 2 } } },
      chat: { messages: [{ conversationId: "spaces/AAAA" }] },
      tasks: { tasks: { "task-1": { id: "task-1", deleted: true } } },
    })

    const finalDispatchCounts = new Map(CASES.map((entry) => [entry.operation, dispatchCount(entry.operation)]))
    const finalCallCount = calls().length
    const restarted = await world()
    try {
      for (const entry of committed) {
        const replayed = await restarted.commit(entry.commitMethod, entry.planId)
        expect(replayed, `${entry.commitMethod} restart replay`).toEqual(entry.answer)
        expect(stateText(), `${entry.commitMethod} restart replay adds no state change`).toBe(finalState)
        expect(dispatchCount(entry.operation), `${entry.commitMethod} restart replay dispatches nothing`).toBe(
          finalDispatchCounts.get(entry.operation),
        )
        expect(calls().length, `${entry.commitMethod} restart replay adds no call`).toBe(finalCallCount)
      }
      expect(stateText()).toBe(finalState)
    } finally {
      await restarted.close()
    }
  }, 120_000)
})
