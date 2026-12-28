import { describe, expect, it } from "vitest"
import { createHash } from "node:crypto"
import { encodeBoundCursor } from "@we-the-rebel-alliance/plugin-contract/cursor"
import type { Runtime } from "../../src/provider/index.js"
import { GwsError } from "../../src/provider/errors.js"
import { GMAIL_DEFAULT_QUERY, gmailEvents } from "../../src/provider/sources/gmail-events.js"
import { calendarEvents } from "../../src/provider/sources/calendar-events.js"

const account = "work"
const ctx = { sessionId: "session-window", agentId: "agent-window" }
const DAY = 24 * 60 * 60 * 1000
const OVERLAP_MS = 60_000
const MAX_DATE_MS = 8_640_000_000_000_000
const NOW = Date.parse("2026-12-27T12:00:00.000Z")

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16)
}

function calDigest(calendars: readonly string[]): string {
  return digest([...calendars].sort().join("\0"))
}

function mailThread(id: string, at: number, labels: readonly string[] = ["INBOX"], snippet = `Snippet ${id}`) {
  return {
    id,
    threadId: id,
    messages: [
      {
        id: `message-${id}`,
        threadId: id,
        internalDate: String(at),
        headers: {
          from: "Ana Silva <ana.silva@example.test>",
          to: "Sam Okafor <sam.okafor@example.test>",
          subject: `Subject ${id}`,
        },
        snippet,
        labelIds: [...labels],
      },
    ],
  }
}

function parseAfterSeconds(query: string): number | undefined {
  const match = /(?:^|\s)after:(\d+)(?:\s|$)/u.exec(query)
  return match === null ? undefined : Number(match[1])
}

function expectedAfter(ms: number): number {
  return Math.max(0, Math.floor(ms / 1000) - 1)
}

function stubRuntime(answers: (operation: string, input: Record<string, unknown>) => Record<string, unknown>): {
  runtime: Pick<Runtime, "read">
  calls: { operation: string; input: Record<string, unknown> }[]
} {
  const calls: { operation: string; input: Record<string, unknown> }[] = []
  const runtime = {
    async read(_account: string, input: { operation: string; input?: Record<string, unknown> }) {
      calls.push({ operation: input.operation, input: input.input ?? {} })
      return {
        ok: true,
        account,
        operation: input.operation,
        service: input.operation.split(".")[0] ?? "",
        data: answers(input.operation, input.input ?? {}),
        trust: "untrusted",
      }
    },
  } as unknown as Pick<Runtime, "read">
  return { runtime, calls }
}

function gmailCursor(state: Record<string, unknown>, scope?: Readonly<Record<string, string | readonly string[]>>): string {
  return encodeBoundCursor(
    { plugin: "gws", source: "gmail", account, ...(scope === undefined ? {} : { scope }) },
    state,
  )
}

function calendarCursor(state: Record<string, unknown>, scope?: Readonly<Record<string, string | readonly string[]>>): string {
  return encodeBoundCursor(
    { plugin: "gws", source: "calendar", account, ...(scope === undefined ? {} : { scope }) },
    state,
  )
}

