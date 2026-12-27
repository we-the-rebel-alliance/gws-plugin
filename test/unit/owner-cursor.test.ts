import { describe, expect, it } from "vitest"
import { encodeBoundCursor } from "@we-the-rebel-alliance/plugin-contract/cursor"
import { calendarEvents } from "../../src/provider/sources/calendar-events.js"
import { chatEvents } from "../../src/provider/sources/chat-events.js"
import { driveEvents } from "../../src/provider/sources/drive-events.js"
import { gmailEvents } from "../../src/provider/sources/gmail-events.js"
import { CALENDAR_RSVP, TypedRunner } from "../../src/provider/actions.js"
import { Operations } from "../../src/provider/operations.js"
import { archiveMail, replyMail } from "../../src/provider/mail.js"
import { gmailAttention } from "../../src/provider/sources/gmail-attention.js"
import { threadFacts } from "../../src/provider/domain/gmail.js"
import { Accounts } from "../../src/provider/accounts.js"
import { loadConfig } from "../../src/provider/domain/config.js"
import { GwsError } from "../../src/provider/errors.js"
import { throwRefusal } from "../../src/handlers/errors.js"
import { createHash } from "node:crypto"
import type { CommitCategory } from "../../src/provider/domain/types.js"

const NOW = Date.parse("2026-12-27T12:00:00.000Z")
const SINCE = NOW - 24 * 60 * 60 * 1000
const ctx = { sessionId: "session-owner", agentId: "agent-owner" }

function ownerMap(initial: Record<string, string>) {
  const map = new Map<string, string>(Object.entries(initial))
  return {
    map,
    async ownerOf(account: string) {
      const email = map.get(account)
      return email === undefined ? undefined : { id: `mailto:${email}`, label: email }
    },
  }
}

function makeRuntime(
  owners: ReturnType<typeof ownerMap>,
  answers: (account: string, operation: string, input: Record<string, unknown>) => Record<string, unknown>,
) {
  return {
    ownerOf: owners.ownerOf,
    async read(account: string, input: { operation: string; input?: Record<string, unknown> }) {
      return {
        ok: true as const,
        account,
        operation: input.operation,
        service: input.operation.split(".")[0] ?? "",
        data: answers(account, input.operation, input.input ?? {}),
        trust: "untrusted" as const,
      }
    },
    async plan(account: string, category: CommitCategory, request: { operation: string; input?: Record<string, unknown> }) {
      const owner = await owners.ownerOf(account)
      return {
        method: `commit_${category}`,
        output: { operation: request.operation, service: "gmail", category, preview: { command: "gwscli", args: [] } },
        reaches: [{ id: "peer@example.test" }],
        changes: [`Planned ${request.operation}`],
        cost: "free",
        trust: "untrusted" as const,
        private: {
          account,
          operation: request.operation,
          service: "gmail",
          category,
          input: request.input ?? {},
          overwrite: false,
          files: [],
          ...(owner === undefined ? {} : { ownerId: owner.id }),
        },
      }
    },
    async commit(_account: string, category: CommitCategory) {
      return { ok: true as const, category, operation: "gmail.reply", service: "gmail", result: { ok: true }, trust: "untrusted" as const }
    },
  }
}

