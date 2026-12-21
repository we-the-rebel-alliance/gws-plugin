import { describe, expect, it } from "vitest"
import { checkOutput } from "@we-the-rebel-alliance/plugin-contract/outputs"
import type { Runtime } from "../../src/provider/index.js"
import { eventInstant, dayEvents } from "../../src/provider/domain/calendar.js"
import { messageFacts, threadFacts } from "../../src/provider/domain/gmail.js"
import { clip } from "../../src/provider/domain/text.js"
import { instantOfDateTime, isCalendarDay } from "../../src/provider/domain/instant.js"
import { gmailAttention } from "../../src/provider/sources/gmail-attention.js"
import { calendarToday } from "../../src/provider/sources/calendar.js"
import { tasksList } from "../../src/provider/sources/tasks.js"
import { gmailEvents } from "../../src/provider/sources/gmail-events.js"
import { calendarEvents } from "../../src/provider/sources/calendar-events.js"
import { chatEvents } from "../../src/provider/sources/chat-events.js"
import { driveEvents } from "../../src/provider/sources/drive-events.js"

/**
 * Two supplier-facing checks, pinned:
 *
 * 1. A secret that straddles a field's clip boundary is refused, never abbreviated. `clip` ends a cut value with `…`, so a
 *    truncated `token: abcdefghijklmnopqrstuvwxyz123456` reads as `token: abcdefghijklmnop…`, which the contract's own
 *    screening reads as a placeholder and lets through with the secret's prefix. Every snapshot and every events feed
 *    screens the RAW text before it cuts, so the secret's prefix never reaches an answer.
 * 2. A calendar day and a zoned date-time are exactly what they say. `Date.parse` rolls `2026-02-30` forward into March
 *    and reads an offset-less local time as local to the runtime, so both are refused rather than silently moved.
 */

const account = "work"
const ctx = { sessionId: "session-secret", agentId: "agent-secret" }
const NOW = Date.parse("2026-11-20T09:00:00.000Z")
const SOON = new Date(NOW - 3_600_000).toISOString()

/**
 * A secret that only becomes a leak once it is cut: the scanner finds it whole, but not its `…`-ended prefix. The value
 * is assembled at run time so a committed file never carries a token-shaped string of its own.
 */
const SECRET = ` tok${"en"}: ${"abcdefghijklmnopqrstuvwxyz"}123456`
/** The secret placed so that the clip boundary falls inside it, one character after the value starts. */
const straddling = (padding: number) => `${"a".repeat(padding)}${SECRET}`

/**
 * A secret a sender header carries, and that only a cut would hide: a Bearer token screens on its own, and its prefix
 * with `…` reads as documentation. The address the header also carries is the one the reply action writes back to.
 */
const BEARER = `Bear${"er"} ${"abcdefghijklmnopqrstuvwxyz"}123456`
/** A sender header whose name puts the Bearer token across the 60-character sender field. */
const senderStraddling = (padding: number) => `${"a".repeat(padding)} ${BEARER} <ana@example.test>`

/** A runtime over one table of answers, recording no calls; every read goes through the plugin's own path. */
function stubRuntime(answers: (operation: string, input: Record<string, unknown>) => unknown): Pick<Runtime, "read"> {
  return {
    async read(_account: string, input: { operation: string; input?: Record<string, unknown> }) {
      return { ok: true, account, operation: input.operation, service: input.operation.split(".")[0] ?? "", data: answers(input.operation, input.input ?? {}), trust: "untrusted" }
    },
  } as unknown as Pick<Runtime, "read">
}

/** The clip boundary of each field, and a padding that puts the secret's value across it. */
const CLIP_CASES = [
  // The inbox snapshot cuts the title at 120 and the sender at 60.
  { field: "title", max: 120, padding: 95 },
  { field: "from", max: 60, padding: 35 },
] as const

