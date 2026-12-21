import type { CallContext } from "../accounts.js"
import type { Runtime } from "../index.js"
import { type AgendaEvent, AGENDA_MAX_EVENTS, dayEvents, iso, knownZone, todayBounds } from "../domain/calendar.js"
import { recordOf, recordsOf } from "../domain/text.js"
import { type SnapshotData, fitPrefix, secretKindsOf, snapshotEnvelope } from "./budget.js"
import { readData } from "./read.js"

/**
 * `calendar_today`, the contract's agenda snapshot: today's events on the account's calendars, in the calendar's own
 * time zone.
 *
 * - The day is the primary calendar's day: its `list_calendars` answer names the time zone, and the bounds are that
 *   zone's midnight to midnight, so a clock change never shortens or lengthens the answer.
 * - The window read is the day's bounds; an event is listed when it overlaps the day and is not cancelled, not declined
 *   and not a working-location marker. Earliest first, at most 50.
 * - The answer is bounded by the `agenda` output's own maxima (a 120-character title and location, a 60-character
 *   calendar) and by the source's `maxBytes` envelope; an event whose title or location holds a secret is dropped, so
 *   an agenda never carries one.
 */

/** At most this many calendars one agenda reads. */
const MAX_CALENDARS = 5

/** The agenda answer: its declared `data`, and when it was read. */
export interface AgendaAnswer {
  readonly at: string
  readonly data: SnapshotData
}

/** The primary calendar's time zone, from its `list_calendars` answer; UTC when it names none. */
function zoneOf(calendars: unknown): string {
  for (const calendar of recordsOf(calendars)) {
    const zone = calendar["timeZone"]
    if (knownZone(zone)) return zone
  }
  return "UTC"
}

/** The calendars an agenda reads: the primary one, and up to four more the account lists first. */
function calendarsOf(value: unknown): string[] {
  const named = recordsOf(value).flatMap((calendar) => {
    const id = calendar["id"]
    return typeof id === "string" && id !== "" ? [id] : []
  })
  const unique = [...new Set(["primary", ...named])]
  return unique.slice(0, MAX_CALENDARS)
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
  return async (account: string, ctx: CallContext): Promise<AgendaAnswer> => {
    const instant = now()
    const read = (operation: string, input: Record<string, unknown>): Promise<Record<string, unknown>> =>
      readData({ runtime, account, operation, input, ctx })
    const calendars = await read("calendar.list_calendars", { pageSize: 50 })
    const zone = zoneOf(calendars["calendars"] ?? calendars["items"] ?? calendars)
    const bounds = todayBounds(instant, zone)
    const events: AgendaEvent[] = []
    for (const calendar of calendarsOf(calendars["calendars"] ?? calendars["items"] ?? calendars)) {
      const answer = await read("calendar.list_events", {
        calendarId: calendar,
        startTime: iso(bounds.start),
        endTime: iso(bounds.end),
        pageSize: 100,
        orderBy: "startTime",
        timeZone: zone,
      })
      events.push(...dayEvents(recordOf(answer)["items"] ?? recordOf(answer)["events"], zone, instant, calendar))
    }
    const sorted = [...events]
      .filter((event) => secretKindsOf(event.title, event.location).length === 0)
      .sort((left, right) => Date.parse(left.start) - Date.parse(right.start) || left.id.localeCompare(right.id))
    const at = iso(instant)
    const rangeEnd = iso(bounds.end)
    const kept = sorted.slice(0, AGENDA_MAX_EVENTS).map(itemOf)
    const fit = fitPrefix(kept, (items) => snapshotEnvelope({ items, rangeEnd }, at), AGENDA_MAX_BYTES)
    return { at, data: { items: kept.slice(0, fit), rangeEnd } }
  }
}

/** The source's own envelope ceiling: the `gws.calendar.today` declaration's `maxBytes`. */
export const AGENDA_MAX_BYTES = 65_536