describe("gmail search window bounds", () => {
  it("passes an after: lower bound to gmail.search_threads and stops at the window", async () => {
    const since = NOW - 90 * DAY
    // 200 threads across 2 years, newest first: only the newest 5 fall inside the last 90 days.
    const mailbox = Array.from({ length: 200 }, (_, index) => {
      const age = index < 5 ? (index + 1) * DAY : 95 * DAY + index * 3 * DAY
      return mailThread(`thread-${index}`, NOW - age)
    })
    const { runtime, calls } = stubRuntime((operation, input) => {
      if (operation !== "gmail.search_threads") return mailbox[0]!
      const query = String(input["query"] ?? "")
      const after = parseAfterSeconds(query)
      const matching = after === undefined ? mailbox : mailbox.filter((item) => Number(item.messages[0]!.internalDate) >= after * 1000)
      const offset = input["pageToken"] === undefined ? 0 : Number(input["pageToken"])
      const page = matching.slice(offset, offset + 50)
      const next = offset + 50 < matching.length ? String(offset + 50) : undefined
      return { threads: page, ...(next === undefined ? {} : { nextPageToken: next }) }
    })

    const result = await gmailEvents(runtime, account, { source: "gmail", since, limit: 100, scope: { query: "in:inbox", order: "newest" } }, ctx, NOW)
    const searchCalls = calls.filter((call) => call.operation === "gmail.search_threads")
    expect(searchCalls).toHaveLength(1)
    expect(String(searchCalls[0]?.input["query"] ?? "")).toBe(`in:inbox after:${expectedAfter(since)}`)
    expect(result.events).toHaveLength(5)
    expect(result.more).toBe(false)
  })

  it("wraps OR and pipe queries before appending after: and clamps since: 0 to after:0", async () => {
    const since = NOW - 7 * DAY
    const { runtime, calls } = stubRuntime((operation) => (operation === "gmail.search_threads" ? { threads: [] } : {}))
    await gmailEvents(runtime, account, { source: "gmail", since, limit: 10, scope: { query: "from:ana@example.test OR from:rui@example.test" } }, ctx, NOW)
    expect(String(calls[0]?.input["query"] ?? "")).toBe(`(from:ana@example.test OR from:rui@example.test) after:${expectedAfter(since)}`)

    await gmailEvents(runtime, account, { source: "gmail", since, limit: 10, scope: { query: "from:ana@example.test | from:rui@example.test" } }, ctx, NOW)
    expect(String(calls[1]?.input["query"] ?? "")).toBe(`(from:ana@example.test | from:rui@example.test) after:${expectedAfter(since)}`)

    await gmailEvents(runtime, account, { source: "gmail", since: 0, limit: 10, scope: { query: "in:inbox" } }, ctx, NOW)
    expect(String(calls[2]?.input["query"] ?? "")).toBe("in:inbox after:0")
  })

  it("stops walking nextPageToken on a clean newest-first page strictly older than the rounding buffer", async () => {
    const since = NOW - 7 * DAY
    const recent = [mailThread("recent-1", NOW - DAY)]
    const oldPage = [mailThread("old-1", NOW - 10 * DAY), mailThread("old-2", NOW - 20 * DAY)]
    const { runtime, calls } = stubRuntime((operation, input) => {
      if (operation !== "gmail.search_threads") return recent[0]!
      if (input["pageToken"] === undefined) return { threads: recent, nextPageToken: "page-2" }
      if (input["pageToken"] === "page-2") return { threads: oldPage, nextPageToken: "page-3" }
      return { threads: [mailThread("ancient", NOW - 365 * DAY)] }
    })

    const first = await gmailEvents(runtime, account, { source: "gmail", since, limit: 50, scope: { query: "in:inbox", order: "newest" } }, ctx, NOW)
    expect(first.more).toBe(true)
    const second = await gmailEvents(runtime, account, { source: "gmail", cursor: first.cursor, limit: 50, scope: { query: "in:inbox", order: "newest" } }, ctx, NOW)
    expect(second.events).toEqual([])
    expect(second.more).toBe(false)
    expect(calls.filter((call) => call.operation === "gmail.search_threads")).toHaveLength(2)

    const poll = await gmailEvents(runtime, account, { source: "gmail", cursor: second.cursor, limit: 50, scope: { query: "in:inbox", order: "newest" } }, ctx, NOW + 5 * 60_000)
    expect(poll.more).toBe(false)
    expect(parseAfterSeconds(String(calls.at(-1)?.input["query"] ?? ""))).toBe(expectedAfter(NOW - OVERLAP_MS))
  })

  it("does not trigger pastWindow when a page contains noise, refused threads, rounding-buffer threads, failures, or order: oldest", async () => {
    const since = NOW - 7 * DAY
    const old = mailThread("old-1", NOW - 10 * DAY)
    const noise = mailThread("noise-1", NOW - 1_000, ["CATEGORY_PROMOTIONS"])
    const secret = ["ghp", "123456789012345678901234567890123456"].join("_")
    const refused = mailThread("secret-1", NOW - 1_000, ["INBOX"], `token=${secret}`)
    const inBuffer = mailThread("buffer-1", expectedAfter(since) * 1000 + 250)
    const exactBuffer = mailThread("buffer-exact", expectedAfter(since) * 1000)
    const strictlyBefore = mailThread("before-1", expectedAfter(since) * 1000 - 1)

    const cases: { name: string; page: Record<string, unknown>[]; order?: "newest" | "oldest" }[] = [
      { name: "noise thread", page: [noise, old] },
      { name: "refused secret thread", page: [refused, old] },
      { name: "rounding buffer thread", page: [inBuffer] },
      { name: "exact rounding buffer boundary", page: [exactBuffer] },
      { name: "oldest order", page: [old], order: "oldest" },
    ]
    for (const scenario of cases) {
      const { runtime } = stubRuntime((operation, input) => {
        if (operation !== "gmail.search_threads") return old
        if (input["pageToken"] === undefined) return { threads: scenario.page, nextPageToken: "p2" }
        return { threads: [mailThread("valid-on-p2", NOW - DAY)] }
      })
      const first = await gmailEvents(
        runtime,
        account,
        { source: "gmail", since, limit: 50, scope: { query: "in:inbox", order: scenario.order ?? "newest" } },
        ctx,
        NOW,
      )
      expect(first.more, scenario.name).toBe(true)
      const second = await gmailEvents(
        runtime,
        account,
        { source: "gmail", cursor: first.cursor, limit: 50, scope: { query: "in:inbox", order: scenario.order ?? "newest" } },
        ctx,
        NOW,
      )
      expect(second.events.map((event) => event.external_id), scenario.name).toEqual(["valid-on-p2"])
    }

    const { runtime: failRuntime } = stubRuntime((operation, input) => {
      if (operation === "gmail.search_threads") {
        if (input["pageToken"] === undefined) return { threads: [old, { id: "flaky" }], nextPageToken: "p2" }
        return { threads: [] }
      }
      throw new GwsError("RATE_LIMITED", "synthetic")
    })
    const failedPage = await gmailEvents(failRuntime, account, { source: "gmail", since, limit: 50, scope: { query: "in:inbox", order: "newest" } }, ctx, NOW)
    expect(failedPage.more).toBe(true)
    expect(failedPage.failed).toEqual([{ external_id: "flaky", code: "RATE_LIMITED", kept: true }])

    // Strictly older than the rounding buffer (lowerBoundMs - 1) does stop cleanly.
    const { runtime: beforeRuntime } = stubRuntime((operation, input) => {
      if (operation !== "gmail.search_threads") return strictlyBefore
      if (input["pageToken"] === undefined) return { threads: [strictlyBefore], nextPageToken: "p2" }
      return { threads: [mailThread("should-not-read", NOW - DAY)] }
    })
    const stopped = await gmailEvents(beforeRuntime, account, { source: "gmail", since, limit: 50, scope: { query: "in:inbox", order: "newest" } }, ctx, NOW)
    expect(stopped.events).toEqual([])
    expect(stopped.more).toBe(false)
  })

  it("holds the cursor on limit: 0 instead of draining and clamps pre-1970 since into cursor bounds", async () => {
    const since = NOW - DAY
    const item = mailThread("keep-1", NOW - 1_000)
    const { runtime, calls } = stubRuntime((operation) => (operation === "gmail.search_threads" ? { threads: [item] } : item))
    const zero = await gmailEvents(runtime, account, { source: "gmail", since, limit: 0, scope: { query: "in:inbox" } }, ctx, NOW)
    expect(zero.events).toEqual([])
    expect(zero.more).toBe(true)
    const afterZero = await gmailEvents(runtime, account, { source: "gmail", cursor: zero.cursor, limit: 10, scope: { query: "in:inbox" } }, ctx, NOW)
    expect(afterZero.events.map((event) => event.external_id)).toEqual(["keep-1"])
    expect(afterZero.more).toBe(false)

    const pre1970 = Date.parse("1969-12-31T23:59:59.000Z")
    const first = await gmailEvents(runtime, account, { source: "gmail", since: pre1970, limit: 10, scope: { query: "in:inbox" } }, ctx, NOW)
    expect(first.more).toBe(false)
    expect(parseAfterSeconds(String(calls.filter((call) => call.operation === "gmail.search_threads").at(-1)?.input["query"] ?? ""))).toBe(0)
    const resumed = await gmailEvents(runtime, account, { source: "gmail", cursor: first.cursor, limit: 10, scope: { query: "in:inbox" } }, ctx, NOW + 5 * 60_000)
    expect(resumed.more).toBe(false)
  })

  it("refuses with TOO_LARGE instead of dropping valid events under refused[] envelope pressure", async () => {
    const since = NOW - DAY
    const secret = ["ghp", "123456789012345678901234567890123456"].join("_")
    // Fill just under 262,144 bytes with refused[] entries so build([]) fits while build([valid]) does not.
    const refusals = Array.from({ length: 466 }, (_, index) => mailThread(`r-${"x".repeat(480)}-${String(index).padStart(4, "0")}`, NOW - 1_000, ["INBOX"], `token=${secret}`))
    const valid = mailThread("valid-after-refusals", NOW - 500, ["INBOX"], "a".repeat(600))
    const { runtime } = stubRuntime((operation) => (operation === "gmail.search_threads" ? { threads: [...refusals, valid] } : valid))
    await expect(gmailEvents(runtime, account, { source: "gmail", since, limit: 50, scope: { query: "in:inbox" } }, ctx, NOW)).rejects.toMatchObject({
      code: "TOO_LARGE",
      message: expect.stringContaining("the page envelope cannot fit the next Gmail event"),
    })
  })
})