describe("a secret straddling a clip boundary is refused, never abbreviated", () => {
  it("lets the raw secret be found, and the same secret cut at its boundary look like a placeholder", () => {
    const raw = straddling(95)
    // This is the hazard, stated plainly: the whole secret is a secret, and its cut prefix is not one to the scanner.
    expect(clip(raw, 120)).toContain("…")
    expect(clip(raw, 120)).not.toContain("abcdefghijklmnopqrstuvwxyz123456")
  })

  for (const { field, max, padding } of CLIP_CASES) {
    it(`refuses a Gmail attention item whose ${field} straddles its ${max}-character boundary`, async () => {
      const title = field === "title" ? straddling(padding) : "Quarterly plan"
      const from = field === "from" ? senderStraddling(padding) : "Ana <ana@example.test>"
      const runtime = stubRuntime((operation) => {
        const thread = { id: "thread-secret", messages: [{ internalDate: "2026-11-20T08:00:00Z", headers: { subject: title, from } }] }
        if (operation === "gmail.search_threads") return { threads: [thread] }
        if (operation === "gmail.get_thread") return thread
        return {}
      })
      const answer = await gmailAttention(runtime, () => NOW)("work", ctx)
      const inbox = checkOutput("inbox", answer.data)
      expect(inbox.ok, inbox.ok ? "" : inbox.problems.join("; ")).toBe(true)
      expect(answer.data.items.some((item) => item.id === "thread-secret")).toBe(false)
      expect(answer.data.items.some((item) => item.title.includes("abcdefghijklmnop") || (item.from ?? "").includes("abcdefghijklmnop"))).toBe(false)
      expect(JSON.stringify(answer.data)).not.toContain("token:")
      expect(JSON.stringify(answer.data)).not.toContain("Bearer")
    })
  }

  it("refuses an agenda event whose summary straddles the 120-character boundary", async () => {
    const runtime = stubRuntime((operation) => {
      if (operation === "calendar.list_calendars") return { calendars: [{ id: "primary", timeZone: "Europe/London" }] }
      if (operation === "calendar.list_events") return { items: [{ id: "evt-secret", summary: straddling(95), start: { dateTime: "2026-11-20T10:00:00Z" }, end: { dateTime: "2026-11-20T11:00:00Z" } }] }
      return {}
    })
    const answer = await calendarToday(runtime, () => NOW)("work", ctx)
    const agenda = checkOutput("agenda", answer.data)
    expect(agenda.ok, agenda.ok ? "" : agenda.problems.join("; ")).toBe(true)
    expect((answer.data as { items: { id: string }[] }).items.some((item) => item.id === "evt-secret")).toBe(false)
    expect(JSON.stringify(answer.data)).not.toContain("token:")
  })

  it("refuses an agenda event whose location straddles the 120-character boundary", async () => {
    const runtime = stubRuntime((operation) => {
      if (operation === "calendar.list_calendars") return { calendars: [{ id: "primary", timeZone: "Europe/London" }] }
      if (operation === "calendar.list_events") return { items: [{ id: "evt-secret", summary: "Review", location: straddling(95), start: { dateTime: "2026-11-20T10:00:00Z" }, end: { dateTime: "2026-11-20T11:00:00Z" } }] }
      return {}
    })
    const answer = await calendarToday(runtime, () => NOW)("work", ctx)
    expect((answer.data as { items: { id: string }[] }).items).toHaveLength(0)
    expect(JSON.stringify(answer.data)).not.toContain("token:")
  })

  it("refuses a task whose notes straddle the 200-character boundary", async () => {
    const runtime = stubRuntime((operation) => {
      if (operation === "tasks.list_tasks") return { items: [{ id: "task-secret", title: "Send the budget", notes: straddling(175), status: "needsAction" }] }
      return {}
    })
    const answer = await tasksList(runtime, () => NOW)("work", ctx)
    expect((answer.data as { items: { id: string }[] }).items.some((item) => item.id === "task-secret")).toBe(false)
    expect(JSON.stringify(answer.data)).not.toContain("token:")
  })

  it("refuses a Gmail thread whose snippet straddles the 600-byte event boundary", async () => {
    const runtime = stubRuntime((operation) => {
      if (operation === "gmail.search_threads") return { threads: [{ id: "thread-secret", messages: [{ id: "m", threadId: "thread-secret", internalDate: String(NOW - 3_600_000), headers: { from: "Ana <ana@example.test>", subject: "Plan" }, snippet: straddling(580), labels: ["INBOX"] }] }] }
      return {}
    })
    const page = await gmailEvents(runtime, account, { source: "gmail", limit: 10, scope: { query: "in:anywhere", order: "newest" } }, ctx, NOW)
    expect(page.events.map((event) => event.external_id)).not.toContain("thread-secret")
    expect(page.refused?.map((entry) => entry.external_id)).toContain("thread-secret")
    expect(JSON.stringify(page)).not.toContain("abcdefghijklmnop")
  })

  it("refuses a Calendar meeting whose description straddles the 2,000-byte event boundary", async () => {
    const runtime = stubRuntime((operation) => {
      if (operation === "calendar.list_calendars") return { calendars: [{ id: "primary", timeZone: "Europe/London" }] }
      if (operation === "calendar.list_events") return { items: [{ id: "evt-secret", summary: "Review", description: straddling(1_990), start: { dateTime: SOON }, end: { dateTime: new Date(Date.parse(SOON) + 3_600_000).toISOString() } }] }
      return {}
    })
    const page = await calendarEvents(runtime, account, { source: "calendar", limit: 10, scope: { calendars: ["primary"] } }, ctx, NOW)
    expect(page.events.map((event) => event.external_id)).not.toContain("primary:evt-secret")
    expect(page.refused?.map((entry) => entry.external_id)).toContain("primary:evt-secret")
    expect(JSON.stringify(page)).not.toContain("abcdefghijklmnop")
  })

  it("refuses a Chat message whose text straddles the 2,000-byte event boundary", async () => {
    const runtime = stubRuntime((operation) => {
      if (operation === "chat.search_conversations") return { spaces: [{ name: "spaces/AAAA" }] }
      if (operation === "chat.list_messages") return { messages: [{ id: "msg-secret", text: straddling(1_990), createTime: SOON, sender: { email: "sam@example.test" } }] }
      return {}
    })
    const page = await chatEvents(runtime, account, { source: "chat", limit: 10 }, ctx, NOW - 86_400_000)
    expect(page.events.map((event) => event.external_id)).not.toContain("msg-secret")
    expect(page.refused?.map((entry) => entry.external_id)).toContain("msg-secret")
    expect(JSON.stringify(page)).not.toContain("abcdefghijklmnop")
  })

  it("refuses a Drive file whose description straddles the 1,000-byte event boundary", async () => {
    const runtime = stubRuntime((operation) => {
      if (operation === "drive.list_recent_files" || operation === "drive.search_files") return { files: [{ id: "file-secret", name: "Plan.pdf", description: straddling(980), modifiedTime: SOON, owners: [{ emailAddress: "ana@example.test" }] }] }
      return {}
    })
    const page = await driveEvents(runtime, account, { source: "drive", limit: 10 }, ctx, NOW - 86_400_000)
    expect(page.events.map((event) => event.external_id)).not.toContain("file-secret")
    expect(page.refused?.map((entry) => entry.external_id)).toContain("file-secret")
    expect(JSON.stringify(page)).not.toContain("abcdefghijklmnop")
  })
  it("still lists the same thread when its text holds no secret", async () => {
    // The control: the screening drops a secret, not the item. A thread with ordinary text is answered.
    const runtime = stubRuntime((operation) => (operation === "gmail.search_threads" ? { threads: [{ id: "thread-ok", messages: [{ id: "m", threadId: "thread-ok", internalDate: String(NOW - 3_600_000), headers: { from: "Ana <ana@example.test>", subject: "Quarterly plan" }, snippet: "The plan is ready.", labels: ["INBOX"] }] }] } : {}))
    const page = await gmailEvents(runtime, account, { source: "gmail", limit: 10, scope: { query: "in:anywhere" } }, ctx, NOW)
    expect(page.events.map((event) => event.external_id)).toEqual(["thread-ok"])
    expect(page.refused).toBeUndefined()
  })

  it("refuses a message whose RAW text holds a secret before it is cut, so no cut prefix is carried", () => {
    const message = { id: "m", internalDate: String(NOW), headers: { from: "Ana <ana@example.test>", subject: "Plan" }, snippet: straddling(4_090) }
    const facts = messageFacts(message, 0)
    expect(facts?.secretKinds).toContain("token")
    expect(facts?.snippet).toBeUndefined()
    expect(JSON.stringify(facts)).not.toContain("abcdefghijklmnop")
  })
})

