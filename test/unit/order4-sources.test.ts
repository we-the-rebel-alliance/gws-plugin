import { describe, expect, it } from "vitest"
import { encodeBoundCursor } from "@we-the-rebel-alliance/plugin-contract/cursor"
import { GwsError } from "../../src/provider/errors.js"
import type { Runtime } from "../../src/provider/index.js"
import { CALENDAR_PROPOSE_TIME, CALENDAR_RSVP, TypedRunner } from "../../src/provider/actions.js"
import { calendarZoneOf } from "../../src/provider/domain/calendar.js"
import { replyThreadFacts } from "../../src/provider/domain/gmail.js"
import { replyMail } from "../../src/provider/mail.js"
import { calendarToday } from "../../src/provider/sources/calendar.js"
import { calendarEvents } from "../../src/provider/sources/calendar-events.js"
import { chatEvents } from "../../src/provider/sources/chat-events.js"
import { driveEvents } from "../../src/provider/sources/drive-events.js"
import { gmailAttention } from "../../src/provider/sources/gmail-attention.js"
import { tasksList } from "../../src/provider/sources/tasks.js"

const account = "work"
const ctx = { sessionId: "session-order4", agentId: "agent-order4" }
const DAY = 24 * 60 * 60 * 1000
const OVERLAP_MS = 60_000
const NOW = Date.parse("2026-12-27T12:00:00.000Z")
const PAGES = { tasks: "tasks-more", agenda: "agenda-more", fullText: "ft-more" }

function stubRuntime(
  answers: (operation: string, input: Record<string, unknown>) => Record<string, unknown>,
  options?: { plan?: (category: string, request: { operation: string; input: Record<string, unknown> }) => Record<string, unknown> },
): {
  runtime: Pick<Runtime, "read" | "plan" | "commit">
  calls: { operation: string; input: Record<string, unknown> }[]
} {
  const calls: { operation: string; input: Record<string, unknown> }[] = []
  const runtime = {
    async read(_account: string, input: { operation: string; input?: Record<string, unknown> }) {
      const record = input.input ?? {}
      calls.push({ operation: input.operation, input: record })
      return {
        ok: true,
        account,
        operation: input.operation,
        service: input.operation.split(".")[0] ?? "",
        data: answers(input.operation, record),
        trust: "untrusted",
      }
    },
    async plan(_account: string, category: string, request: { operation: string; input: Record<string, unknown> }) {
      const built = options?.plan?.(category, request)
      return (
        built ?? {
          id: "plan-1",
          category,
          operation: request.operation,
          changes: [],
          reaches: [],
          expiresAt: new Date(NOW + 60_000).toISOString(),
        }
      )
    },
    async commit() {
      throw new Error("unexpected commit")
    },
  } as unknown as Pick<Runtime, "read" | "plan" | "commit">
  return { runtime, calls }
}