describe("Provider-issued owner.id, cross-account isolation, and owner-swap refusal", () => {
  it("emits mailto owner.id across all four event feeds and refuses cursors after owner swap", async () => {
    const owners = ownerMap({ work: "alice@example.test", personal: "alice-personal@example.test" })
    const runtime = makeRuntime(owners, (account, op) => {
      if (op === "gmail.search_threads") {
        return {
          threads: [
            {
              id: `thread-${account}`,
              messages: [
                {
                  id: `msg-${account}`,
                  internalDate: String(NOW - 10_000),
                  labelIds: ["INBOX"],
                  payload: {
                    headers: [
                      { name: "From", value: "sam@example.test" },
                      { name: "Subject", value: "Same subject" },
                    ],
                  },
                },
              ],
            },
          ],
        }
      }
      if (op === "calendar.list_calendars") return { items: [{ id: "primary", primary: true, timeZone: "UTC" }] }
      if (op === "calendar.list_events") return { items: [{ id: `evt-${account}`, summary: "Same subject", start: { dateTime: new Date(NOW + 3_600_000).toISOString() }, end: { dateTime: new Date(NOW + 7_200_000).toISOString() } }] }
      if (op === "chat.search_conversations") return { conversations: [{ name: `spaces/${account}` }] }
      if (op === "chat.list_messages") return { messages: [{ id: `chat-${account}`, text: "Same subject", createTime: new Date(NOW - 10_000).toISOString() }] }
      if (op === "drive.search_files") return { files: [{ id: `file-${account}`, name: "Same subject", modifiedTime: new Date(NOW - 10_000).toISOString() }] }
      return {}
    })

    const g1 = await gmailEvents(runtime, "work", { source: "gmail", since: SINCE, limit: 10 }, ctx, NOW)
    const g2 = await gmailEvents(runtime, "personal", { source: "gmail", since: SINCE, limit: 10 }, ctx, NOW)
    expect(g1.owner).toEqual({ id: "mailto:alice@example.test", label: "alice@example.test" })
    expect(g2.owner).toEqual({ id: "mailto:alice-personal@example.test", label: "alice-personal@example.test" })
    expect(g1.events[0]?.external_id).toBe("thread-work")
    expect(g2.events[0]?.external_id).toBe("thread-personal")

    // Cross-account cursor refused
    await expect(gmailEvents(runtime, "personal", { source: "gmail", cursor: g1.cursor, limit: 10 }, ctx, NOW)).rejects.toMatchObject({ code: "CURSOR_INVALID" })

    const c1 = await calendarEvents(runtime, "work", { source: "calendar", since: SINCE, limit: 10 }, ctx, NOW)
    const h1 = await chatEvents(runtime, "work", { source: "chat", since: SINCE, limit: 10 }, ctx, NOW)
    const d1 = await driveEvents(runtime, "work", { source: "drive", since: SINCE, limit: 10 }, ctx, NOW)
    expect(c1.owner).toEqual({ id: "mailto:alice@example.test", label: "alice@example.test" })
    expect(h1.owner).toEqual({ id: "mailto:alice@example.test", label: "alice@example.test" })
    expect(d1.owner).toEqual({ id: "mailto:alice@example.test", label: "alice@example.test" })

    // Swap owner under the same alias "work"
    owners.map.set("work", "carol@example.test")
    await expect(gmailEvents(runtime, "work", { source: "gmail", cursor: g1.cursor, limit: 10 }, ctx, NOW)).rejects.toMatchObject({ code: "CURSOR_INVALID" })
    await expect(calendarEvents(runtime, "work", { source: "calendar", cursor: c1.cursor, limit: 10 }, ctx, NOW)).rejects.toMatchObject({ code: "CURSOR_INVALID" })
    await expect(chatEvents(runtime, "work", { source: "chat", cursor: h1.cursor, limit: 10 }, ctx, NOW)).rejects.toMatchObject({ code: "CURSOR_INVALID" })
    await expect(driveEvents(runtime, "work", { source: "drive", cursor: d1.cursor, limit: 10 }, ctx, NOW)).rejects.toMatchObject({ code: "CURSOR_INVALID" })

    // Legacy cursor without owner hash `h` is also refused for verified mailto owners
    const q = createHash("sha256").update("-in:spam -in:trash -in:drafts -category:promotions -category:social").digest("hex").slice(0, 16)
    const legacy = encodeBoundCursor({ plugin: "gws", source: "gmail", account: "work" }, { q, a: SINCE, d: true })
    await expect(gmailEvents(runtime, "work", { source: "gmail", cursor: legacy, limit: 10 }, ctx, NOW)).rejects.toMatchObject({ code: "CURSOR_INVALID" })
  })

  it("refuses replyMail commit with ACCOUNT_MISMATCH if owner swaps after preview and rejects whitespace messageId", async () => {
    const owners = ownerMap({ work: "alice@example.test" })
    let messageId = "   "
    const runtime = makeRuntime(owners, (_account, op) => {
      if (op === "gmail.get_thread") {
        return {
          id: "thread-1",
          messages: [
            {
              id: messageId,
              internalDate: String(NOW - 10_000),
              labelIds: ["INBOX"],
              payload: {
                headers: [
                  { name: "From", value: "peer@example.test" },
                  { name: "Subject", value: "Hello" },
                ],
              },
            },
          ],
        }
      }
      return {}
    })

    const reply = replyMail(runtime)
    await expect(reply.plan("work", { threadId: "thread-1", body: "Hi" }, ctx)).rejects.toMatchObject({ code: "INPUT_INVALID" })

    messageId = "  msg-1  "
    const planned = await reply.plan("work", { threadId: "thread-1", body: "Hi" }, ctx)
    expect(planned.mail.messageId).toBe("msg-1")
    expect(planned.mail.ownerId).toBe("mailto:alice@example.test")

    // Swap owner before commit
    owners.map.set("work", "carol@example.test")
    await expect(reply.commit("work", planned, ctx)).rejects.toMatchObject({ code: "ACCOUNT_MISMATCH" })
  })

  it("trims whitespace thread ids in gmail_attention", async () => {
    const owners = ownerMap({ work: "alice@example.test" })
    const calls: string[] = []
    const runtime = makeRuntime(owners, (_account, op, input) => {
      calls.push(`${op}:${String(input["threadId"] ?? "")}`)
      if (op === "gmail.search_threads") return { threads: [{ id: "  ", threadId: "  t-1  " }] }
      if (op === "gmail.get_thread") {
        return {
          id: "t-1",
          messages: [
            {
              id: "m-1",
              internalDate: String(NOW - 5_000),
              labelIds: ["INBOX", "UNREAD"],
              payload: { headers: [{ name: "From", value: "sam@example.test" }, { name: "Subject", value: "Hi" }] },
            },
          ],
        }
      }
      return {}
    })
    const answer = await gmailAttention(runtime, () => NOW)("work", ctx)
    expect(calls).toContain("gmail.get_thread:t-1")
    expect(answer.data.items.map((item) => item.id)).toEqual(["t-1"])

    // threadFacts trims id/threadId identically
    const facts = threadFacts({
      id: "   ",
      threadId: "  t-1  ",
      messages: [{ id: "m-1", internalDate: String(NOW - 5_000), labelIds: ["INBOX"] }],
    })
    expect(facts?.id).toBe("t-1")
  })

  it("refuses archiveMail commit on owner swap and maps CURSOR_INVALID / ACCOUNT_MISMATCH directly", async () => {
    const owners = ownerMap({ work: "alice@example.test" })
    const runtime = makeRuntime(owners, (_account, op) => {
      if (op === "gmail.get_thread") {
        return {
          id: "thread-2",
          messages: [
            {
              id: "msg-2",
              internalDate: String(NOW - 10_000),
              labelIds: ["INBOX"],
              payload: { headers: [{ name: "From", value: "peer@example.test" }, { name: "Subject", value: "Archive" }] },
            },
          ],
        }
      }
      return {}
    })
    const archive = archiveMail(runtime)
    const planned = await archive.plan("work", { threadId: "thread-2" }, ctx)
    expect(planned.mail.ownerId).toBe("mailto:alice@example.test")
    owners.map.set("work", "carol@example.test")
    await expect(archive.commit("work", planned, ctx)).rejects.toMatchObject({ code: "ACCOUNT_MISMATCH" })

    expect(() => throwRefusal(new GwsError("CURSOR_INVALID", "bad cursor"), "events_list")).toThrow(expect.objectContaining({ refusal: expect.objectContaining({ code: "CURSOR_INVALID" }) }))
    expect(() => throwRefusal(new GwsError("ACCOUNT_MISMATCH", "owner changed"), "commit_send")).toThrow(expect.objectContaining({ refusal: expect.objectContaining({ code: "ACCOUNT_MISMATCH" }) }))
  })

  it("normalises mailto casing and handles broker fallback in Accounts.ownerOf", async () => {
    const config = loadConfig({
      accounts: {
        work: { mode: "interactive" },
        b: { mode: "broker" },
        s: { mode: "service_account", credentialsFileEnv: "GWS_TEST_SA_KEY", subject: "Admin@Example.Test" },
        t: { mode: "access_token", tokenEnv: "GWS_TEST_TOKEN" },
      },
      audit: { enabled: false },
    })
    const accounts = new Accounts({
      config,
      options: {
        env: {},
        connection: async (alias: string) =>
          alias === "work" || alias === "b"
            ? { connected: true, needsAuth: false, signIn: { access: "read", grantedScopes: [], email: "Alice@Example.Test" } }
            : { connected: false, needsAuth: false },
      },
      binary: "gwscli",
      version: "0.0.0",
      wait: async (work: (settled: AbortSignal) => Promise<unknown>, signal?: AbortSignal) => work(signal ?? new AbortController().signal),
      assertActive: () => undefined,
      binaryFor: async () => "gwscli",
    } as never)

    expect(await accounts.ownerOf("work", { sessionId: "s1" })).toEqual({ id: "mailto:alice@example.test", label: "alice@example.test" })
    expect(await accounts.ownerOf("b", { sessionId: "s1" })).toEqual({ id: "mailto:alice@example.test", label: "alice@example.test" })
    expect(await accounts.ownerOf("s", { sessionId: "s1" })).toEqual({ id: "mailto:admin@example.test", label: "admin@example.test" })
    expect(await accounts.ownerOf("t", { sessionId: "s1" })).toBeUndefined()
  })

  it("refuses malformed or oversized emails in Accounts.ownerOf", async () => {
    const oversized = `${"a".repeat(195)}@example.test`
    const emails = new Map<string, string>([
      ["space", "alice bob@example.test"],
      ["noat", "not-an-email"],
      ["long", oversized],
    ])
    const config = loadConfig({
      accounts: {
        space: { mode: "interactive" },
        noat: { mode: "interactive" },
        long: { mode: "interactive" },
      },
      audit: { enabled: false },
    })
    const accounts = new Accounts({
      config,
      options: {
        env: {},
        connection: async (alias: string) => ({
          connected: true,
          needsAuth: false,
          signIn: { access: "read", grantedScopes: [], email: emails.get(alias) },
        }),
      },
      binary: "gwscli",
      version: "0.0.0",
      wait: async (work: (settled: AbortSignal) => Promise<unknown>, signal?: AbortSignal) => work(signal ?? new AbortController().signal),
      assertActive: () => undefined,
      binaryFor: async () => "gwscli",
    } as never)

    expect(await accounts.ownerOf("space", { sessionId: "s1" })).toBeUndefined()
    expect(await accounts.ownerOf("noat", { sessionId: "s1" })).toBeUndefined()
    expect(await accounts.ownerOf("long", { sessionId: "s1" })).toBeUndefined()
  })

  it("binds ownerId in TypedRunner preview and refuses commit with ACCOUNT_MISMATCH on owner swap", async () => {
    const owners = ownerMap({ work: "alice@example.test" })
    let swapOnReplan = false
    let commits = 0
    const base = makeRuntime(owners, () => ({ id: "evt-1", organizer: { email: "org@example.test" } }))
    const runtime = {
      ...base,
      async plan(account: string, category: CommitCategory, request: { operation: string; input?: Record<string, unknown> }) {
        if (swapOnReplan) owners.map.set(account, "carol@example.test")
        return base.plan(account, category, request)
      },
      async commit(_account: string, category: CommitCategory) {
        commits += 1
        return { ok: true as const, category, operation: "calendar.respond_to_event", service: "calendar", result: { ok: true }, trust: "untrusted" as const }
      },
    }
    const runner = new TypedRunner(runtime)
    const preview = await runner.preview(CALENDAR_RSVP, "plan_calendar_rsvp", { eventId: "evt-1", responseStatus: "accepted" }, "work", ctx)
    expect(preview.action.ownerId).toBe("mailto:alice@example.test")

    // Swap owner before commit
    owners.map.set("work", "carol@example.test")
    await expect(runner.commit("work", preview, "plan_calendar_rsvp", ctx)).rejects.toMatchObject({ code: "ACCOUNT_MISMATCH" })
    expect(commits).toBe(0)

    // Micro-TOCTOU: owner matches before re-plan, then swaps during re-plan
    owners.map.set("work", "alice@example.test")
    swapOnReplan = true
    await expect(runner.commit("work", preview, "plan_calendar_rsvp", ctx)).rejects.toMatchObject({ code: "ACCOUNT_MISMATCH" })
    expect(commits).toBe(0)

    // Same owner passes
    owners.map.set("work", "alice@example.test")
    swapOnReplan = false
    await runner.commit("work", preview, "plan_calendar_rsvp", ctx)
    expect(commits).toBe(1)

    // Invalid stored ownerId is rejected with PLAN_INVALID
    await expect(
      runner.commit("work", { ...preview, action: { ...preview.action, ownerId: "not-a-mailto" } }, "plan_calendar_rsvp", ctx),
    ).rejects.toMatchObject({ code: "PLAN_INVALID" })
  })

  it("refuses Operations.commit directly with ACCOUNT_MISMATCH when owner swaps", async () => {
    const config = loadConfig({ accounts: { work: { mode: "interactive" } }, audit: { enabled: false } })
    let ownerEmail = "alice@example.test"
    const operations = new Operations({
      config,
      accounts: {
        ownerOf: async () => ({ id: `mailto:${ownerEmail}`, label: ownerEmail }),
      } as never,
      audit: { record: () => undefined } as never,
      options: { env: {}, pluginVersion: "0.0.0" },
      workDir: "/tmp",
      assertActive: () => undefined,
      requireBinary: () => "gwscli",
      binaryFor: async () => "gwscli",
      isVisible: () => true,
    })
    ownerEmail = "carol@example.test"
    await expect(
      operations.commit(
        "work",
        "write",
        {
          private: {
            account: "work",
            operation: "gmail.unlabel_thread",
            service: "gmail",
            category: "write",
            input: { threadId: "t-1", labelIds: ["INBOX"] },
            overwrite: false,
            files: [],
            ownerId: "mailto:alice@example.test",
          },
        },
        ctx,
      ),
    ).rejects.toMatchObject({ code: "ACCOUNT_MISMATCH" })
  })
})