describe("gmail drained cursor advancement", () => {
  it("advances the window after a 90-day walk drains with a 60 s overlap and catches concurrent and skewed mail", async () => {
    const since = NOW - 90 * DAY
    const oldRecent = mailThread("old-1", NOW - 2 * DAY)
    const oldMid = mailThread("old-2", NOW - 45 * DAY)
    const skewedMail = mailThread("skewed", NOW - 20_000)
    const arrivedDuringWalk = mailThread("during-walk", NOW + 10_000)
    let page1Done = false
    const { runtime, calls } = stubRuntime((operation, input) => {
      if (operation !== "gmail.search_threads") return oldRecent
      const after = parseAfterSeconds(String(input["query"] ?? ""))
      const token = input["pageToken"]
      const pool = page1Done ? [arrivedDuringWalk, skewedMail, oldRecent, oldMid] : [oldRecent, oldMid]
      const matching = after === undefined ? pool : pool.filter((item) => Number(item.messages[0]!.internalDate) >= after * 1000)
      if (token === undefined && !page1Done) {
        page1Done = true
        return { threads: matching.filter((item) => item.id === "old-1"), nextPageToken: "p2" }
      }
      if (token === "p2") {
        return { threads: matching.filter((item) => item.id === "old-2") }
      }
      return { threads: matching }
    })

    const first = await gmailEvents(runtime, account, { source: "gmail", since, limit: 50, scope: { query: "in:inbox", order: "newest" } }, ctx, NOW)
    expect(first.events.map((event) => event.external_id)).toEqual(["old-1"])
    expect(first.more).toBe(true)

    const second = await gmailEvents(runtime, account, { source: "gmail", cursor: first.cursor, limit: 50, scope: { query: "in:inbox", order: "newest" } }, ctx, NOW + 20_000)
    expect(second.events.map((event) => event.external_id)).toEqual(["old-2"])
    expect(second.more).toBe(false)

    // Poll 5 minutes after the walk started: caller-supplied `since` is ignored, exact lower bound is page 1 `NOW - 60 s`.
    const pollNow = NOW + 5 * 60_000
    const poll = await gmailEvents(runtime, account, { source: "gmail", cursor: second.cursor, since: NOW - 365 * DAY, limit: 50, scope: { query: "in:inbox", order: "newest" } }, ctx, pollNow)
    const pollSearch = calls.filter((call) => call.operation === "gmail.search_threads").at(-1)
    expect(parseAfterSeconds(String(pollSearch?.input["query"] ?? ""))).toBe(expectedAfter(NOW - OVERLAP_MS))
    expect(poll.events.map((event) => event.external_id)).toEqual(["skewed", "during-walk"])
    expect(poll.more).toBe(false)
  })

  it("advances an empty drained mailbox so the next poll does not re-read 90 days", async () => {
    const since = NOW - 90 * DAY
    const { runtime, calls } = stubRuntime((operation) => (operation === "gmail.search_threads" ? { threads: [] } : {}))
    const first = await gmailEvents(runtime, account, { source: "gmail", since, limit: 50, scope: { query: "in:inbox" } }, ctx, NOW)
    expect(first.events).toEqual([])
    expect(first.more).toBe(false)
    await gmailEvents(runtime, account, { source: "gmail", cursor: first.cursor, limit: 50, scope: { query: "in:inbox" } }, ctx, NOW + 5 * 60_000)
    expect(parseAfterSeconds(String(calls.at(-1)?.input["query"] ?? ""))).toBe(expectedAfter(NOW - OVERLAP_MS))

    // Fast poll (< 60 s) clamps `a` at `since` so the cursor never moves backwards; future `since` also stays clamped.
    const fast = await gmailEvents(runtime, account, { source: "gmail", since: NOW - 10_000, limit: 50, scope: { query: "in:inbox" } }, ctx, NOW)
    await gmailEvents(runtime, account, { source: "gmail", cursor: fast.cursor, limit: 50, scope: { query: "in:inbox" } }, ctx, NOW + 15_000)
    expect(parseAfterSeconds(String(calls.at(-1)?.input["query"] ?? ""))).toBe(expectedAfter(NOW - 10_000))

    const futureSince = NOW + 5 * 60_000
    const futureWalk = await gmailEvents(runtime, account, { source: "gmail", since: futureSince, limit: 50, scope: { query: "in:inbox" } }, ctx, NOW)
    await gmailEvents(runtime, account, { source: "gmail", cursor: futureWalk.cursor, limit: 50, scope: { query: "in:inbox" } }, ctx, NOW + 60_000)
    expect(parseAfterSeconds(String(calls.at(-1)?.input["query"] ?? ""))).toBe(expectedAfter(futureSince))
  })

  it("advances drained walks with kept: true retry entries and still retries older threads directly", async () => {
    const since = NOW - 90 * DAY
    let failPage1 = true
    const { runtime: p1Runtime, calls: p1Calls } = stubRuntime((operation, input) => {
      if (operation === "gmail.search_threads") {
        // After draining, the advanced after: bound excludes the 30-day-old thread from search results.
        const after = parseAfterSeconds(String(input["query"] ?? "")) ?? 0
        return after * 1000 <= NOW - 30 * DAY ? { threads: [{ id: "thread-retry" }] } : { threads: [] }
      }
      if (failPage1) {
        failPage1 = false
        throw new GwsError("RATE_LIMITED", "synthetic rate limit")
      }
      return mailThread("thread-retry", NOW - 30 * DAY)
    })

    const p1Fail = await gmailEvents(p1Runtime, account, { source: "gmail", since, limit: 50, scope: { query: "in:inbox" } }, ctx, NOW)
    expect(p1Fail.failed).toEqual([{ external_id: "thread-retry", code: "RATE_LIMITED", kept: true }])
    expect(p1Fail.more).toBe(false)
    const p1Retry = await gmailEvents(p1Runtime, account, { source: "gmail", cursor: p1Fail.cursor, limit: 50, scope: { query: "in:inbox" } }, ctx, NOW + 5 * 60_000)
    expect(parseAfterSeconds(String(p1Calls.filter((call) => call.operation === "gmail.search_threads").at(-1)?.input["query"] ?? ""))).toBe(expectedAfter(NOW - OVERLAP_MS))
    expect(p1Retry.events.map((event) => event.external_id)).toEqual(["thread-retry"])
    expect(p1Retry.more).toBe(false)
    await gmailEvents(p1Runtime, account, { source: "gmail", cursor: p1Retry.cursor, limit: 50, scope: { query: "in:inbox" } }, ctx, NOW + 10 * 60_000)
    expect(parseAfterSeconds(String(p1Calls.filter((call) => call.operation === "gmail.search_threads").at(-1)?.input["query"] ?? ""))).toBe(expectedAfter(NOW + 5 * 60_000 - OVERLAP_MS))

    // Page-2 retry drains with `kept: true` and delivers `t2` directly on the next poll.
    let failPage2 = true
    const { runtime: p2Runtime, calls: p2Calls } = stubRuntime((operation, input) => {
      if (operation === "gmail.search_threads") {
        if (input["pageToken"] === undefined) {
          const after = parseAfterSeconds(String(input["query"] ?? "")) ?? 0
          return after * 1000 <= NOW - DAY ? { threads: [mailThread("t1", NOW - DAY)], nextPageToken: "p2" } : { threads: [] }
        }
        return { threads: [{ id: "t2" }] }
      }
      if (failPage2) {
        failPage2 = false
        throw new GwsError("RATE_LIMITED", "synthetic")
      }
      return mailThread("t2", NOW - 40 * DAY)
    })
    const first = await gmailEvents(p2Runtime, account, { source: "gmail", since, limit: 50, scope: { query: "in:inbox" } }, ctx, NOW)
    const secondFail = await gmailEvents(p2Runtime, account, { source: "gmail", cursor: first.cursor, limit: 50, scope: { query: "in:inbox" } }, ctx, NOW + 60_000)
    expect(secondFail.failed).toEqual([{ external_id: "t2", code: "RATE_LIMITED", kept: true }])
    expect(secondFail.more).toBe(false)
    expect(secondFail.cursor).not.toBe(first.cursor)
    const secondOk = await gmailEvents(p2Runtime, account, { source: "gmail", cursor: secondFail.cursor, limit: 50, scope: { query: "in:inbox" } }, ctx, NOW + 120_000)
    expect(secondOk.events.map((event) => event.external_id)).toEqual(["t2"])
    expect(secondOk.more).toBe(false)
    await gmailEvents(p2Runtime, account, { source: "gmail", cursor: secondOk.cursor, limit: 50, scope: { query: "in:inbox" } }, ctx, NOW + 10 * 60_000)
    expect(parseAfterSeconds(String(p2Calls.filter((call) => call.operation === "gmail.search_threads").at(-1)?.input["query"] ?? ""))).toBe(expectedAfter(NOW + 120_000 - OVERLAP_MS))
  })
})

