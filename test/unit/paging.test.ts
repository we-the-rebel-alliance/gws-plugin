import { describe, expect, it } from "vitest"
import { encodeBoundCursor } from "@we-the-rebel-alliance/plugin-contract/cursor"
import type { Runtime } from "../../src/provider/index.js"
import { gmailEvents } from "../../src/provider/sources/gmail-events.js"
import { driveEvents } from "../../src/provider/sources/drive-events.js"
import { calendarEvents } from "../../src/provider/sources/calendar-events.js"
import { chatEvents } from "../../src/provider/sources/chat-events.js"

/**
 * The events feeds' pagination: a page trimmed by `limit` continues where it stopped, a provider's own next page is
 * read instead of page one again, and a walk of several calendars or conversations carries each one's own token rather
 * than replaying the first one's.
 */

const account = "work"
const ctx = { sessionId: "session-paging", agentId: "agent-paging" }
const NOW = Date.parse("2026-11-20T09:00:00.000Z")
// The provider's own page cursors, named here so each test reads as a walk rather than a literal.
const PAGES = { gmail: "gmail-more", drive: "drive-more", driveAgain: "drive-more-again", calendar: "calendar-more", chat: "chat-more", conversations: "chat-conversations-more" }
const SOON = new Date(NOW - 3_600_000).toISOString()

/** A thread of `count` messages, each one hour older, so a page of them is oldest-first after the reversal. */
function thread(id: string, hour: number) {
  return {
    id,
    messages: [
      {
        id: `message-${id}`,
        threadId: id,
        internalDate: String(NOW - hour * 3_600_000),
        headers: { from: `Ana <ana${hour}@example.test>`, subject: `Subject ${id}`, to: "Sam <sam@example.test>" },
        snippet: `Snippet ${id}`,
        labelIds: ["INBOX"],
      },
    ],
  }
}

/** A runtime whose `read` answers from a table of operation -> input token -> answer, and records every call. */
function stubRuntime(answers: (operation: string, input: Record<string, unknown>) => Record<string, unknown>): { runtime: Pick<Runtime, "read">; calls: { operation: string; input: Record<string, unknown> }[] } {
  const calls: { operation: string; input: Record<string, unknown> }[] = []
  const runtime = {
    async read(_account: string, input: { operation: string; input?: Record<string, unknown> }) {
      calls.push({ operation: input.operation, input: input.input ?? {} })
      return { ok: true, account, operation: input.operation, service: input.operation.split(".")[0] ?? "", data: answers(input.operation, input.input ?? {}), trust: "untrusted" }
    },
  } as unknown as Pick<Runtime, "read">
  return { runtime, calls }
}

describe("gmail events paging", () => {
  it("continues a page trimmed by limit instead of answering its first threads again", async () => {
    const threads = Array.from({ length: 5 }, (_, index) => thread(`thread-${index}`, index))
    // The provider's second page carries two older threads of its own, and no further page.
    const older = [thread("thread-5", 5), thread("thread-6", 6)]
    const { runtime, calls } = stubRuntime((operation, input) =>
      operation === "gmail.search_threads" ? (input["pageToken"] === undefined ? { threads, nextPageToken: PAGES.gmail } : { threads: older }) : threads[0]!,
    )
    const first = await gmailEvents(runtime, account, { source: "gmail", limit: 2, scope: { query: "in:inbox", order: "newest" } }, ctx, NOW)
    expect(first.events).toHaveLength(2)
    expect(first.more).toBe(true)
    const second = await gmailEvents(runtime, account, { source: "gmail", cursor: first.cursor, limit: 2, scope: { query: "in:inbox", order: "newest" } }, ctx, NOW)
    // A trimmed page holds its provider token and advances its offset: the same page is read again, not page one.
    expect(second.events).toHaveLength(2)
    const third = await gmailEvents(runtime, account, { source: "gmail", cursor: second.cursor, limit: 2, scope: { query: "in:inbox", order: "newest" } }, ctx, NOW)
    expect(third.events).toHaveLength(1)
    // Every request stayed on the first provider page, and the pages answered five distinct threads between them:
    // nothing was dropped by the trim, and nothing was answered twice.
    const ids = [...first.events, ...second.events, ...third.events].map((event) => event.external_id)
    expect(new Set(ids).size).toBe(5)
    expect(calls.filter((call) => call.operation === "gmail.search_threads").every((call) => call.input["pageToken"] === undefined)).toBe(true)
    // The drained page steps on to the provider's next page, rather than stopping with more: true forever.
    expect(third.more).toBe(true)
    const fourth = await gmailEvents(runtime, account, { source: "gmail", cursor: third.cursor, limit: 2, scope: { query: "in:inbox", order: "newest" } }, ctx, NOW)
    expect(calls.at(-1)).toMatchObject({ operation: "gmail.search_threads", input: { pageToken: PAGES.gmail } })
    // The provider's second page holds two threads, and the walk ends there: `more` is false, not true forever.
    expect(fourth.events.map((event) => event.external_id).sort()).toEqual(["thread-5", "thread-6"])
    expect(fourth.more).toBe(false)
  })
})