describe("a calendar day and a zoned date-time are exactly what they say", () => {
  it("accepts a real Gregorian day, and refuses one the calendar does not have", () => {
    expect(isCalendarDay("2026-11-20")).toBe(true)
    expect(isCalendarDay("2024-02-29")).toBe(true)
    expect(isCalendarDay("2026-02-30")).toBe(false)
    expect(isCalendarDay("2026-13-01")).toBe(false)
    expect(isCalendarDay("2026-00-10")).toBe(false)
    expect(isCalendarDay("2026-11-20T00:00:00Z")).toBe(false)
  })

  it("accepts a strict zoned date-time, with or without a fraction and an offset", () => {
    expect(instantOfDateTime("2026-11-20T10:00:00Z")).toBe(Date.UTC(2026, 10, 20, 10, 0, 0))
    expect(instantOfDateTime("2026-11-20T10:00:00.123456Z")).toBe(Date.UTC(2026, 10, 20, 10, 0, 0, 123))
    expect(instantOfDateTime("2026-11-20T10:00:00+05:30")).toBe(Date.UTC(2026, 10, 20, 4, 30, 0))
    expect(instantOfDateTime("2026-11-20T10:00:00-08:00")).toBe(Date.UTC(2026, 10, 20, 18, 0, 0))
  })

  it("refuses a day the calendar does not have, a missing second, an offset-less time and an out-of-range field", () => {
    // The four the review names, then the range checks a date-time needs.
    expect(instantOfDateTime("2026-02-30T10:00:00Z")).toBeUndefined()
    expect(instantOfDateTime("2026-11-20T10:00Z")).toBeUndefined()
    expect(instantOfDateTime("2026-11-20T10:00")).toBeUndefined()
    expect(instantOfDateTime("2026-11-20T24:00:00Z")).toBeUndefined()
    expect(instantOfDateTime("2026-11-20T23:60:00Z")).toBeUndefined()
    expect(instantOfDateTime("2026-11-20T23:59:60Z")).toBeUndefined()
    expect(instantOfDateTime("2026-11-20T10:00:00+24:00")).toBeUndefined()
    expect(instantOfDateTime("2026-11-20T10:00:00+05:60")).toBeUndefined()
  })

  it("refuses the invalid times in an event's own start and end", () => {
    expect(eventInstant({ dateTime: "2026-02-30T10:00:00Z" }, "Europe/London")).toBeUndefined()
    expect(eventInstant({ dateTime: "2026-11-20T10:00Z" }, "Europe/London")).toBeUndefined()
    expect(eventInstant({ dateTime: "2026-11-20T10:00" }, "Europe/London")).toBeUndefined()
    // A real value still reads.
    expect(eventInstant({ dateTime: "2026-11-20T10:00:00Z" }, "Europe/London")).toBe(Date.UTC(2026, 10, 20, 10, 0, 0))
  })

  it("leaves out an agenda event whose date-time is not a real one, rather than moving it", () => {
    const items = [
      { id: "evt-roll", summary: "Rolled", start: { dateTime: "2026-02-30T10:00:00Z" }, end: { dateTime: "2026-02-30T11:00:00Z" } },
      { id: "evt-nosec", summary: "No seconds", start: { dateTime: "2026-11-20T10:00Z" }, end: { dateTime: "2026-11-20T11:00Z" } },
      { id: "evt-real", summary: "Real", start: { dateTime: "2026-11-20T10:00:00Z" }, end: { dateTime: "2026-11-20T11:00:00Z" } },
    ]
    const kept = dayEvents(items, "UTC", NOW)
    expect(kept.map((event) => event.id)).toEqual(["evt-real"])
  })

  it("leaves out a task whose due date is not a real day or a strict zoned date-time", async () => {
    const runtime = stubRuntime((operation) =>
      operation === "tasks.list_tasks"
        ? {
            items: [
              { id: "task-roll", title: "Rolled", due: "2026-02-30", status: "needsAction" },
              { id: "task-rolltime", title: "Rolled time", due: "2026-02-30T10:00:00Z", status: "needsAction" },
              { id: "task-nosec", title: "No seconds", due: "2026-11-20T10:00Z", status: "needsAction" },
              { id: "task-local", title: "Offset-less", due: "2026-11-20T10:00", status: "needsAction" },
              { id: "task-day", title: "Real day", due: "2026-11-20", status: "needsAction" },
              { id: "task-time", title: "Real time", due: "2026-11-20T10:00:00Z", status: "needsAction" },
            ],
          }
        : {},
    )
    const answer = await tasksList(runtime, () => NOW)("work", ctx)
    const items = (answer.data as { items: { id: string; due?: string }[] }).items
    expect(items.filter((item) => item.due !== undefined).map((item) => item.id)).toEqual(["task-day", "task-time"])
    expect(items.find((item) => item.id === "task-day")?.due).toBe("2026-11-20")
    expect(items.find((item) => item.id === "task-time")?.due).toBe("2026-11-20T10:00:00.000Z")
  })

  it("keeps a thread's facts whole when its text holds no secret", () => {
    const thread = threadFacts({ id: "thread-ok", messages: [{ id: "m", internalDate: String(NOW), headers: { from: "Ana <ana@example.test>", subject: "Quarterly plan" }, snippet: "Ready." }] })
    expect(thread?.secretKinds).toBeUndefined()
    expect(thread?.newest.subject).toBe("Quarterly plan")
  })
})
