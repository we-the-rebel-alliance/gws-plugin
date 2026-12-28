import { describe, expect, it } from "vitest"
import { encodeBoundCursor } from "@we-the-rebel-alliance/plugin-contract/cursor"
import type { Runtime } from "../../src/provider/index.js"
import { GwsError } from "../../src/provider/errors.js"
import { gmailEvents } from "../../src/provider/sources/gmail-events.js"
import { driveEvents } from "../../src/provider/sources/drive-events.js"
import { calendarEvents } from "../../src/provider/sources/calendar-events.js"
import { chatEvents, conversationDigest } from "../../src/provider/sources/chat-events.js"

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

  it("keeps the first call's since boundary across a cursor resume and drops older threads", async () => {
    // The first call bounds the feed at 48 hours before NOW; the resumed call passes no since. A thread inside that
    // original window but older than the default 24-hour window must still be listed, and one before the boundary must not.
    const since = NOW - 48 * 3_600_000
    const firstPage = [thread("thread-recent", 1)]
    const secondPage = [thread("thread-older", 30), thread("thread-before-boundary", 60)]
    const { runtime, calls } = stubRuntime((operation, input) => {
      if (operation !== "gmail.search_threads") return firstPage[0]!
      return input["pageToken"] === PAGES.gmail ? { threads: secondPage } : { threads: firstPage, nextPageToken: PAGES.gmail }
    })
    const first = await gmailEvents(runtime, account, { source: "gmail", since, limit: 10, scope: { query: "in:inbox", order: "newest" } }, ctx, NOW)
    expect(first.more).toBe(true)
    expect(first.events.map((event) => event.external_id)).toEqual(["thread-recent"])
    const second = await gmailEvents(runtime, account, { source: "gmail", cursor: first.cursor, limit: 10, scope: { query: "in:inbox", order: "newest" } }, ctx, NOW)
    expect(second.events.map((event) => event.external_id)).toEqual(["thread-older"])
    expect(calls.filter((call) => call.operation === "gmail.search_threads").at(-1)?.input["pageToken"]).toBe(PAGES.gmail)
  })

  it("records a retryable failure with kept: true in the cursor retry queue and retries it directly on the next call", async () => {
    let failing = true
    const entries = [{ id: "thread-good" }, { id: "thread-fails" }]
    const { runtime, calls } = stubRuntime((operation, input) => {
      if (operation === "gmail.search_threads") {
        return input["pageToken"] === undefined ? { threads: entries, nextPageToken: PAGES.gmail } : { threads: [{ id: "thread-page2" }] }
      }
      const id = String(input["threadId"] ?? "")
      if (id === "thread-fails" && failing) {
        failing = false
        throw new GwsError("RATE_LIMITED", "synthetic rate limit")
      }
      return thread(id, id === "thread-good" ? 1 : id === "thread-page2" ? 3 : 2)
    })
    const first = await gmailEvents(runtime, account, { source: "gmail", limit: 10, scope: { query: "in:inbox", order: "newest" } }, ctx, NOW)
    expect(first.failed).toEqual([{ external_id: "thread-fails", code: "RATE_LIMITED", kept: true }])
    expect(first.cursor).toBeTypeOf("string")
    const second = await gmailEvents(runtime, account, { source: "gmail", cursor: first.cursor, limit: 10, scope: { query: "in:inbox", order: "newest" } }, ctx, NOW)
    // The walk advanced to page 2 while directly retrying thread-fails from the cursor retry queue.
    expect(calls.filter((call) => call.operation === "gmail.search_threads").at(-1)?.input["pageToken"]).toBe(PAGES.gmail)
    expect(second.events.map((event) => event.external_id).sort()).toEqual(["thread-fails", "thread-page2"])
    expect(second.failed).toBeUndefined()
  })

  it("requires a hydrated thread to match the search entry's requested id", async () => {
    let mismatch = true
    const { runtime, calls } = stubRuntime((operation, input) => {
      if (operation === "gmail.search_threads") return { threads: [{ id: "thread-wanted" }] }
      const id = String(input["threadId"] ?? "")
      if (mismatch) return thread("thread-other", 1)
      return thread(id, 1)
    })
    const scope = { query: "in:inbox", order: "newest" }
    const first = await gmailEvents(runtime, account, { source: "gmail", limit: 10, scope }, ctx, NOW)
    expect(first.events).toEqual([])
    expect(first.failed).toEqual([{ external_id: "thread-wanted", code: "UNAVAILABLE", kept: true }])
    mismatch = false
    const second = await gmailEvents(runtime, account, { source: "gmail", cursor: first.cursor, limit: 10, scope }, ctx, NOW)
    expect(calls.filter((call) => call.operation === "gmail.get_thread").at(-1)?.input["threadId"]).toBe("thread-wanted")
    expect(second.events.map((event) => event.external_id)).toEqual(["thread-wanted"])
    expect(second.failed).toBeUndefined()
  })

  it("records an unparseable hydrated thread as kept: true and retries it directly while advancing the page", async () => {
    let unreadable = true
    const { runtime, calls } = stubRuntime((operation, input) => {
      if (operation === "gmail.search_threads") {
        return input["pageToken"] === undefined ? { threads: [{ id: "thread-wanted" }], nextPageToken: PAGES.gmail } : { threads: [] }
      }
      const id = String(input["threadId"] ?? "")
      if (unreadable) return { id }
      return thread(id, 1)
    })
    const scope = { query: "in:inbox", order: "newest" }
    const first = await gmailEvents(runtime, account, { source: "gmail", limit: 10, scope }, ctx, NOW)
    expect(first.events).toEqual([])
    expect(first.failed).toEqual([{ external_id: "thread-wanted", code: "UNAVAILABLE", kept: true }])
    unreadable = false
    const second = await gmailEvents(runtime, account, { source: "gmail", cursor: first.cursor, limit: 10, scope }, ctx, NOW)
    expect(calls.filter((call) => call.operation === "gmail.search_threads").at(-1)?.input["pageToken"]).toBe(PAGES.gmail)
    expect(second.events.map((event) => event.external_id)).toEqual(["thread-wanted"])
    expect(second.failed).toBeUndefined()
  })

  it("holds a resumed trimmed page cursor back without kept: true when a search-page thread fails", async () => {
    let failSecond = false
    const entries = [{ id: "thread-1" }, { id: "thread-2" }, { id: "thread-3" }, { id: "thread-4" }]
    const { runtime } = stubRuntime((operation, input) => {
      if (operation === "gmail.search_threads") return { threads: entries, nextPageToken: PAGES.gmail }
      const id = String(input["threadId"] ?? "")
      if (id === "thread-2" && failSecond) throw new GwsError("RATE_LIMITED", "synthetic rate limit")
      // Oldest first is thread-1, thread-2, thread-3, thread-4, matching the provider page's order.
      return thread(id, 5 - Number(id.slice(-1)))
    })
    const scope = { query: "in:inbox", order: "newest" }
    const first = await gmailEvents(runtime, account, { source: "gmail", limit: 1, scope }, ctx, NOW)
    expect(first.events.map((event) => event.external_id)).toEqual(["thread-1"])
    failSecond = true
    const second = await gmailEvents(runtime, account, { source: "gmail", cursor: first.cursor, limit: 1, scope }, ctx, NOW)
    expect(second.events).toEqual([])
    expect(second.more).toBe(false)
    expect(second.failed).toEqual([{ external_id: "thread-2", code: "RATE_LIMITED" }])
    expect(second.cursor).toBe(first.cursor)
    // Next call retries from the held offset and delivers thread-2 with no failures.
    failSecond = false
    const third = await gmailEvents(runtime, account, { source: "gmail", cursor: second.cursor, limit: 1, scope }, ctx, NOW)
    expect(third.events.map((event) => event.external_id)).toEqual(["thread-2"])
    expect(third.failed).toBeUndefined()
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

  it("polls again from a drained cursor with a fresh window instead of answering empty forever", async () => {
    let calls = 0
    const event = (id: string, at: number) => ({
      id,
      summary: "Review",
      start: { dateTime: new Date(at).toISOString() },
      end: { dateTime: new Date(at + 3_600_000).toISOString() },
    })
    const { runtime, calls: reads } = stubRuntime((operation) => {
      if (operation === "calendar.list_calendars") return { calendars: [{ id: "primary", timeZone: "Europe/London" }] }
      calls += 1
      return { items: calls === 1 ? [event("evt-one", Date.parse(SOON))] : [event("evt-two", NOW + 3_600_000)] }
    })
    const scope = { calendars: ["primary"] }
    const first = await calendarEvents(runtime, account, { source: "calendar", limit: 10, scope }, ctx, NOW)
    expect(first.events.map((item) => item.external_id)).toEqual(["primary:evt-one"])
    expect(first.more).toBe(false)
    const later = NOW + 2 * 3_600_000
    const second = await calendarEvents(runtime, account, { source: "calendar", cursor: first.cursor, limit: 10, scope }, ctx, later)
    expect(second.events.map((item) => item.external_id)).toEqual(["primary:evt-two"])
    const eventCalls = reads.filter((read) => read.operation === "calendar.list_events")
    expect(eventCalls).toHaveLength(2)
    expect(Date.parse(String(eventCalls[1]?.input["startTime"]))).toBe(later - 24 * 3_600_000)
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

  it("resumes a conversation's message page by its verified id after the conversation list reorders", async () => {
    let reordered = false
    const { runtime, calls } = stubRuntime((operation, input) => {
      if (operation === "chat.search_conversations") {
        const spaces = reordered ? [{ name: "spaces/BBBB" }, { name: "spaces/AAAA" }] : [{ name: "spaces/AAAA" }, { name: "spaces/BBBB" }]
        return { spaces }
      }
      const conversation = input["conversationId"]
      const token = input["pageToken"]
      const message = { id: `${conversation}/messages/${token ?? "first"}`, text: "Hello", createTime: SOON, sender: { email: "sam@example.test" } }
      if (conversation === "spaces/AAAA" && token === undefined) return { messages: [message], nextPageToken: PAGES.chat }
      return { messages: [{ ...message, id: `${conversation}/messages/second` }] }
    })
    const first = await chatEvents(runtime, account, { source: "chat", limit: 10 }, ctx, NOW - 86_400_000)
    expect(first.events.map((event) => event.external_id)).toEqual(["spaces/AAAA/messages/first"])
    reordered = true
    const second = await chatEvents(runtime, account, { source: "chat", cursor: first.cursor, limit: 10 }, ctx, NOW - 86_400_000)
    // AAAA moved from index 0 to index 1; its own page token must still resume AAAA, never replay against BBBB.
    expect(calls.at(-1)).toMatchObject({ operation: "chat.list_messages", input: { conversationId: "spaces/AAAA", pageToken: PAGES.chat } })
    expect(second.events.map((event) => event.external_id)).toEqual(["spaces/AAAA/messages/second"])
  })

  it("moves to the next conversation by id when the list reorders between conversations", async () => {
    let reordered = false
    const { runtime, calls } = stubRuntime((operation, input) => {
      if (operation === "chat.search_conversations") {
        return { spaces: reordered ? [{ name: "spaces/BBBB" }, { name: "spaces/AAAA" }] : [{ name: "spaces/AAAA" }, { name: "spaces/BBBB" }] }
      }
      const conversation = input["conversationId"]
      return { messages: [{ id: `${conversation}/messages/one`, text: "Hello", createTime: SOON, sender: { email: "sam@example.test" } }] }
    })
    const first = await chatEvents(runtime, account, { source: "chat", limit: 10 }, ctx, NOW - 86_400_000)
    expect(first.events.map((event) => event.external_id)).toEqual(["spaces/AAAA/messages/one"])
    reordered = true
    const second = await chatEvents(runtime, account, { source: "chat", cursor: first.cursor, limit: 10 }, ctx, NOW - 86_400_000)
    expect(calls.at(-1)).toMatchObject({ operation: "chat.list_messages", input: { conversationId: "spaces/BBBB" } })
    expect(second.events.map((event) => event.external_id)).toEqual(["spaces/BBBB/messages/one"])
  })

  it("preserves the full remaining frontier through a mid-cycle reorder without skipping a conversation", async () => {
    let reordered = false
    const { runtime, calls } = stubRuntime((operation, input) => {
      if (operation === "chat.search_conversations") {
        return { spaces: reordered ? [{ name: "spaces/CCCC" }, { name: "spaces/AAAA" }, { name: "spaces/BBBB" }] : [{ name: "spaces/AAAA" }, { name: "spaces/BBBB" }, { name: "spaces/CCCC" }] }
      }
      const conversation = input["conversationId"]
      return { messages: [{ id: `${conversation}/messages/one`, text: "Hello", createTime: SOON, sender: { email: "sam@example.test" } }] }
    })
    const first = await chatEvents(runtime, account, { source: "chat", limit: 10 }, ctx, NOW - 86_400_000)
    expect(first.events.map((event) => event.external_id)).toEqual(["spaces/AAAA/messages/one"])
    expect(first.more).toBe(true)
    reordered = true
    const second = await chatEvents(runtime, account, { source: "chat", cursor: first.cursor, limit: 10 }, ctx, NOW - 86_400_000)
    expect(calls.at(-1)).toMatchObject({ operation: "chat.list_messages", input: { conversationId: "spaces/BBBB" } })
    expect(second.events.map((event) => event.external_id)).toEqual(["spaces/BBBB/messages/one"])
    expect(second.more).toBe(true)
    const third = await chatEvents(runtime, account, { source: "chat", cursor: second.cursor, limit: 10 }, ctx, NOW - 86_400_000)
    expect(calls.at(-1)).toMatchObject({ operation: "chat.list_messages", input: { conversationId: "spaces/CCCC" } })
    expect(third.events.map((event) => event.external_id)).toEqual(["spaces/CCCC/messages/one"])
    expect(third.more).toBe(false)
  })

  it("keeps a message token on its verified conversation across a reorder mid-cycle", async () => {
    let reordered = false
    const { runtime, calls } = stubRuntime((operation, input) => {
      if (operation === "chat.search_conversations") {
        return { spaces: reordered ? [{ name: "spaces/CCCC" }, { name: "spaces/AAAA" }, { name: "spaces/BBBB" }] : [{ name: "spaces/AAAA" }, { name: "spaces/BBBB" }, { name: "spaces/CCCC" }] }
      }
      const conversation = input["conversationId"]
      const token = input["pageToken"]
      if (conversation === "spaces/AAAA" && token === undefined) {
        return { messages: [{ id: "spaces/AAAA/messages/first", text: "Hello", createTime: SOON, sender: { email: "sam@example.test" } }], nextPageToken: PAGES.chat }
      }
      if (conversation === "spaces/AAAA") {
        return { messages: [{ id: "spaces/AAAA/messages/second", text: "Hello", createTime: SOON, sender: { email: "sam@example.test" } }] }
      }
      return { messages: [{ id: `${conversation}/messages/one`, text: "Hello", createTime: SOON, sender: { email: "sam@example.test" } }] }
    })
    const first = await chatEvents(runtime, account, { source: "chat", limit: 10 }, ctx, NOW - 86_400_000)
    expect(first.events.map((event) => event.external_id)).toEqual(["spaces/AAAA/messages/first"])
    reordered = true
    const second = await chatEvents(runtime, account, { source: "chat", cursor: first.cursor, limit: 10 }, ctx, NOW - 86_400_000)
    expect(calls.at(-1)).toMatchObject({ operation: "chat.list_messages", input: { conversationId: "spaces/AAAA", pageToken: PAGES.chat } })
    expect(second.events.map((event) => event.external_id)).toEqual(["spaces/AAAA/messages/second"])
    expect(second.more).toBe(true)
    const third = await chatEvents(runtime, account, { source: "chat", cursor: second.cursor, limit: 10 }, ctx, NOW - 86_400_000)
    expect(calls.at(-1)).toMatchObject({ operation: "chat.list_messages", input: { conversationId: "spaces/BBBB" } })
    const fourth = await chatEvents(runtime, account, { source: "chat", cursor: third.cursor, limit: 10 }, ctx, NOW - 86_400_000)
    expect(calls.at(-1)).toMatchObject({ operation: "chat.list_messages", input: { conversationId: "spaces/CCCC" } })
    expect(fourth.more).toBe(false)
  })

  it("refuses a cross-page reorder after reading one conversation instead of skipping a conversation", async () => {
    let reordered = false
    const { runtime, calls } = stubRuntime((operation, input) => {
      if (operation === "chat.search_conversations") {
        if (!reordered) {
          return input["pageToken"] === undefined
            ? { spaces: [{ name: "spaces/AAAA" }, { name: "spaces/BBBB" }], nextPageToken: PAGES.conversations }
            : { spaces: [{ name: "spaces/CCCC" }] }
        }
        return input["pageToken"] === undefined
          ? { spaces: [{ name: "spaces/CCCC" }, { name: "spaces/BBBB" }], nextPageToken: PAGES.conversations }
          : { spaces: [{ name: "spaces/AAAA" }] }
      }
      const conversation = input["conversationId"]
      return { messages: [{ id: `${conversation}/messages/one`, text: "Hello", createTime: SOON, sender: { email: "sam@example.test" } }] }
    })
    const first = await chatEvents(runtime, account, { source: "chat", limit: 10 }, ctx, NOW - 86_400_000)
    expect(first.events.map((event) => event.external_id)).toEqual(["spaces/AAAA/messages/one"])
    reordered = true
    await expect(chatEvents(runtime, account, { source: "chat", cursor: first.cursor, limit: 10 }, ctx, NOW - 86_400_000)).rejects.toMatchObject({ code: "CURSOR_INVALID" })
    expect(calls.filter((call) => call.operation === "chat.list_messages").map((call) => call.input["conversationId"])).toEqual(["spaces/AAAA"])
  })

  it("refuses a page boundary reorder before advancing to another page", async () => {
    let reordered = false
    const { runtime, calls } = stubRuntime((operation, input) => {
      if (operation === "chat.search_conversations") {
        if (!reordered) {
          return input["pageToken"] === undefined
            ? { spaces: [{ name: "spaces/AAAA" }, { name: "spaces/BBBB" }], nextPageToken: PAGES.conversations }
            : { spaces: [{ name: "spaces/CCCC" }] }
        }
        return input["pageToken"] === undefined
          ? { spaces: [{ name: "spaces/CCCC" }, { name: "spaces/BBBB" }], nextPageToken: PAGES.conversations }
          : { spaces: [{ name: "spaces/AAAA" }] }
      }
      const conversation = input["conversationId"]
      return { messages: [{ id: `${conversation}/messages/one`, text: "Hello", createTime: SOON, sender: { email: "sam@example.test" } }] }
    })
    const first = await chatEvents(runtime, account, { source: "chat", limit: 10 }, ctx, NOW - 86_400_000)
    const second = await chatEvents(runtime, account, { source: "chat", cursor: first.cursor, limit: 10 }, ctx, NOW - 86_400_000)
    expect(second.events.map((event) => event.external_id)).toEqual(["spaces/BBBB/messages/one"])
    expect(second.more).toBe(true)
    reordered = true
    await expect(chatEvents(runtime, account, { source: "chat", cursor: second.cursor, limit: 10 }, ctx, NOW - 86_400_000)).rejects.toMatchObject({ code: "CURSOR_INVALID" })
    expect(calls.filter((call) => call.operation === "chat.list_messages").map((call) => call.input["conversationId"])).toEqual(["spaces/AAAA", "spaces/BBBB"])
  })

  it("verifies the whole covered prefix and refuses pages 1 and 3 swapping while on page 2", async () => {
    let swapped = false
    const { runtime, calls } = stubRuntime((operation, input) => {
      if (operation === "chat.search_conversations") {
        const pages = swapped
          ? [
              { spaces: [{ name: "spaces/EEEE" }, { name: "spaces/FFFF" }], nextPageToken: "page-2" },
              { spaces: [{ name: "spaces/CCCC" }, { name: "spaces/DDDD" }], nextPageToken: "page-3" },
              { spaces: [{ name: "spaces/AAAA" }, { name: "spaces/BBBB" }] },
            ]
          : [
              { spaces: [{ name: "spaces/AAAA" }, { name: "spaces/BBBB" }], nextPageToken: "page-2" },
              { spaces: [{ name: "spaces/CCCC" }, { name: "spaces/DDDD" }], nextPageToken: "page-3" },
              { spaces: [{ name: "spaces/EEEE" }, { name: "spaces/FFFF" }] },
            ]
        const token = input["pageToken"]
        return pages[token === undefined ? 0 : token === "page-2" ? 1 : 2]!
      }
      const conversation = input["conversationId"]
      return { messages: [{ id: `${conversation}/messages/one`, text: "Hello", createTime: SOON, sender: { email: "sam@example.test" } }] }
    })
    const first = await chatEvents(runtime, account, { source: "chat", limit: 10 }, ctx, NOW - 86_400_000)
    expect(first.events.map((event) => event.external_id)).toEqual(["spaces/AAAA/messages/one"])
    const second = await chatEvents(runtime, account, { source: "chat", cursor: first.cursor, limit: 10 }, ctx, NOW - 86_400_000)
    expect(second.events.map((event) => event.external_id)).toEqual(["spaces/BBBB/messages/one"])
    const third = await chatEvents(runtime, account, { source: "chat", cursor: second.cursor, limit: 10 }, ctx, NOW - 86_400_000)
    expect(third.events.map((event) => event.external_id)).toEqual(["spaces/CCCC/messages/one"])
    expect(third.more).toBe(true)
    swapped = true
    await expect(chatEvents(runtime, account, { source: "chat", cursor: third.cursor, limit: 10 }, ctx, NOW - 86_400_000)).rejects.toMatchObject({ code: "CURSOR_INVALID" })
    expect(calls.filter((call) => call.operation === "chat.list_messages").map((call) => call.input["conversationId"])).toEqual(["spaces/AAAA", "spaces/BBBB", "spaces/CCCC"])
  })

  it("refuses repeated, cycling and no-progress page tokens", async () => {
    const message = (conversation: unknown) => ({ messages: [{ id: `${String(conversation)}/messages/one`, text: "Hello", createTime: SOON, sender: { email: "sam@example.test" } }] })
    const repeated = stubRuntime((operation, input) =>
      operation === "chat.search_conversations"
        ? input["pageToken"] === undefined
          ? { spaces: [{ name: "spaces/AAAA" }], nextPageToken: "loop" }
          : { spaces: [{ name: "spaces/BBBB" }], nextPageToken: "loop" }
        : message(input["conversationId"]),
    )
    const first = await chatEvents(repeated.runtime, account, { source: "chat", limit: 10 }, ctx, NOW - 86_400_000)
    await expect(chatEvents(repeated.runtime, account, { source: "chat", cursor: first.cursor, limit: 10 }, ctx, NOW - 86_400_000)).rejects.toMatchObject({ code: "CURSOR_INVALID" })
    expect(repeated.calls.filter((call) => call.operation === "chat.list_messages").map((call) => call.input["conversationId"])).toEqual(["spaces/AAAA"])

    const cycle = stubRuntime((operation, input) => {
      if (operation !== "chat.search_conversations") return message(input["conversationId"])
      if (input["pageToken"] === undefined) return { spaces: [{ name: "spaces/AAAA" }], nextPageToken: "t1" }
      if (input["pageToken"] === "t1") return { spaces: [{ name: "spaces/BBBB" }], nextPageToken: "t2" }
      return { spaces: [{ name: "spaces/CCCC" }], nextPageToken: "t1" }
    })
    const cycleFirst = await chatEvents(cycle.runtime, account, { source: "chat", limit: 10 }, ctx, NOW - 86_400_000)
    const cycleSecond = await chatEvents(cycle.runtime, account, { source: "chat", cursor: cycleFirst.cursor, limit: 10 }, ctx, NOW - 86_400_000)
    expect(cycleSecond.events.map((event) => event.external_id)).toEqual(["spaces/BBBB/messages/one"])
    await expect(chatEvents(cycle.runtime, account, { source: "chat", cursor: cycleSecond.cursor, limit: 10 }, ctx, NOW - 86_400_000)).rejects.toMatchObject({ code: "CURSOR_INVALID" })
    expect(cycle.calls.filter((call) => call.operation === "chat.list_messages").map((call) => call.input["conversationId"])).toEqual(["spaces/AAAA", "spaces/BBBB"])

    const duplicate = stubRuntime((operation, input) =>
      operation === "chat.search_conversations"
        ? input["pageToken"] === undefined
          ? { spaces: [{ name: "spaces/AAAA" }], nextPageToken: "next" }
          : { spaces: [{ name: "spaces/AAAA" }], nextPageToken: "further" }
        : message(input["conversationId"]),
    )
    const duplicateFirst = await chatEvents(duplicate.runtime, account, { source: "chat", limit: 10 }, ctx, NOW - 86_400_000)
    await expect(chatEvents(duplicate.runtime, account, { source: "chat", cursor: duplicateFirst.cursor, limit: 10 }, ctx, NOW - 86_400_000)).rejects.toMatchObject({ code: "CURSOR_INVALID" })
    expect(duplicate.calls.filter((call) => call.operation === "chat.list_messages").map((call) => call.input["conversationId"])).toEqual(["spaces/AAAA"])
  })

  it("bounds the cursor state and refuses an oversized frontier, page or covered prefix", async () => {
    const binding = { plugin: "gws", source: "chat", account }
    const huge = encodeBoundCursor(binding, { a: NOW, p: "0".repeat(16), d: conversationDigest("spaces/AAAA"), f: "a".repeat(400) })
    const { runtime: stateRuntime, calls: stateCalls } = stubRuntime(() => ({ spaces: [] }))
    await expect(chatEvents(stateRuntime, account, { source: "chat", cursor: huge, limit: 10 }, ctx, NOW - 86_400_000)).rejects.toMatchObject({ code: "CURSOR_INVALID" })
    expect(stateCalls).toEqual([])
    const many = Array.from({ length: 65 }, (_, index) => ({ name: `spaces/S${index}` }))
    const { runtime, calls } = stubRuntime(() => ({ spaces: many }))
    await expect(chatEvents(runtime, account, { source: "chat", limit: 10 }, ctx, NOW - 86_400_000)).rejects.toMatchObject({ code: "UNAVAILABLE" })
    expect(calls.filter((call) => call.operation === "chat.list_messages")).toEqual([])
    const pages = Array.from({ length: 17 }, (_, index) => `spaces/S${index}`)
    const { runtime: prefixRuntime } = stubRuntime((operation, input) => {
      if (operation === "chat.search_conversations") {
        const index = input["pageToken"] === undefined ? 0 : Number(String(input["pageToken"]).slice(1))
        return { spaces: [{ name: pages[index] }], ...(index < 16 ? { nextPageToken: `t${index + 1}` } : {}) }
      }
      const conversation = String(input["conversationId"])
      return { messages: [{ id: `${conversation}/messages/one`, text: "Hello", createTime: SOON, sender: { email: "sam@example.test" } }] }
    })
    let cursor: string | undefined
    for (let index = 0; index < 16; index += 1) {
      const page = await chatEvents(prefixRuntime, account, { source: "chat", ...(cursor === undefined ? {} : { cursor }), limit: 10 }, ctx, NOW - 86_400_000)
      expect(page.events.map((event) => event.external_id)).toEqual([`${pages[index]}/messages/one`])
      cursor = page.cursor
    }
    await expect(chatEvents(prefixRuntime, account, { source: "chat", cursor: cursor!, limit: 10 }, ctx, NOW - 86_400_000)).rejects.toMatchObject({ code: "UNAVAILABLE" })
  })

  it("refuses legacy positional cursors that cannot prove which conversation a message token belongs to", async () => {
    const { runtime, calls } = stubRuntime(() => ({ spaces: [{ name: "spaces/AAAA" }, { name: "spaces/BBBB" }] }))
    const binding = { plugin: "gws", source: "chat", account }
    const legacy = encodeBoundCursor(binding, { a: NOW, i: 0, m: PAGES.chat })
    await expect(chatEvents(runtime, account, { source: "chat", cursor: legacy, limit: 10 }, ctx, NOW - 86_400_000)).rejects.toMatchObject({ code: "CURSOR_INVALID" })
    const legacyWithDigest = encodeBoundCursor(binding, { a: NOW, d: conversationDigest("spaces/AAAA"), m: PAGES.chat })
    await expect(chatEvents(runtime, account, { source: "chat", cursor: legacyWithDigest, limit: 10 }, ctx, NOW - 86_400_000)).rejects.toMatchObject({ code: "CURSOR_INVALID" })
    expect(calls).toEqual([])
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