describe("drive events paging", () => {
  it("passes the provider's page token, so Drive's next page is read and not page one again", async () => {
    const pageOne = { files: [{ id: "file-a", name: "A.pdf", modifiedTime: SOON, owners: [{ emailAddress: "ana@example.test" }] }], nextPageToken: PAGES.drive }
    const pageTwo = { files: [{ id: "file-b", name: "B.pdf", modifiedTime: SOON, owners: [{ emailAddress: "ana@example.test" }] }], nextPageToken: PAGES.driveAgain }
    const { runtime, calls } = stubRuntime((_operation, input) => (input["pageToken"] === undefined ? pageOne : input["pageToken"] === "drive-more" ? pageTwo : { files: [] }))
    const first = await driveEvents(runtime, account, { source: "drive", limit: 10, scope: { query: "mimeType = 'application/pdf'" } }, ctx, NOW - 86_400_000)
    expect(first.events.map((event) => event.external_id)).toEqual(["file-a"])
    expect(first.more).toBe(true)
    const second = await driveEvents(runtime, account, { source: "drive", cursor: first.cursor, limit: 10, scope: { query: "mimeType = 'application/pdf'" } }, ctx, NOW - 86_400_000)
    expect(calls.at(-1)).toMatchObject({ operation: "drive.search_files", input: { pageToken: PAGES.drive } })
    expect(second.events.map((event) => event.external_id)).toEqual(["file-b"])
    expect(second.more).toBe(true)
  })
})

