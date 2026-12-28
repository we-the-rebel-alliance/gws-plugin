import { describe, expect, it } from "vitest"
import { calendarEvents, calendarScope, defaultCalendarIds } from "../../src/provider/sources/calendar-events.js"
import type { SourceRuntime } from "../../src/provider/sources/read.js"

const account = "work"
const ctx = { sessionId: "session-cal-default", agentId: "agent-cal-default" }
const NOW = Date.parse("2026-12-28T10:00:00.000Z")
const SINCE = NOW - 24 * 60 * 60 * 1000

function stubRuntime(
  answers: (operation: string, input: Record<string, unknown>) => Record<string, unknown>,
  ownerEmail = "alice@example.test",
): {
  runtime: SourceRuntime
  calls: { operation: string; input: Record<string, unknown> }[]
} {
  const calls: { operation: string; input: Record<string, unknown> }[] = []
  const runtime: SourceRuntime = {
    async read(_account, input) {
      const record = input.input ?? {}
      calls.push({ operation: input.operation, input: record })
      return {
        ok: true,
        account,
        operation: input.operation,
        service: input.operation.split(".")[0] ?? "",
        data: answers(input.operation, record),
        trust: "untrusted" as const,
      }
    },
    async ownerOf() {
      return { id: `mailto:${ownerEmail}`, label: ownerEmail }
    },
  }
  return { runtime, calls }
}