describe("driveEvents window bounds and screening", () => {
  it("queries drive.search_files with trashed = false and modifiedTime >=, stops past since, and advances drained cursor", async () => {
    const since = NOW - 7 * DAY
    const recent = new Date(NOW - 3_600_000).toISOString()
    const { runtime, calls } = stubRuntime((operation, input) => {
      expect(operation).toBe("drive.search_files")
      expect(input["excludeContentSnippets"]).toBe(true)
      expect(input["orderBy"]).toBe("modifiedTime desc")
      if (input["pageToken"] === "page-2") {
        return {
          files: [{ id: "old-1", name: "Old.pdf", modifiedTime: new Date(since - DAY).toISOString() }],
          nextPageToken: "page-3",
        }
      }
      return {
        files: [{ id: "new-1", name: "New.pdf", modifiedTime: recent, owners: [{ emailAddress: "ana@example.test", displayName: "Ana" }] }],
        nextPageToken: "page-2",
      }
    })

    const first = await driveEvents(runtime, account, { source: "drive", since, limit: 10 }, ctx, NOW)
    expect(String(calls[0]?.input["query"])).toBe(`trashed = false and modifiedTime >= '${new Date(since).toISOString()}'`)
    expect(first.events.map((event) => event.external_id)).toEqual(["new-1"])
    expect(first.more).toBe(true)

    const second = await driveEvents(runtime, account, { source: "drive", since, cursor: first.cursor, limit: 10 }, ctx, NOW + 5_000)
    // Page 2 held only a file older than `since`, so `page-3` must not be promised.
    expect(second.events).toEqual([])
    expect(second.more).toBe(false)

    // Drained cursor advances the lower bound past the initial `since`.
    const pollNow = NOW + 10 * 60_000
    await driveEvents(runtime, account, { source: "drive", since, cursor: second.cursor, limit: 10 }, ctx, pollNow)
    expect(String(calls[2]?.input["query"])).toBe(`trashed = false and modifiedTime >= '${new Date(NOW - OVERLAP_MS).toISOString()}'`)
  })

  it("wraps caller scope.query and preserves explicit trashed queries", async () => {
    const since = NOW - DAY
    const { runtime, calls } = stubRuntime(() => ({ files: [] }))
    await driveEvents(runtime, account, { source: "drive", since, limit: 10, scope: { query: "name contains 'a' or name contains 'b'" } }, ctx, NOW)
    expect(String(calls[0]?.input["query"])).toBe(`(name contains 'a' or name contains 'b') and trashed = false and modifiedTime >= '${new Date(since).toISOString()}'`)

    await driveEvents(runtime, account, { source: "drive", since, limit: 10, scope: { query: "trashed = true" } }, ctx, NOW)
    expect(String(calls[1]?.input["query"])).toBe(`(trashed = true) and modifiedTime >= '${new Date(since).toISOString()}'`)
  })

  it("screens Drive owner displayName and emailAddress before emitting events", async () => {
    const secret = ["ghp_", "abcdefghijklmnopqrstuvwxyz1234567890"].join("")
    const { runtime } = stubRuntime(() => ({
      files: [{ id: "f-secret-owner", name: "Notes", modifiedTime: new Date(NOW).toISOString(), owners: [{ displayName: secret, emailAddress: "ana@example.test" }] }],
    }))
    const page = await driveEvents(runtime, account, { source: "drive", since: NOW - DAY, limit: 10 }, ctx, NOW)
    expect(page.events).toEqual([])
    expect(page.refused).toHaveLength(1)
    expect(page.refused?.[0]?.external_id).toBe("f-secret-owner")
  })

  it("keeps paging when fullText contains overrides Drive sort order", async () => {
    const since = NOW - 7 * DAY
    const { runtime } = stubRuntime(() => ({
      files: [{ id: "old-ft", name: "Old.pdf", modifiedTime: new Date(since - DAY).toISOString() }],
      nextPageToken: PAGES.fullText,
    }))
    const page = await driveEvents(runtime, account, { source: "drive", since, limit: 10, scope: { query: "fullText contains 'roadmap'" } }, ctx, NOW)
    expect(page.events).toEqual([])
    expect(page.more).toBe(true)
  })
})

describe("chatEvents window pinning, drain advance, client guard and sender screening", () => {
  it("pins since mid-walk, guards older messages client-side, screens sender fields, and advances on drain", async () => {
    const since = NOW - 2 * DAY
    const secret = ["ghp_", "abcdefghijklmnopqrstuvwxyz1234567890"].join("")
    const { runtime, calls } = stubRuntime((operation, input) => {
      if (operation === "chat.search_conversations") {
        return { spaces: [{ name: "spaces/AAAA" }, { name: "spaces/BBBB" }] }
      }
      if (input["conversationId"] === "spaces/AAAA") {
        return {
          messages: [
            { id: "spaces/AAAA/messages/old", text: "Too old", createTime: new Date(since - 1_000).toISOString(), sender: { email: "ana@example.test" } },
            { id: "spaces/AAAA/messages/secret", text: "Clean", createTime: new Date(NOW - 5_000).toISOString(), sender: { displayName: secret, email: "ana@example.test" } },
            { id: "spaces/AAAA/messages/keep", text: "Fresh", createTime: new Date(NOW - 1_000).toISOString(), sender: { email: "ana@example.test" } },
          ],
        }
      }
      return {
        messages: [{ id: "spaces/BBBB/messages/two", text: "Second", createTime: new Date(NOW).toISOString(), sender: { email: "sam@example.test" } }],
      }
    })

    const first = await chatEvents(runtime, account, { source: "chat", since, limit: 10 }, ctx, NOW)
    expect(first.events.map((event) => event.external_id)).toEqual(["spaces/AAAA/messages/keep"])
    expect(first.refused?.map((entry) => entry.external_id)).toEqual(["spaces/AAAA/messages/secret"])
    expect(first.more).toBe(true)

    const midNow = NOW + 10 * 60_000
    const second = await chatEvents(runtime, account, { source: "chat", cursor: first.cursor, limit: 10 }, ctx, midNow)
    const secondMsgCall = calls.filter((call) => call.operation === "chat.list_messages")[1]
    expect(secondMsgCall?.input["startTime"]).toBe(new Date(since).toISOString())
    expect(second.more).toBe(false)

    // Drained cursor advances `a` to walkStartedAt - DRAIN_OVERLAP_MS instead of restarting from `since`.
    const pollNow = NOW + 20 * 60_000
    await chatEvents(runtime, account, { source: "chat", cursor: second.cursor, limit: 10 }, ctx, pollNow)
    const thirdMsgCall = calls.filter((call) => call.operation === "chat.list_messages")[2]
    expect(thirdMsgCall?.input["startTime"]).toBe(new Date(NOW - OVERLAP_MS).toISOString())
  })
})