describe("calendar 90-day chunked walk", () => {
  it("walks every week across 90 days newest-first across multiple calendars with no lost weeks, then polls normally", async () => {
    const since = NOW - 90 * DAY
    const calendars = ["primary", "team@example.test"]
    const allEvents = [
      ...Array.from({ length: 13 }, (_, index) => {
        const at = NOW - index * 7 * DAY - 3.5 * DAY
        return { calendar: "primary", id: `past-w${index}`, summary: `Past week ${index}`, start: { dateTime: new Date(at).toISOString() }, end: { dateTime: new Date(at + 3_600_000).toISOString() } }
      }),
      { calendar: "team@example.test", id: "team-old", summary: "Team retro", start: { dateTime: new Date(NOW - 80 * DAY).toISOString() }, end: { dateTime: new Date(NOW - 80 * DAY + 3_600_000).toISOString() } },
      { calendar: "team@example.test", id: "team-old-2", summary: "Team sync", start: { dateTime: new Date(NOW - 80 * DAY + 7_200_000).toISOString() }, end: { dateTime: new Date(NOW - 80 * DAY + 10_800_000).toISOString() } },
      { calendar: "primary", id: "boundary-span", summary: "Boundary meeting", start: { dateTime: new Date(NOW - 8 * DAY - 1_800_000).toISOString() }, end: { dateTime: new Date(NOW - 8 * DAY + 1_800_000).toISOString() } },
      { calendar: "primary", id: "upcoming", summary: "Upcoming", start: { dateTime: new Date(NOW + 3 * DAY).toISOString() }, end: { dateTime: new Date(NOW + 3 * DAY + 3_600_000).toISOString() } },
    ]
    const seenTokens: string[] = []
    const { runtime, calls } = stubRuntime((operation, input) => {
      if (operation === "calendar.list_calendars") return { calendars: calendars.map((id) => ({ id, timeZone: "UTC" })) }
      if (typeof input["pageToken"] === "string") seenTokens.push(input["pageToken"])
      const min = Date.parse(String(input["startTime"]))
      const max = Date.parse(String(input["endTime"]))
      const cal = String(input["calendarId"])
      const matches = allEvents.filter((event) => {
        if (event.calendar !== cal) return false
        const start = Date.parse(event.start.dateTime)
        const end = Date.parse(event.end.dateTime)
        return end > min && start < max
      })
      if (input["pageToken"] === "second") return { items: matches.slice(1) }
      if (matches.length > 1) return { items: matches.slice(0, 1), nextPageToken: "second" }
      return { items: matches }
    })

    const seen: string[] = []
    let cursor: string | undefined
    let more = true
    let firstBatchIds: string[] = []
    for (let step = 0; step < 60; step += 1) {
      const page = await calendarEvents(
        runtime,
        account,
        { source: "calendar", limit: 1, scope: { calendars }, ...(cursor === undefined ? { since } : { cursor }) },
        ctx,
        NOW + step * 5_000,
      )
      if (step === 0) firstBatchIds = page.events.map((event) => String(event.ids?.["eventId"]))
      seen.push(...page.events.map((event) => String(event.ids?.["eventId"])))
      cursor = page.cursor
      more = page.more
      if (!more) break
    }

    expect(more).toBe(false)
    expect(firstBatchIds).toEqual(["upcoming"])
    expect(seenTokens).toContain("second")
    expect(seen.filter((id) => id === "boundary-span").length).toBe(2)
    const unique = new Set(seen)
    for (const event of allEvents) {
      expect(unique, `missing ${event.id}`).toContain(event.id)
    }

    // A drained cursor starts a normal poll window [later - 24h, later + 7d].
    const later = NOW + 2 * 3_600_000
    await calendarEvents(runtime, account, { source: "calendar", cursor, limit: 100, scope: { calendars } }, ctx, later)
    const lastLists = calls.filter((call) => call.operation === "calendar.list_events")
    expect(Date.parse(String(lastLists.at(-1)?.input["startTime"]))).toBe(later - DAY)
    expect(Date.parse(String(lastLists.at(-1)?.input["endTime"]))).toBe(later + 7 * DAY)
  })

  it("handles since inside [now - 7d, now - 1d], future since, legacy beta.2 cursors, sub-second, MAX_DATE_MS, and pre-1970 bounds", async () => {
    const { runtime, calls } = stubRuntime((operation) => (operation === "calendar.list_calendars" ? { calendars: [{ id: "primary", timeZone: "UTC" }] } : { items: [] }))

    const threeDaysAgo = NOW - 3 * DAY
    const first = await calendarEvents(runtime, account, { source: "calendar", since: threeDaysAgo, limit: 10, scope: { calendars: ["primary"] } }, ctx, NOW)
    expect(first.more).toBe(true)
    const second = await calendarEvents(runtime, account, { source: "calendar", cursor: first.cursor, limit: 10, scope: { calendars: ["primary"] } }, ctx, NOW)
    expect(second.more).toBe(false)
    const listCalls = calls.filter((call) => call.operation === "calendar.list_events")
    expect(Date.parse(String(listCalls[0]?.input["startTime"]))).toBe(NOW - DAY)
    expect(Date.parse(String(listCalls[0]?.input["endTime"]))).toBe(NOW + 7 * DAY)
    expect(Date.parse(String(listCalls[1]?.input["startTime"]))).toBe(threeDaysAgo)
    expect(Date.parse(String(listCalls[1]?.input["endTime"]))).toBe(NOW - DAY)

    const future = NOW + 2 * DAY
    const fut = await calendarEvents(runtime, account, { source: "calendar", since: future, limit: 10, scope: { calendars: ["primary"] } }, ctx, NOW)
    expect(fut.more).toBe(false)
    expect(Date.parse(String(calls.filter((call) => call.operation === "calendar.list_events").at(-1)?.input["startTime"]))).toBe(future)

    // Legacy beta.2 drained cursor (no e, l, d; i === calendars.length) restarts a normal poll.
    const legacy = calendarCursor({ c: calDigest(["primary"]), w: NOW - 90 * DAY, i: 1 }, { calendars: ["primary"] })
    await calendarEvents(runtime, account, { source: "calendar", cursor: legacy, limit: 10, scope: { calendars: ["primary"] } }, ctx, NOW)
    expect(Date.parse(String(calls.filter((call) => call.operation === "calendar.list_events").at(-1)?.input["startTime"]))).toBe(NOW - DAY)

    // Sub-second same-UTC-second since does not emit a zero-width chunk.
    const subSecNow = Date.parse("2026-12-27T12:00:00.500Z")
    const subSecSince = subSecNow - DAY - 100
    const beforeSameSec = calls.filter((call) => call.operation === "calendar.list_events").length
    const sameSec = await calendarEvents(runtime, account, { source: "calendar", since: subSecSince, limit: 10, scope: { calendars: ["primary"] } }, ctx, subSecNow)
    expect(sameSec.more).toBe(false)
    expect(calls.filter((call) => call.operation === "calendar.list_events").length - beforeSameSec).toBe(1)

    // Near MAX_DATE_MS upper bounds clamp safely without throwing RangeError and emit valid extended ISO 8601 timestamps.
    const nearMax = MAX_DATE_MS - DAY
    const maxResult = await calendarEvents(runtime, account, { source: "calendar", since: nearMax, limit: 10, scope: { calendars: ["primary"] } }, ctx, MAX_DATE_MS - 2 * DAY)
    expect(maxResult.more).toBe(false)
    expect(String(calls.filter((call) => call.operation === "calendar.list_events").at(-1)?.input["endTime"])).toMatch(/^\+275760-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/u)
    const legacyMax = calendarCursor({ c: calDigest(["primary"]), w: MAX_DATE_MS - DAY, i: 0 }, { calendars: ["primary"] })
    const legacyMaxResult = await calendarEvents(runtime, account, { source: "calendar", cursor: legacyMax, limit: 10, scope: { calendars: ["primary"] } }, ctx, NOW)
    expect(legacyMaxResult.more).toBe(false)

    // Exact MAX_DATE_MS across two calendars omits invalid e === w on moreCalendars and drained cursors.
    const exactMaxFirst = await calendarEvents(runtime, account, { source: "calendar", since: MAX_DATE_MS, limit: 10, scope: { calendars: ["primary", "team@example.test"] } }, ctx, NOW)
    expect(exactMaxFirst.more).toBe(true)
    const exactMaxSecond = await calendarEvents(runtime, account, { source: "calendar", cursor: exactMaxFirst.cursor, limit: 10, scope: { calendars: ["primary", "team@example.test"] } }, ctx, NOW)
    expect(exactMaxSecond.more).toBe(false)
    const exactMaxCall = calls.filter((call) => call.operation === "calendar.list_events").at(-1)
    expect(String(exactMaxCall?.input["startTime"])).toBe("+275760-09-13T00:00:00Z")
    expect(String(exactMaxCall?.input["endTime"])).toBe("+275760-09-13T00:00:00Z")
    const exactMaxPoll = await calendarEvents(runtime, account, { source: "calendar", cursor: exactMaxSecond.cursor, limit: 10, scope: { calendars: ["primary", "team@example.test"] } }, ctx, NOW)
    expect(exactMaxPoll.more).toBe(true)
    const exactMaxPoll2 = await calendarEvents(runtime, account, { source: "calendar", cursor: exactMaxPoll.cursor, limit: 10, scope: { calendars: ["primary", "team@example.test"] } }, ctx, NOW)
    expect(exactMaxPoll2.more).toBe(false)

    // Pre-1970 ISO since clamps cleanly to 1970-01-01T00:00:00Z and resumes without CURSOR_INVALID.
    const pre1970 = Date.parse("1969-12-31T23:59:59.000Z")
    const preFirst = await calendarEvents(runtime, account, { source: "calendar", since: pre1970, limit: 10, scope: { calendars: ["primary"] } }, ctx, NOW)
    expect(preFirst.more).toBe(true)
    const preNext = await calendarEvents(runtime, account, { source: "calendar", cursor: preFirst.cursor, limit: 10, scope: { calendars: ["primary"] } }, ctx, NOW)
    expect(Date.parse(String(calls.filter((call) => call.operation === "calendar.list_events").at(-1)?.input["endTime"]))).toBe(NOW - DAY)
    expect(preNext.more).toBe(true)
    const preEarly = await calendarEvents(runtime, account, { source: "calendar", since: pre1970, limit: 10, scope: { calendars: ["primary"] } }, ctx, Date.parse("1970-01-01T12:00:00.000Z"))
    expect(preEarly.more).toBe(false)
    expect(String(calls.filter((call) => call.operation === "calendar.list_events").at(-1)?.input["startTime"])).toBe("1970-01-01T00:00:00Z")
  })

  it("holds Calendar cursor on limit: 0 without skipping or draining and throws TOO_LARGE under envelope pressure", async () => {
    const meeting = { id: "keep-cal", summary: "Keep meeting", start: { dateTime: new Date(NOW + 3_600_000).toISOString() }, end: { dateTime: new Date(NOW + 7_200_000).toISOString() } }
    const { runtime } = stubRuntime((operation, input) => {
      if (operation === "calendar.list_calendars") return { calendars: [{ id: "primary", timeZone: "UTC" }, { id: "team@example.test", timeZone: "UTC" }] }
      return input["calendarId"] === "primary" ? { items: [meeting] } : { items: [] }
    })
    const zero = await calendarEvents(runtime, account, { source: "calendar", since: NOW - DAY, limit: 0, scope: { calendars: ["primary"] } }, ctx, NOW)
    expect(zero.events).toEqual([])
    expect(zero.more).toBe(true)
    const resumed = await calendarEvents(runtime, account, { source: "calendar", cursor: zero.cursor, limit: 10, scope: { calendars: ["primary"] } }, ctx, NOW)
    expect(resumed.events.map((event) => String(event.ids?.["eventId"]))).toEqual(["keep-cal"])
    expect(resumed.more).toBe(false)

    const zeroMulti = await calendarEvents(runtime, account, { source: "calendar", since: NOW - DAY, limit: 0, scope: { calendars: ["primary", "team@example.test"] } }, ctx, NOW)
    expect(zeroMulti.more).toBe(true)
    const resumedMulti = await calendarEvents(runtime, account, { source: "calendar", cursor: zeroMulti.cursor, limit: 10, scope: { calendars: ["primary", "team@example.test"] } }, ctx, NOW)
    expect(resumedMulti.events.map((event) => String(event.ids?.["eventId"]))).toEqual(["keep-cal"])

    const secret = ["ghp", "123456789012345678901234567890123456"].join("_")
    const refusals = Array.from({ length: 460 }, (_, index) => ({
      id: `${"y".repeat(480)}-${String(index).padStart(4, "0")}`,
      summary: `Refused ${index}`,
      description: `token=${secret}`,
      start: { dateTime: new Date(NOW + 3_600_000).toISOString() },
      end: { dateTime: new Date(NOW + 7_200_000).toISOString() },
    }))
    const valid = { id: "valid-cal", summary: "Valid", description: "b".repeat(1_800), start: { dateTime: new Date(NOW + 3_600_000).toISOString() }, end: { dateTime: new Date(NOW + 7_200_000).toISOString() } }
    const { runtime: pressureRuntime } = stubRuntime((operation) => {
      if (operation === "calendar.list_calendars") return { calendars: [{ id: "primary", timeZone: "UTC" }] }
      return { items: [...refusals, valid] }
    })
    await expect(calendarEvents(pressureRuntime, account, { source: "calendar", since: NOW - DAY, limit: 50, scope: { calendars: ["primary"] } }, ctx, NOW)).rejects.toMatchObject({
      code: "TOO_LARGE",
      message: expect.stringContaining("the page envelope cannot fit the next Calendar event"),
    })
  })
})