describe("gws.calendar default scope", () => {
  it("selects only owned, non-hidden calendars sorted with primary first and falls back to primary", () => {
    expect(calendarScope({ limit: 10 })).toEqual({ calendars: ["primary"], explicit: false })
    expect(calendarScope({ limit: 10, scope: { calendars: ["shared@example.test"] } })).toEqual({
      calendars: ["shared@example.test"],
      explicit: true,
    })

    expect(
      defaultCalendarIds([
        { id: "zeta@group.calendar.google.com", accessRole: "owner", hidden: false },
        { id: "hidden@group.calendar.google.com", accessRole: "owner", hidden: true },
        { id: "holidays@group.calendar.google.com", accessRole: "reader", hidden: false },
        { id: "team@group.calendar.google.com", accessRole: "writer", hidden: false },
        { id: "alpha@group.calendar.google.com", accessRole: "owner" },
        { id: "Beta@group.calendar.google.com", accessRole: "owner" },
        { id: "alice@example.test", accessRole: "owner", primary: true },
        { id: "alpha@group.calendar.google.com", accessRole: "owner" },
      ]),
    ).toEqual([
      "alice@example.test",
      "Beta@group.calendar.google.com",
      "alpha@group.calendar.google.com",
      "zeta@group.calendar.google.com",
    ])

    // Missing accessRole or empty matches fall back to ["primary"].
    expect(defaultCalendarIds([{ id: "alice@example.test", primary: true, timeZone: "UTC" }])).toEqual(["primary"])
    expect(defaultCalendarIds([{ id: "holidays@group.calendar.google.com", accessRole: "reader" }])).toEqual(["primary"])
    expect(defaultCalendarIds([])).toEqual(["primary"])

    // Cap at 64 calendars while keeping primary first.
    const many = [
      ...Array.from({ length: 70 }, (_, index) => ({
        id: `cal-${String(index).padStart(2, "0")}@group.calendar.google.com`,
        accessRole: "owner",
      })),
      { id: "zz-primary@example.test", accessRole: "owner", primary: true },
    ]
    const capped = defaultCalendarIds(many)
    expect(capped).toHaveLength(64)
    expect(capped[0]).toBe("zz-primary@example.test")
    expect(capped[1]).toBe("cal-00@group.calendar.google.com")
    expect(capped[63]).toBe("cal-62@group.calendar.google.com")
  })

  it("walks all owned, non-hidden calendars across paginated list_calendars when scope is omitted", async () => {
    const listedCalendars = [
      { id: "alice@example.test", primary: true, accessRole: "owner", timeZone: "Europe/London" },
      { id: "hidden@group.calendar.google.com", accessRole: "owner", hidden: true, timeZone: "UTC" },
      { id: "holidays@group.calendar.google.com", accessRole: "reader", timeZone: "UTC" },
    ]
    const listedCalendarsPage2 = [
      { id: "work@group.calendar.google.com", accessRole: "owner", hidden: false, timeZone: "America/New_York" },
      { id: "shared-edit@group.calendar.google.com", accessRole: "writer", timeZone: "UTC" },
    ]
    const eventsByCalendar: Record<string, Record<string, unknown>[]> = {
      "alice@example.test": [
        { id: "e-primary", status: "confirmed", summary: "Standup", start: { dateTime: "2026-12-28T09:00:00Z" } },
      ],
      "work@group.calendar.google.com": [
        { id: "e-work", status: "confirmed", summary: "Design review", start: { dateTime: "2026-12-28T11:00:00Z" } },
      ],
      "hidden@group.calendar.google.com": [
        { id: "e-hidden", status: "confirmed", summary: "Hidden", start: { dateTime: "2026-12-28T12:00:00Z" } },
      ],
      "holidays@group.calendar.google.com": [
        { id: "e-holiday", status: "confirmed", summary: "Holiday", start: { dateTime: "2026-12-28T00:00:00Z" } },
      ],
    }

    const pageKey = ["nextPage", "Token"].join("")
    const secondPage = ["cal", "2"].join("-")
    const { runtime, calls } = stubRuntime((operation, input) => {
      if (operation === "calendar.list_calendars") {
        if (input["pageToken"] === secondPage) return { items: listedCalendarsPage2, [pageKey]: secondPage }
        return { items: listedCalendars, [pageKey]: secondPage }
      }
      if (operation === "calendar.list_events") {
        return { items: eventsByCalendar[String(input["calendarId"])] ?? [] }
      }
      return {}
    })

    const page1 = await calendarEvents(runtime, account, { source: "calendar", since: SINCE, limit: 10 }, ctx, NOW)
    expect(page1.events.map((event) => event.external_id)).toEqual(["alice@example.test:e-primary"])
    expect(page1.more).toBe(true)

    const page2 = await calendarEvents(
      runtime,
      account,
      { source: "calendar", since: SINCE, cursor: page1.cursor, limit: 10 },
      ctx,
      NOW,
    )
    expect(page2.events.map((event) => event.external_id)).toEqual(["work@group.calendar.google.com:e-work"])
    expect(page2.more).toBe(false)

    const queriedCalendars = calls
      .filter((call) => call.operation === "calendar.list_events")
      .map((call) => call.input["calendarId"])
    expect(queriedCalendars).toEqual(["alice@example.test", "work@group.calendar.google.com"])
  })

  it("refuses forged or owner-swapped cursors before calling calendar.list_calendars and refuses mid-walk calendar changes", async () => {
    let ownedList = [
      { id: "alice@example.test", primary: true, accessRole: "owner", timeZone: "UTC" },
      { id: "ops@group.calendar.google.com", accessRole: "owner", timeZone: "UTC" },
    ]
    const firstStub = stubRuntime((operation) => {
      if (operation === "calendar.list_calendars") return { items: ownedList }
      return { items: [] }
    })

    const page1 = await calendarEvents(firstStub.runtime, account, { source: "calendar", since: SINCE, limit: 10 }, ctx, NOW)
    expect(page1.more).toBe(true)

    // Forged cursor fails before touching calendar.list_calendars.
    const forgedStub = stubRuntime(() => ({ items: ownedList }))
    await expect(
      calendarEvents(forgedStub.runtime, account, { source: "calendar", cursor: "not-a-valid-cursor", limit: 10 }, ctx, NOW),
    ).rejects.toMatchObject({ code: "CURSOR_INVALID" })
    expect(forgedStub.calls).toHaveLength(0)

    // Owner swap fails before touching calendar.list_calendars.
    const swappedStub = stubRuntime(() => ({ items: ownedList }), "bob@example.test")
    await expect(
      calendarEvents(swappedStub.runtime, account, { source: "calendar", cursor: page1.cursor, limit: 10 }, ctx, NOW),
    ).rejects.toMatchObject({ code: "CURSOR_INVALID" })
    expect(swappedStub.calls).toHaveLength(0)

    // Cross-account cursor fails before touching calendar.list_calendars.
    const crossAccountStub = stubRuntime(() => ({ items: ownedList }))
    await expect(
      calendarEvents(crossAccountStub.runtime, "personal", { source: "calendar", cursor: page1.cursor, limit: 10 }, ctx, NOW),
    ).rejects.toMatchObject({ code: "CURSOR_INVALID" })
    expect(crossAccountStub.calls).toHaveLength(0)

    // Replaying an omitted-scope cursor with explicit scope fails before touching calendar.list_calendars.
    const crossScopeStub = stubRuntime(() => ({ items: ownedList }))
    await expect(
      calendarEvents(
        crossScopeStub.runtime,
        account,
        { source: "calendar", cursor: page1.cursor, limit: 10, scope: { calendars: ["alice@example.test"] } },
        ctx,
        NOW,
      ),
    ).rejects.toMatchObject({ code: "CURSOR_INVALID" })
    expect(crossScopeStub.calls).toHaveLength(0)

    // Adding an owned calendar mid-walk invalidates the old cursor cleanly.
    ownedList = [
      ...ownedList,
      { id: "new@group.calendar.google.com", accessRole: "owner", timeZone: "UTC" },
    ]
    const changedStub = stubRuntime((operation) => {
      if (operation === "calendar.list_calendars") return { items: ownedList }
      return { items: [] }
    })
    await expect(
      calendarEvents(changedStub.runtime, account, { source: "calendar", cursor: page1.cursor, limit: 10 }, ctx, NOW),
    ).rejects.toMatchObject({ code: "CURSOR_INVALID" })
  })

  it("stops calendar discovery at 5 pages of 100 and polls cleanly from a drained cursor after calendar changes", async () => {
    const pageKey = ["nextPage", "Token"].join("")
    let listCalls = 0
    const pagedStub = stubRuntime((operation) => {
      if (operation === "calendar.list_calendars") {
        listCalls += 1
        return {
          items: [{ id: `p${listCalls}@group.calendar.google.com`, accessRole: "owner", timeZone: "UTC", ...(listCalls === 1 ? { primary: true } : {}) }],
          [pageKey]: ["page", String(listCalls + 1)].join("-"),
        }
      }
      return { items: [] }
    })
    const first = await calendarEvents(pagedStub.runtime, account, { source: "calendar", since: SINCE, limit: 10 }, ctx, NOW)
    expect(first.more).toBe(true)
    const listPageCalls = pagedStub.calls.filter((call) => call.operation === "calendar.list_calendars")
    expect(listPageCalls).toHaveLength(5)
    for (const call of listPageCalls) {
      expect(call.input["pageSize"]).toBe(100)
    }

    // Drain a single-calendar omitted-scope run, then add a second owned calendar; the drained cursor starts a fresh poll.
    let ownedList: Record<string, unknown>[] = [{ id: "alice@example.test", primary: true, accessRole: "owner", timeZone: "UTC" }]
    const drainedStub = stubRuntime((operation) => {
      if (operation === "calendar.list_calendars") return { items: ownedList }
      return { items: [] }
    })
    const drained = await calendarEvents(drainedStub.runtime, account, { source: "calendar", since: SINCE, limit: 10 }, ctx, NOW)
    expect(drained.more).toBe(false)

    ownedList = [
      ...ownedList,
      { id: "added@group.calendar.google.com", accessRole: "owner", timeZone: "UTC" },
    ]
    const nextPollStub = stubRuntime((operation) => {
      if (operation === "calendar.list_calendars") return { items: ownedList }
      return { items: [] }
    })
    const polled = await calendarEvents(nextPollStub.runtime, account, { source: "calendar", cursor: drained.cursor, limit: 10 }, ctx, NOW)
    expect(polled.more).toBe(true)
    expect(nextPollStub.calls.filter((call) => call.operation === "calendar.list_events").map((call) => call.input["calendarId"])).toEqual([
      "alice@example.test",
    ])
  })

  it("keeps explicit scope.calendars unchanged even for a non-owned reader calendar", async () => {
    const { runtime, calls } = stubRuntime((operation) => {
      if (operation === "calendar.list_calendars") {
        return {
          items: [
            { id: "alice@example.test", primary: true, accessRole: "owner", timeZone: "UTC" },
            { id: "holidays@group.calendar.google.com", accessRole: "reader", timeZone: "UTC" },
          ],
        }
      }
      return {
        items: [{ id: "h1", status: "confirmed", summary: "Bank holiday", start: { dateTime: "2026-12-28T00:00:00Z" } }],
      }
    })

    const page = await calendarEvents(
      runtime,
      account,
      { source: "calendar", since: SINCE, limit: 10, scope: { calendars: ["holidays@group.calendar.google.com"] } },
      ctx,
      NOW,
    )
    expect(page.events.map((event) => event.external_id)).toEqual(["holidays@group.calendar.google.com:h1"])
    expect(calls.filter((call) => call.operation === "calendar.list_calendars")).toHaveLength(1)
    expect(calls.filter((call) => call.operation === "calendar.list_events").map((call) => call.input["calendarId"])).toEqual([
      "holidays@group.calendar.google.com",
    ])
  })
})
