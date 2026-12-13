import { describe, expect, it, vi } from "vitest"
import type { MethodCall } from "@we-the-rebel-alliance/plugin-contract/register"
import { gmailAttentionHandler } from "../../src/handlers/gmail-attention.js"
import { GwsError } from "../../src/provider/domain/errors.js"
import { GMAIL_ATTENTION_QUERY, gmailAttention } from "../../src/provider/sources/gmail-attention.js"

/**
 * The attention feed: the unread inbox mail that asks the person, one item per thread, with the sender, the thread id
 * and Gmail's permalink. Every Google answer here is fake; the point of the file is that no body is read or answered.
 */

const ctx = { sessionId: "session", agentId: "build", signal: new AbortController().signal }
const NOW = Date.parse("2026-11-20T09:00:00.000Z")

const message = (id: string, threadId: string, at: string, extra: { from?: string; subject?: string } = {}) => ({
  id,
  threadId,
  internalDate: String(Date.parse(at)),
  labelIds: ["INBOX", "UNREAD"],
  payload: {
    headers: [
      ...(extra.from === undefined ? [] : [{ name: "From", value: extra.from }]),
      ...(extra.subject === undefined ? [] : [{ name: "Subject", value: extra.subject }]),
    ],
  },
})

/** A Gmail that lists the given messages newest first and answers each one's metadata. */
function gmail(messages: ReturnType<typeof message>[], deleted: string[] = []) {
  const calls: Array<{ operation: string; params?: Record<string, unknown>; fields?: string }> = []
  return {
    calls,
    read: async (input: { operation: string; params?: Record<string, unknown>; fields?: string }) => {
      calls.push(input)
      if (input.operation === "gmail.users.messages.list") {
        return { data: { messages: messages.map((entry) => ({ id: entry.id, threadId: entry.threadId })) } }
      }
      if (input.operation === "gmail.users.messages.get") {
        const id = input.params?.["id"]
        if (deleted.includes(String(id))) {
          throw new GwsError("GWS_API_ERROR", "Requested entity was not found", { status: 404 })
        }
        const found = messages.find((entry) => entry.id === id)
        if (found === undefined) throw new Error(`no message ${String(id)}`)
        return { data: found }
      }
      throw new Error(`unexpected operation ${input.operation}`)
    },
  }
}

const call = (overrides: Partial<MethodCall> = {}): MethodCall =>
  ({
    sessionID: "session",
    agent: "build",
    messageID: "message",
    id: "call",
    signal: new AbortController().signal,
    progress: async () => undefined,
    account: "work",
    door: "tool",
    traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
    bus: { name: "gws", emit: async () => ({ ok: true }) as const },
    unguardedAgents: async () => ({ ok: true, agents: [] }) as const,
    ...overrides,
  }) as MethodCall

describe("the attention feed", () => {
  it("reads one search of the unread inbox, then metadata only, one item per thread", async () => {
    const box = gmail([
      message("m3", "t2", "2026-11-20T08:20:00.000Z", { from: '"Sam Reed" <sam@example.test>', subject: "Invoice" }),
      // The same thread appears twice: the newer message names the thread.
      message("m2", "t1", "2026-11-20T08:10:00.000Z", { from: "Ana Silva <ana@example.test>", subject: "Quarterly plan" }),
      message("m1", "t1", "2026-11-20T08:00:00.000Z", { from: "Ana Silva <ana@example.test>", subject: "Quarterly plan" }),
    ])
    const answer = await gmailAttention(box as never, () => NOW)("work", ctx)
    expect(answer).toEqual({
      at: "2026-11-20T09:00:00.000Z",
      data: {
        unread: null,
        items: [
          {
            id: "t2",
            url: "https://mail.google.com/mail/u/0/#all/t2",
            title: "Invoice",
            from: "Sam Reed",
            at: "2026-11-20T08:20:00.000Z",
          },
          {
            id: "t1",
            url: "https://mail.google.com/mail/u/0/#all/t1",
            title: "Quarterly plan",
            from: "Ana Silva",
            at: "2026-11-20T08:10:00.000Z",
          },
        ],
      },
    })
    const list = box.calls.find((entry) => entry.operation === "gmail.users.messages.list")
    expect(list?.params).toMatchObject({ userId: "me", q: GMAIL_ATTENTION_QUERY, maxResults: 30 })
    expect(list?.fields).toBe("messages(id,threadId),nextPageToken")
    const gets = box.calls.filter((entry) => entry.operation === "gmail.users.messages.get")
    expect(gets.map((entry) => entry.params?.["id"])).toEqual(["m3", "m2"])
    for (const get of gets) {
      // Metadata, and a field mask over the headers: no body and no snippet leaves Google.
      expect(get.params).toMatchObject({ userId: "me", format: "metadata" })
      expect(get.fields).toBe("id,threadId,internalDate,payload(headers(name,value))")
    }
    expect(JSON.stringify(answer)).not.toContain("snippet")
  })

  it("names an unreadable sender and subject without inventing one, and skips a message deleted since the list", async () => {
    const box = gmail(
      [
        message("m1", "t1", "2026-11-20T08:10:00.000Z"),
        message("m2", "t2", "2026-11-20T08:00:00.000Z", { from: "Sam <sam@example.test>", subject: "S" }),
      ],
      ["m2"],
    )
    const answer = await gmailAttention(box as never, () => NOW)("work", ctx)
    expect(answer.data.items).toEqual([
      { id: "t1", url: "https://mail.google.com/mail/u/0/#all/t1", title: "(no subject)", at: "2026-11-20T08:10:00.000Z" },
    ])
  })

  it("cuts a long sender and subject to the snapshot's limits without splitting a character", async () => {
    const long = `${"ä".repeat(80)} <sam@example.test>`
    const box = gmail([message("m1", "t1", "2026-11-20T08:00:00.000Z", { from: long, subject: "s".repeat(200) })])
    const item = (await gmailAttention(box as never, () => NOW)("work", ctx)).data.items[0]!
    expect(Array.from(item.from ?? "")).toHaveLength(60)
    expect(item.from?.endsWith("…")).toBe(true)
    // A message is listed once even when its From header names several people.
    expect(item.from).not.toContain("@")
    expect(item.title).toHaveLength(120)
    expect(item.title.endsWith("…")).toBe(true)
  })

  it("answers the snapshot envelope, marked untrusted, with the read time as asOf", async () => {
    const box = gmail([message("m1", "t1", "2026-11-20T08:00:00.000Z", { from: "Sam <sam@example.test>", subject: "Hello" })])
    const handler = gmailAttentionHandler({ read: box.read } as never)
    const answer = (await handler.run({ source: "gmail-attention" }, call())) as Record<string, unknown>
    expect(answer).toMatchObject({ trust: "untrusted" })
    expect(Number.isFinite(Date.parse(String(answer["asOf"])))).toBe(true)
    expect(answer["data"]).toEqual({
      unread: null,
      items: [{ id: "t1", url: "https://mail.google.com/mail/u/0/#all/t1", title: "Hello", from: "Sam", at: "2026-11-20T08:00:00.000Z" }],
    })
  })

  it("passes a non-404 failure through as the read's failure", async () => {
    const box = {
      read: vi.fn(async (input: { operation: string }) => {
        if (input.operation === "gmail.users.messages.list") return { data: { messages: [{ id: "m1", threadId: "t1" }] } }
        throw new Error("BOOM")
      }),
    }
    await expect(gmailAttention(box as never, () => NOW)("work", ctx)).rejects.toThrow("BOOM")
  })
})