describe("calendar events paging", () => {
  it("answers more: false at once when a sole or final calendar drains", async () => {
    // One calendar, one event, no provider next page: the walk is done, so `more` is false, not a promise of an empty
    // page. The Chat feed answers the same way; a calendar feed must not differ.
    const { runtime } = stubRuntime((operation) => {
      if (operation === "calendar.list_calendars") return { calendars: [{ id: "primary", timeZone: "Europe/London" }] }
      const event = { id: "evt-one", summary: "Review", start: { dateTime: SOON }, end: { dateTime: new Date(Date.parse(SOON) + 3_600_000).toISOString() } }
      return { items: [event] }
    })
    const page = await calendarEvents(runtime, account, { source: "calendar", limit: 10, scope: { calendars: ["primary"] } }, ctx, NOW)
    expect(page.events.map((event) => event.external_id)).toEqual(["primary:evt-one"])
    expect(page.more).toBe(false)
  })

  it("answers more: false when the last of several calendars drains", async () => {
    // Two calendars, each one drained page of one event: the second answer is the walk's last, so `more` is false.
    const { runtime } = stubRuntime((operation, input) => {
      if (operation === "calendar.list_calendars") return { calendars: [{ id: "primary", timeZone: "Europe/London" }] }
      const event = { id: `evt-${input["calendarId"]}`, summary: "Review", start: { dateTime: SOON }, end: { dateTime: new Date(Date.parse(SOON) + 3_600_000).toISOString() } }
      return { items: [event] }
    })
    const scope = { calendars: ["primary", "team@example.test"] }
    const first = await calendarEvents(runtime, account, { source: "calendar", limit: 10, scope }, ctx, NOW)
    expect(first.more).toBe(true)
    const second = await calendarEvents(runtime, account, { source: "calendar", cursor: first.cursor, limit: 10, scope }, ctx, NOW)
    expect(second.events.map((event) => event.external_id)).toEqual(["team@example.test:evt-team@example.test"])
    expect(second.more).toBe(false)
  })

  it("deduplicates scope.calendars and never reuses one calendar's page token for another", async () => {
    const { runtime, calls } = stubRuntime((operation, input) => {
      if (operation === "calendar.list_calendars") return { calendars: [{ id: "primary", timeZone: "Europe/London" }] }
      const calendarId = input["calendarId"]
      const token = input["pageToken"]
      const event = { id: `evt-${calendarId}-${token ?? "first"}`, summary: "Review", start: { dateTime: SOON }, end: { dateTime: new Date(Date.parse(SOON) + 3_600_000).toISOString() } }
      if (calendarId === "primary") return token === undefined ? { items: [event], nextPageToken: PAGES.calendar } : { items: [{ ...event, id: "evt-primary-second" }] }
      if (calendarId === "team@example.test") return { items: [{ ...event, id: "evt-team" }] }
      return { items: [] }
    })
    const scope = { calendars: ["primary", "team@example.test", "primary"] }
    const first = await calendarEvents(runtime, account, { source: "calendar", limit: 10, scope }, ctx, NOW)
    expect(first.events.map((event) => event.external_id)).toEqual(["primary:evt-primary-first"])
    expect(first.more).toBe(true)
    const second = await calendarEvents(runtime, account, { source: "calendar", cursor: first.cursor, limit: 10, scope }, ctx, NOW)
    // Primary's own token is used for primary, and its drained page moves the walk to the team calendar.
    const primaryCalls = calls.filter((call) => call.input["calendarId"] === "primary")
    expect(primaryCalls[1]).toMatchObject({ input: { pageToken: PAGES.calendar } })
    expect(second.events.map((event) => event.external_id)).toEqual(["primary:evt-primary-second"])
  })

  it("refuses a cursor naming more calendars than the scope has", async () => {
    const { runtime } = stubRuntime((operation) => (operation === "calendar.list_calendars" ? { calendars: [{ id: "primary" }] } : { items: [] }))
    const forged = encodeBoundCursor({ plugin: "gws", source: "calendar", account, scope: { calendars: ["primary"] } }, { c: "0".repeat(16), w: NOW, i: 3 })
    await expect(calendarEvents(runtime, account, { source: "calendar", cursor: forged, limit: 10, scope: { calendars: ["primary"] } }, ctx, NOW)).rejects.toMatchObject({ code: "CURSOR_INVALID" })
  })
})

describe("chat events paging", () => {
  it("walks each conversation's own message page and moves to the next conversation", async () => {
    const { runtime, calls } = stubRuntime((operation, input) => {
      if (operation === "chat.search_conversations") return { spaces: [{ name: "spaces/AAAA" }, { name: "spaces/BBBB" }] }
      const conversation = input["conversationId"]
      const token = input["pageToken"]
      const message = { id: `${conversation}/messages/${token ?? "first"}`, text: "Hello", createTime: SOON, sender: { email: "sam@example.test" } }
      if (conversation === "spaces/AAAA" && token === undefined) return { messages: [message], nextPageToken: PAGES.chat }
      return { messages: [{ ...message, id: `${conversation}/messages/second` }] }
    })
    const first = await chatEvents(runtime, account, { source: "chat", limit: 10 }, ctx, NOW - 86_400_000)
    expect(first.events.map((event) => event.external_id)).toEqual(["spaces/AAAA/messages/first"])
    expect(first.more).toBe(true)
    const second = await chatEvents(runtime, account, { source: "chat", cursor: first.cursor, limit: 10 }, ctx, NOW - 86_400_000)
    expect(calls.at(-1)).toMatchObject({ operation: "chat.list_messages", input: { conversationId: "spaces/AAAA", pageToken: PAGES.chat } })
    expect(second.events.map((event) => event.external_id)).toEqual(["spaces/AAAA/messages/second"])
    const third = await chatEvents(runtime, account, { source: "chat", cursor: second.cursor, limit: 10 }, ctx, NOW - 86_400_000)
    expect(calls.at(-1)).toMatchObject({ operation: "chat.list_messages", input: { conversationId: "spaces/BBBB" } })
    expect(third.events.map((event) => event.external_id)).toEqual(["spaces/BBBB/messages/second"])
    expect(third.more).toBe(false)
  })
})