describe("cursor state invariant validation", () => {
  it("refuses malformed or contradictory Gmail and Calendar cursors with CURSOR_INVALID", async () => {
    const { runtime } = stubRuntime((operation) => (operation === "calendar.list_calendars" ? { calendars: [{ id: "primary", timeZone: "UTC" }] } : {}))
    const q = digest("in:inbox")
    const badGmail: Record<string, unknown>[] = [
      { q, a: -1 },
      { q, a: 1.5 },
      { q, a: MAX_DATE_MS + 1 },
      { q, a: NOW, w: MAX_DATE_MS + 1 },
      { q, a: NOW, t: "" },
      { q, a: NOW, o: -1 },
      { q, a: NOW, d: false },
      { q, a: NOW, d: "true" },
      { q, a: NOW, d: true, t: "tok" },
      { q, a: NOW, d: true, o: 1 },
      { q, a: NOW, d: true, w: NOW },
      { q, a: NOW, extra: 1 },
    ]
    for (const state of badGmail) {
      const cursor = gmailCursor(state, { query: "in:inbox" })
      await expect(gmailEvents(runtime, account, { source: "gmail", cursor, limit: 10, scope: { query: "in:inbox" } }, ctx, NOW)).rejects.toMatchObject({ code: "CURSOR_INVALID" })
    }

    const c = calDigest(["primary"])
    const badCalendar: Record<string, unknown>[] = [
      { c, w: -1, i: 0 },
      { c, w: 1.5, i: 0 },
      { c, w: MAX_DATE_MS + 1, i: 0 },
      { c, w: NOW, e: NOW, i: 0 },
      { c, w: NOW, l: NOW + 1, i: 0 },
      { c, w: NOW, t: "", i: 0 },
      { c, w: NOW, o: -1, i: 0 },
      { c, w: NOW, i: -1 },
      { c, w: NOW, i: 2 },
      { c, w: NOW, i: 1, d: false },
      { c, w: NOW, i: 1, d: "true" },
      { c, w: NOW, i: 0, d: true },
      { c, w: NOW, i: 1, d: true, t: "tok" },
      { c, w: NOW, i: 1, d: true, o: 1 },
      { c, w: NOW, i: 1, t: "tok" },
      { c, w: NOW, i: 1, o: 1 },
      { c, w: NOW, i: 0, extra: 1 },
    ]
    for (const state of badCalendar) {
      const cursor = calendarCursor(state, { calendars: ["primary"] })
      await expect(calendarEvents(runtime, account, { source: "calendar", cursor, limit: 10, scope: { calendars: ["primary"] } }, ctx, NOW)).rejects.toMatchObject({ code: "CURSOR_INVALID" })
    }
  })
})

