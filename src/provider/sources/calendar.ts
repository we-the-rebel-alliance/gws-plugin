import type { CallContext } from "../accounts.js"
import type { Runtime } from "../index.js"
import { type AgendaEvent, AGENDA_MAX_EVENTS, calendarZoneOf, dayEvents, iso, todayBounds } from "../domain/calendar.js"
import { recordOf } from "../domain/text.js"
import { GwsError } from "../errors.js"
import { type SnapshotData, fitPrefix, snapshotEnvelope } from "./budget.js"
import { readData } from "./read.js"

/**
 * `calendar_today`, the contract's agenda snapshot: today's events on one calendar, primary by default, in the
 * calendar's own time zone.
 *
 * - The day is the selected calendar's day: the account's `list_calendars` answer names the time zone, and the bounds
 *   are that zone's midnight to midnight, so a clock change never shortens or lengthens the answer.
 * - The window read is the day's bounds; an event is listed when it overlaps the day and is not cancelled, not declined
 *   and not a working-location marker. Earliest first, at most 50.
 * - The answer is bounded by the `agenda` output's own maxima (a 120-character title and location, a 60-character
 *   calendar) and by the source's `maxBytes` envelope; an event whose title or location holds a secret is dropped, so
 *   an agenda never carries one.
 */

/** The agenda answer: its declared `data`, and when it was read. */
interface AgendaAnswer {
  readonly at: string
  readonly data: SnapshotData
}

/** At most this many event pages one agenda snapshot reads. */
const MAX_AGENDA_PAGES = 10

/**
 * The one calendar an agenda call names, checked. Omitted means `primary`; `primary` stays as it is, and a literal
 * `mailto:` URL is reduced to the address Google Calendar accepts. `$me` is not resolved here: on a host-authorised
 * `contractRead`, the grant must name the exact calendar selector; ordinary direct calls check only this input.
 */
export function normalizeCalendarId(value: unknown): string {
  if (value === undefined) return "primary"
  if (typeof value !== "string") {
    throw new GwsError("INPUT_INVALID", "calendarId must be a calendar id, email address or primary", {
      next: 'Pass one calendar id such as "primary" or an email address, or leave calendarId out for primary.',
    })
  }
  let id = value.trim()
  if (/^mailto:/i.test(id)) id = id.slice("mailto:".length)
  const hasControl = [...id].some((character) => {
    const code = character.codePointAt(0) ?? 0
    return code < 32 || code === 127
  })
  if (id === "$me") {
    throw new GwsError("INPUT_INVALID", "calendarId must name one exact calendar, not $me", {
      next: "Pass one exact calendar id or email address, or leave calendarId out for primary.",
    })
  }
  if (id === "" || id.length > 200 || /\s/u.test(id) || hasControl) {
    throw new GwsError("INPUT_INVALID", "calendarId must be one non-empty calendar id or email address of at most 200 characters", {
      next: "Pass one calendar id such as primary, or an email address, and try again.",
    })
  }
  return id
}

/** One agenda event as the `agenda` output carries it. */
function itemOf(event: AgendaEvent): Record<string, unknown> {
  return {
    id: event.id,
    title: event.title,
    start: event.start,
    ...(event.end === undefined ? {} : { end: event.end }),
    ...(event.allDay ? { allDay: true } : {}),
    ...(event.location === undefined ? {} : { location: event.location }),
    ...(event.calendar === undefined ? {} : { calendar: event.calendar }),
    ...(event.url === undefined ? {} : { url: event.url }),
    ...(event.joinUrl === undefined ? {} : { joinUrl: event.joinUrl }),
  }
}

/** `calendar_today` over `runtime`, as the module says. */
export function calendarToday(runtime: Pick<Runtime, "read">, now = Date.now) {
  return async (account: string, ctx: CallContext, calendarId?: string): Promise<AgendaAnswer> => {
    const instant = now()
    const selected = normalizeCalendarId(calendarId)
    const read = (operation: string, input: Record<string, unknown>): Promise<Record<string, unknown>> =>
      readData({ runtime, account, operation, input, ctx })
    const calendars = await read("calendar.list_calendars", { pageSize: 50 })
    const listed = calendars["calendars"] ?? calendars["items"] ?? calendars
    const zone = calendarZoneOf(listed, selected)
    const bounds = todayBounds(instant, zone)
    const events: AgendaEvent[] = []
    const seenEvents = new Set<string>()
    const seenTokens = new Set<string>()
    let pageToken: string | undefined
    for (let page = 0; page < MAX_AGENDA_PAGES; page += 1) {
      const answer = await read("calendar.list_events", {
        calendarId: selected,
        startTime: iso(bounds.start),
        endTime: iso(bounds.end),
        pageSize: 100,
        orderBy: "startTime",
        eventType: ["default", "outOfOffice", "focusTime"],
        timeZone: zone,
        ...(pageToken === undefined ? {} : { pageToken }),
      })
      const record = recordOf(answer)
      for (const event of dayEvents(record["items"] ?? record["events"], zone, instant, selected)) {
        const key = `${event.id}\0${event.start}`
        if (seenEvents.has(key)) continue
        seenEvents.add(key)
        events.push(event)
      }
      const next = typeof record["nextPageToken"] === "string" && record["nextPageToken"] !== "" ? record["nextPageToken"] : undefined
      if (next === undefined || seenTokens.has(next)) break
      seenTokens.add(next)
      pageToken = next
    }
    const sorted = [...events]
      .sort((left, right) => Date.parse(left.start) - Date.parse(right.start) || left.id.localeCompare(right.id))
    const at = iso(instant)
    const rangeEnd = iso(bounds.end)
    const kept = sorted.slice(0, AGENDA_MAX_EVENTS).map(itemOf)
    const fit = fitPrefix(kept, (items) => snapshotEnvelope({ items, rangeEnd }, at), AGENDA_MAX_BYTES)
    return { at, data: { items: kept.slice(0, fit), rangeEnd } }
  }
}

/** The source's own envelope ceiling: the `gws.calendar.today` declaration's `maxBytes`. */
const AGENDA_MAX_BYTES = 65_536