describe("tasksList filtering, pagination and deduplication", () => {
  it("skips list_task_lists, passes server-side filter, pages to 50 open tasks, and avoids duplicating notes", async () => {
    const { runtime, calls } = stubRuntime((operation, input) => {
      if (operation !== "tasks.list_tasks") throw new Error(`unexpected operation ${operation}`)
      if (input["pageToken"] === undefined) {
        return {
          tasks: [
            { id: "task-notes-only", title: "", notes: "Only note body" },
            ...Array.from({ length: 24 }, (_, idx) => ({ id: `t1-${idx}`, title: `Open ${idx}` })),
          ],
          nextPageToken: PAGES.tasks,
        }
      }
      return {
        tasks: Array.from({ length: 30 }, (_, idx) => ({ id: `t2-${idx}`, title: `Open more ${idx}` })),
      }
    })

    const answer = await tasksList(runtime, () => NOW)(account, ctx)
    expect(calls.some((call) => call.operation === "tasks.list_task_lists")).toBe(false)
    expect(calls[0]?.input["filter"]).toBe(JSON.stringify({ state: "UNCOMPLETED", includeDeleted: false }))
    expect(calls[1]?.input["pageToken"]).toBe(PAGES.tasks)
    const items = answer.data["items"] as Array<{ id: string; text: string; note?: string }>
    expect(items).toHaveLength(50)
    expect(items[0]).toEqual({ id: "task-notes-only", text: "Only note body" })
  })
})

describe("gmailAttention payload headers, NOT_FOUND handling and id validation", () => {
  it("parses payload.headers arrays, skips NOT_FOUND, short-circuits redacted entries, and rejects id mismatch", async () => {
    const secret = ["ghp_", "abcdefghijklmnopqrstuvwxyz1234567890"].join("")
    const { runtime, calls } = stubRuntime((operation, input) => {
      if (operation === "gmail.search_threads") {
        return {
          threads: [
            {
              id: "thr-secret",
              messages: [{ id: "m-s", internalDate: String(NOW), payload: { headers: [{ name: "Subject", value: secret }] } }],
            },
            { id: "thr-gone" },
            { id: "thr-ok" },
          ],
        }
      }
      if (input["threadId"] === "thr-gone") throw new GwsError("NOT_FOUND", "deleted")
      return {
        id: "thr-ok",
        messages: [
          {
            id: "m-ok",
            internalDate: String(NOW),
            payload: {
              headers: [
                { name: "Subject", value: "REST header subject" },
                { name: "From", value: "Ana <ana@example.test>" },
              ],
            },
          },
        ],
      }
    })

    const answer = await gmailAttention(runtime, () => NOW)(account, ctx)
    expect(answer.data.items).toHaveLength(1)
    expect(answer.data.items[0]).toMatchObject({ id: "thr-ok", title: "REST header subject", from: "Ana" })
    // Secret-bearing search entry must not trigger an extra hydration call.
    expect(calls.filter((call) => call.operation === "gmail.get_thread").map((call) => call.input["threadId"])).toEqual(["thr-gone", "thr-ok"])

    const mismatch = stubRuntime((operation) =>
      operation === "gmail.search_threads"
        ? { threads: [{ id: "thr-want" }] }
        : { id: "thr-other", messages: [{ id: "m-1", internalDate: String(NOW), subject: "Wrong" }] },
    )
    await expect(gmailAttention(mismatch.runtime, () => NOW)(account, ctx)).rejects.toMatchObject({ code: "GWS_UNAVAILABLE" })
  })
})