describe("gmail default search excludes spam and trash", () => {
  it("excludes spam and trash from the default query and passes includeTrash only for explicit trash/anywhere queries", async () => {
    expect(GMAIL_DEFAULT_QUERY).not.toContain("in:anywhere")
    expect(GMAIL_DEFAULT_QUERY).toContain("-in:spam")
    expect(GMAIL_DEFAULT_QUERY).toContain("-in:trash")
    expect(GMAIL_DEFAULT_QUERY).toContain("-in:drafts")
    expect(GMAIL_DEFAULT_QUERY).toContain("-category:promotions")
    expect(GMAIL_DEFAULT_QUERY).toContain("-category:social")

    const threads = [
      mailThread("keep-inbox", NOW - 3_600_000, ["INBOX"]),
      mailThread("drop-spam", NOW - 3_600_000, ["SPAM"]),
      mailThread("drop-trash", NOW - 3_600_000, ["TRASH"]),
    ]
    const seenInputs: Record<string, unknown>[] = []
    const { runtime } = stubRuntime((operation, input) => {
      if (operation !== "gmail.search_threads") return threads[0]!
      seenInputs.push(input)
      const query = String(input["query"] ?? "")
      const filtered = threads.filter((item) => {
        const labels = item.messages[0]!.labelIds
        if (query.includes("-in:spam") && labels.includes("SPAM")) return false
        if (query.includes("-in:trash") && labels.includes("TRASH")) return false
        if (query.includes("in:spam") && !query.includes("in:trash") && !labels.includes("SPAM")) return false
        if (query.includes("in:trash") && !query.includes("in:spam") && !labels.includes("TRASH")) return false
        if (query.includes("in:spam OR in:trash") && !labels.includes("SPAM") && !labels.includes("TRASH")) return false
        return true
      })
      return { threads: filtered }
    })

    const since = NOW - DAY
    const def = await gmailEvents(runtime, account, { source: "gmail", since, limit: 50 }, ctx, NOW)
    expect(def.events.map((event) => event.external_id)).toEqual(["keep-inbox"])
    expect(seenInputs[0]?.["query"]).toBe(`${GMAIL_DEFAULT_QUERY} after:${expectedAfter(since)}`)
    expect(seenInputs[0]?.["includeTrash"]).toBeUndefined()

    const spam = await gmailEvents(runtime, account, { source: "gmail", since, limit: 50, scope: { query: "in:spam" } }, ctx, NOW)
    expect(spam.events.map((event) => event.external_id)).toEqual(["drop-spam"])
    expect(spam.events[0]?.labels).toContain("spam")
    expect(seenInputs[1]?.["query"]).toBe(`in:spam after:${expectedAfter(since)}`)
    expect(seenInputs[1]?.["includeTrash"]).toBeUndefined()

    const trash = await gmailEvents(runtime, account, { source: "gmail", since, limit: 50, scope: { query: "in:trash" } }, ctx, NOW)
    expect(trash.events.map((event) => event.external_id)).toEqual(["drop-trash"])
    expect(trash.events[0]?.labels).toContain("trash")
    expect(seenInputs[2]?.["query"]).toBe(`in:trash after:${expectedAfter(since)}`)
    expect(seenInputs[2]?.["includeTrash"]).toBe(true)

    const both = await gmailEvents(runtime, account, { source: "gmail", since, limit: 50, scope: { query: "in:spam OR in:trash" } }, ctx, NOW)
    expect(both.events.map((event) => event.external_id)).toEqual(["drop-spam", "drop-trash"])
    expect(seenInputs[3]?.["query"]).toBe(`(in:spam OR in:trash) after:${expectedAfter(since)}`)
    expect(seenInputs[3]?.["includeTrash"]).toBe(true)

    const trashMatrix: [string, boolean | undefined][] = [
      ["in:anywhere", true],
      ["IN:TRASH", true],
      ["{in:trash in:spam}", true],
      ["in:inbox|in:trash", true],
      ["in:trash|in:spam", true],
      ["-(in:trash) in:anywhere", true],
      ["-(in:trash)", undefined],
      ["in:inbox|-(in:trash)", undefined],
      ["(in:inbox)|-(in:trash)", undefined],
      ["in:inbox|-{in:trash in:spam}", undefined],
      ["in:inbox|-(in:anywhere)", undefined],
      ["-(in:anywhere)", undefined],
      ["-{in:trash in:spam}", undefined],
      ["-(from:ana@example.test (in:trash OR in:spam))", undefined],
      ['"find in:trash here"', undefined],
      ["in:trashcan", undefined],
    ]
    for (const [query, expected] of trashMatrix) {
      seenInputs.length = 0
      await gmailEvents(runtime, account, { source: "gmail", since, limit: 50, scope: { query } }, ctx, NOW)
      expect(seenInputs[0]?.["includeTrash"], query).toBe(expected)
    }
  })
})