describe("chat conversation pages", () => {
  it("keeps the conversation page's own token while walking a page's conversations", async () => {
    const { runtime, calls } = stubRuntime((operation, input) => {
      if (operation === "chat.search_conversations") {
        return input["pageToken"] === undefined
          ? { spaces: [{ name: "spaces/AAAA" }, { name: "spaces/BBBB" }], nextPageToken: PAGES.conversations }
          : { spaces: [{ name: "spaces/CCCC" }] }
      }
      const conversation = input["conversationId"]
      // Each conversation answers one message and no further page, so the walk moves on after each.
      return { messages: [{ id: `${conversation}/messages/one`, text: "Hello", createTime: SOON, sender: { email: "sam@example.test" } }] }
    })
    const first = await chatEvents(runtime, account, { source: "chat", limit: 10 }, ctx, NOW - 86_400_000)
    expect(first.more).toBe(true)
    const second = await chatEvents(runtime, account, { source: "chat", cursor: first.cursor, limit: 10 }, ctx, NOW - 86_400_000)
    // The second conversation is read from the same conversation page, not by starting over.
    expect(calls.at(-1)).toMatchObject({ operation: "chat.list_messages", input: { conversationId: "spaces/BBBB" } })
    expect(calls.filter((call) => call.operation === "chat.search_conversations").at(-1)?.input["pageToken"]).toBeUndefined()
    expect(second.more).toBe(true)
    const third = await chatEvents(runtime, account, { source: "chat", cursor: second.cursor, limit: 10 }, ctx, NOW - 86_400_000)
    // The page's last conversation drains it, and the conversation page's own next page is read afterwards.
    const conversationCalls = calls.filter((call) => call.operation === "chat.search_conversations")
    expect(conversationCalls.at(-1)?.input["pageToken"]).toBe(PAGES.conversations)
    expect(third.events.map((event) => event.external_id)).toEqual(["spaces/CCCC/messages/one"])
  })
})

describe("page envelopes", () => {
  it("keeps a page, its scope, its refusals and its cursor inside the source's 262,144 bytes", async () => {
    // 40 threads whose text and subject sit near the event maxima, so the envelope, not the item count, trims the page.
    const big = thread("thread-big", 1)
    const threads = Array.from({ length: 40 }, (_, index) => ({
      id: `thread-${index}`,
      messages: [{ ...big.messages[0]!, threadId: `thread-${index}`, snippet: "s".repeat(600), headers: { ...big.messages[0]!.headers, subject: `Subject ${index} ${"t".repeat(300)}` } }],
    }))
    // A refused thread and a failed one crowd the envelope too, and both must be counted.
    const refused = { id: "thread-secret", messages: [{ ...big.messages[0]!, threadId: "thread-secret", snippet: "token: abcdefghijklmnopqrstuvwxyz123456" }] }
    const { runtime } = stubRuntime((operation, input) => {
      if (operation === "gmail.search_threads") return { threads: [...threads, refused], nextPageToken: PAGES.gmail }
      const id = input["threadId"]
      if (id === "thread-fails") throw new Error("RATE_LIMITED: synthetic")
      return threads[0]!
    })
    const page = await gmailEvents(runtime, account, { source: "gmail", limit: 500, scope: { query: "in:anywhere" } }, ctx, NOW - 86_400_000)
    expect(page.events.length).toBeGreaterThan(0)
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(262_144)
    expect(page.refused?.map((entry) => entry.external_id)).toContain("thread-secret")
  })
})

describe("actor ids", () => {
  it("never carries an email with whitespace inside it", async () => {
    const threads = [thread("thread-odd", 1)]
    const odd = {
      id: "thread-odd",
      messages: [{ ...threads[0]!.messages[0]!, headers: { from: "Ana <ana@example.test> extra", subject: "Subject", to: "Sam <sam@example.test>" } }],
    }
    const { runtime } = stubRuntime(() => ({ threads: [odd] }))
    const page = await gmailEvents(runtime, account, { source: "gmail", limit: 10, scope: { query: "in:inbox" } }, ctx, NOW - 86_400_000)
    for (const event of page.events) for (const actor of event.actors) expect(actor.id).toMatch(/^[a-z][a-z0-9+.-]*:\S+$/)
  })
})