describe("calendar zone matching and agenda pagination", () => {
  it("selects the target calendar's timeZone and pages through >100 agenda events", async () => {
    expect(
      calendarZoneOf(
        [
          { id: "other@example.test", timeZone: "Asia/Tokyo" },
          { id: "work@example.test", timeZone: "Europe/London", primary: true },
        ],
        "primary",
      ),
    ).toBe("Europe/London")
    expect(calendarZoneOf([{ id: "other@example.test", timeZone: "Asia/Tokyo" }], "missing@example.test")).toBe("UTC")

    const { runtime, calls } = stubRuntime((operation, input) => {
      if (operation === "calendar.list_calendars") {
        return {
          calendars: [
            { id: "other@example.test", timeZone: "Asia/Tokyo" },
            { id: "team@example.test", timeZone: "America/New_York" },
          ],
        }
      }
      if (input["pageToken"] === undefined) {
        return {
          items: [
            {
              id: "evt-1",
              summary: "Morning",
              start: { dateTime: "2026-12-27T14:00:00Z" },
              end: { dateTime: "2026-12-27T15:00:00Z" },
            },
          ],
          nextPageToken: PAGES.agenda,
        }
      }
      return {
        items: [
          {
            id: "evt-2",
            summary: "Afternoon",
            start: { dateTime: "2026-12-27T16:00:00Z" },
            end: { dateTime: "2026-12-27T17:00:00Z" },
          },
        ],
      }
    })

    const answer = await calendarToday(runtime, () => NOW)(account, ctx, "team@example.test")
    const eventCalls = calls.filter((call) => call.operation === "calendar.list_events")
    expect(eventCalls).toHaveLength(2)
    expect(eventCalls[0]?.input["timeZone"]).toBe("America/New_York")
    expect(eventCalls[0]?.input["eventType"]).toEqual(["default", "outOfOffice", "focusTime"])
    expect(eventCalls[1]?.input["pageToken"]).toBe(PAGES.agenda)
    expect((answer.data["items"] as Array<{ id: string }>).map((item) => item.id)).toEqual(["evt-1", "evt-2"])

    // calendarEvents also uses the requested calendar's own zone instead of the first listed calendar.
    const feed = await calendarEvents(runtime, account, { source: "calendar", limit: 10, scope: { calendars: ["team@example.test"] } }, ctx, NOW)
    expect(feed.source).toBe("calendar")
    const lastEventCall = calls.filter((call) => call.operation === "calendar.list_events").at(-1)
    expect(lastEventCall?.input["calendarId"]).toBe("team@example.test")
    expect(calendarZoneOf([{ id: "a", timeZone: "Asia/Tokyo" }], "b")).toBe("UTC")
  })
})

describe("beta.5 review follow-ups", () => {
  it("preserves timeless SENT messages, trims plain-object header names, skips DRAFT targets, and refuses empty target ids", async () => {
    const facts = replyThreadFacts({
      id: "thr-timeless",
      messages: [
        { id: "m-in", internalDate: String(NOW), from: "alice@example.test", to: "me@example.test", labels: ["INBOX"] },
        { id: "m-sent-no-time", payload: { headers: { " From ": "me@example.test" } }, labels: ["SENT"] },
      ],
    })
    expect(facts?.messages).toHaveLength(2)
    expect(facts?.messages.find((msg) => msg.id === "m-sent-no-time")?.from).toBe("me@example.test")

    const timelessMissingFrom = stubRuntime(() => ({
      id: "thr-timeless-missing",
      messages: [
        { id: "m-in", internalDate: String(NOW), from: "alice@example.test", to: "me@example.test", labels: ["INBOX"] },
        { id: "m-sent", labels: ["SENT"] },
      ],
    }))
    await expect(replyMail(timelessMissingFrom.runtime).plan(account, { threadId: "thr-timeless-missing", body: "Hi", replyAll: true }, ctx)).rejects.toThrow("missing or unreadable From header")

    const withDraft = stubRuntime(() => ({
      id: "thr-draft",
      messages: [
        { id: "m-in", internalDate: String(NOW - 1_000), from: "alice@example.test", to: "me@example.test", subject: "Real", labels: ["INBOX"] },
        { id: "m-draft", internalDate: String(NOW), from: "me@example.test", to: "nobody@example.test", subject: "Draft", labels: ["DRAFT"] },
      ],
    }))
    const draftPlan = await replyMail(withDraft.runtime).plan(account, { threadId: "thr-draft", body: "Reply" }, ctx)
    expect(draftPlan.output.to).toEqual(["alice@example.test"])

    const draftOnly = stubRuntime(() => ({
      id: "thr-draft-only",
      messages: [{ id: "m-draft-only", internalDate: String(NOW), from: "me@example.test", to: "alice@example.test", subject: "Draft", labels: ["DRAFT"] }],
    }))
    await expect(replyMail(draftOnly.runtime).plan(account, { threadId: "thr-draft-only", body: "Reply" }, ctx)).rejects.toThrow("contains only draft messages")

    const multiHeaders = replyThreadFacts({
      id: "thr-multi",
      messages: [
        {
          id: "m-multi",
          internalDate: String(NOW),
          payload: {
            headers: [
              { name: "From", value: "alice@example.test" },
              { name: "To", value: "bob@example.test" },
              { name: "To", value: "carol@example.test" },
              { name: "Cc", value: "dan@example.test" },
              { name: "Cc", value: "eve@example.test" },
            ],
          },
          labels: ["INBOX"],
        },
      ],
    })
    expect(multiHeaders?.newest.to).toBe("bob@example.test, carol@example.test")
    expect(multiHeaders?.newest.cc).toBe("dan@example.test, eve@example.test")

    const multiReplyStub = stubRuntime(() => ({
      id: "thr-multi-reply",
      messages: [
        {
          id: "m-multi",
          internalDate: String(NOW),
          payload: {
            headers: [
              { name: "From", value: "alice@example.test" },
              { name: "To", value: "bob@example.test" },
              { name: "To", value: "carol@example.test" },
              { name: "Cc", value: "dan@example.test" },
              { name: "Cc", value: "eve@example.test" },
            ],
          },
          labels: ["INBOX"],
        },
      ],
    }))
    const multiReply = await replyMail(multiReplyStub.runtime).plan(account, { threadId: "thr-multi-reply", body: "Hi all", replyAll: true }, ctx)
    expect(multiReply.output.to).toEqual(["alice@example.test", "bob@example.test", "carol@example.test", "dan@example.test", "eve@example.test"])

    const emptyId = stubRuntime(() => ({
      id: "thr-empty-id",
      messages: [{ id: "", internalDate: String(NOW), from: "alice@example.test", to: "me@example.test", labels: ["INBOX"] }],
    }))
    await expect(replyMail(emptyId.runtime).plan(account, { threadId: "thr-empty-id", body: "Hi" }, ctx)).rejects.toThrow("no readable message id")
  })

  it("propagates serialised CANCELLED errors and rejects whitespace-only timeZone and non-string note", async () => {
    const cancelled = stubRuntime(() => {
      throw new Error("CANCELLED: stopped")
    })
    await expect(
      new TypedRunner(cancelled.runtime).preview(CALENDAR_RSVP, "plan_calendar_rsvp", { eventId: "evt-1", responseStatus: "accepted" }, account, ctx),
    ).rejects.toThrow("CANCELLED")

    const ok = stubRuntime(() => ({ id: "evt-1", organizer: { email: "org@example.test" } }))
    await expect(
      new TypedRunner(ok.runtime).preview(
        CALENDAR_PROPOSE_TIME,
        "plan_calendar_propose_time",
        { eventId: "evt-1", startTime: "2026-12-29T10:00:00Z", endTime: "2026-12-29T10:30:00Z", timeZone: "   " },
        account,
        ctx,
      ),
    ).rejects.toThrow("valid IANA time zone")

    await expect(
      new TypedRunner(ok.runtime).preview(
        CALENDAR_PROPOSE_TIME,
        "plan_calendar_propose_time",
        { eventId: "evt-1", startTime: "2026-12-29T10:00:00Z", endTime: "2026-12-29T10:30:00Z", note: 123 as unknown as string },
        account,
        ctx,
      ),
    ).rejects.toThrow("must be a string")

    // Sanity check invalid Drive cursor combination.
    const badDriveCursor = encodeBoundCursor(
      { plugin: "gws", source: "drive", account },
      { a: NOW, q: "0".repeat(16), d: true, w: NOW },
    )
    await expect(driveEvents(ok.runtime, account, { source: "drive", cursor: badDriveCursor, limit: 10 }, ctx, NOW)).rejects.toMatchObject({ code: "CURSOR_INVALID" })
  })
})
