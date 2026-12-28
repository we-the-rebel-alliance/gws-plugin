import { clip, secretKindsOf, stringsOf } from "./text.js"
import { instantOfDateTime } from "./instant.js"

/**
 * Calendar facts as pure logic: the bounds of a day in a calendar's own time zone, and Google's events turned into an
 * agenda. Nothing here reads Google or the clock: the host passes both.
 */

/** At most this many events in one agenda answer: the `agenda` output's own maximum. */
export const AGENDA_MAX_EVENTS = 50
/** The agenda output's field maxima, so an event the schema accepts is what an agenda carries. */
const ID_MAX = 128
const TITLE_MAX = 120
const LOCATION_MAX = 120
const CALENDAR_MAX = 60
const URL_MAX = 2048
/** What a calendar shows for an event without a title. */
const UNTITLED = "(No title)"

export interface AgendaEvent {
  id: string
  title: string
  start: string
  end: string
  allDay?: true
  location?: string
  url?: string
  joinUrl?: string
  calendar?: string
}

type Day = { year: number; month: number; day: number }

/** Exact sentences disclosing what a Calendar event update changes, with no field or value omitted or clipped. */
export function calendarUpdateDetails(input: Readonly<Record<string, unknown>>): string[] {
  const details: string[] = []
  const text = (key: string): string | undefined => (typeof input[key] === "string" ? (input[key] as string) : undefined)
  const eventId = text("eventId")
  const calendarId = text("calendarId")
  if (eventId !== undefined) details.push(`Change the event ${eventId}${calendarId === undefined ? "" : ` on calendar ${calendarId}`}.`)
  const summary = text("summary")
  if (summary !== undefined) details.push(`Set the event title to "${summary}".`)
  const startTime = text("startTime")
  if (startTime !== undefined) details.push(`Set the event start to ${startTime}.`)
  const endTime = text("endTime")
  if (endTime !== undefined) details.push(`Set the event end to ${endTime}.`)
  const timeZone = text("timeZone")
  if (timeZone !== undefined) details.push(`Set the event time zone to ${timeZone}.`)
  const location = text("location")
  if (location !== undefined) details.push(`Set the event location to "${location}".`)
  const description = text("description")
  if (description !== undefined) details.push(`Set the event description to "${description}".`)
  const addedAttendeeEmails = stringsOf(input["addedAttendeeEmails"])
  if (addedAttendeeEmails.length > 0) details.push(`Invite attendee(s) ${addedAttendeeEmails.join(", ")} to the event.`)
  const addedAttendees = stringsOf(input["addedAttendees"])
  if (addedAttendees.length > 0) details.push(`Add attendee(s) ${addedAttendees.join(", ")} to the event.`)
  const removedAttendeeEmails = stringsOf(input["removedAttendeeEmails"])
  if (removedAttendeeEmails.length > 0) details.push(`Remove attendee(s) ${removedAttendeeEmails.join(", ")} from the event; they will be removed from its guest list.`)
  for (const key of ["visibility", "colorId", "availability", "guestPermissions", "notificationLevel", "googleMeetUrl"] as const) {
    const value = text(key)
    if (value !== undefined) details.push(`Set the event ${key} to ${value}.`)
  }
  for (const key of ["allDay", "useDefaultReminders", "addGoogleMeetUrl"] as const) {
    if (typeof input[key] === "boolean") details.push(`Set the event ${key} to ${String(input[key])}.`)
  }
  const addedAttachments = stringsOf(input["addedAttachments"])
  if (addedAttachments.length > 0) details.push(`Add attachment(s) ${addedAttachments.join(", ")} to the event.`)
  const removedAttachments = stringsOf(input["removedAttachmentFileUrls"])
  if (removedAttachments.length > 0) details.push(`Remove attachment(s) ${removedAttachments.join(", ")} from the event.`)
  const overrideReminders = stringsOf(input["overrideReminders"])
  if (overrideReminders.length > 0) details.push(`Set reminder overrides to ${overrideReminders.join(", ")}.`)
  return details
}

/** Whether `zone` is a time zone this runtime knows. */
export function knownZone(zone: unknown): zone is string {
  if (typeof zone !== "string" || zone === "") return false
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone })
    return true
  } catch {
    return false
  }
}

/**
 * The time zone of `selected` from a `list_calendars` answer (`primary === true` or `id === "primary"` when
 * `selected` is `"primary"`), falling back to `"UTC"` when the selected calendar is absent or names no known zone.
 */
export function calendarZoneOf(calendars: unknown, selected: string): string {
  for (const entry of Array.isArray(calendars) ? calendars : []) {
    if (!isRecord(entry)) continue
    const entryId = typeof entry["id"] === "string" ? entry["id"].trim() : ""
    const matches = selected === "primary" ? entry["primary"] === true || entryId === "primary" : entryId === selected
    if (matches && knownZone(entry["timeZone"])) return entry["timeZone"]
  }
  return "UTC"
}

function wallClock(instant: number, zone: string): Day & { hour: number; minute: number; second: number } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(instant)
  const part = (type: string) => Number(parts.find((entry) => entry.type === type)?.value)
  return { year: part("year"), month: part("month"), day: part("day"), hour: part("hour"), minute: part("minute"), second: part("second") }
}

/** The zone's offset from UTC at `instant`, in milliseconds. */
function offset(instant: number, zone: string): number {
  const clock = wallClock(instant, zone)
  return Date.UTC(clock.year, clock.month - 1, clock.day, clock.hour, clock.minute, clock.second) - Math.floor(instant / 1000) * 1000
}

const sameDay = (a: Day, b: Day) => a.year === b.year && a.month === b.month && a.day === b.day

/**
 * The first instant of a calendar day in `zone`. Where a clock change skips midnight, the day starts at the first
 * instant that reads as that day.
 */
function startOf(day: Day, zone: string): number {
  const midnight = Date.UTC(day.year, day.month - 1, day.day)
  const first = midnight - offset(midnight, zone)
  const second = midnight - offset(first, zone)
  const inDay = [first, second].filter((instant) => sameDay(wallClock(instant, zone), day))
  return inDay.length > 0 ? Math.min(...inDay) : Math.max(first, second)
}

const parseDate = (value: string): Day | undefined => {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
  if (!match) return undefined
  const day = { year: Number(match[1]), month: Number(match[2]), day: Number(match[3]) }
  const check = new Date(Date.UTC(day.year, day.month - 1, day.day))
  return check.getUTCFullYear() === day.year && check.getUTCMonth() === day.month - 1 && check.getUTCDate() === day.day ? day : undefined
}

const nextDay = (day: Day): Day => {
  const date = new Date(Date.UTC(day.year, day.month - 1, day.day + 1))
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() }
}

/** Today in `zone` at `now`: its first instant and the first instant of tomorrow. */
export function todayBounds(now: number, zone: string): { start: number; end: number } {
  const today = wallClock(now, zone)
  return { start: startOf(today, zone), end: startOf(nextDay(today), zone) }
}

/** An instant as an agenda carries one: ISO 8601 in UTC, to the second. */
export function iso(instant: number): string {
  return new Date(instant).toISOString().replace(/\.\d{3}Z$/u, "Z")
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)

/** An https link without credentials; anything else is left out. */
export function httpsLink(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > URL_MAX) return undefined
  try {
    const url = new URL(value)
    return url.protocol === "https:" && url.username === "" && url.password === "" && url.href.length <= URL_MAX ? url.href : undefined
  } catch {
    return undefined
  }
}

/** An event id cut to the agenda's id field, without splitting a character. */
function eventId(value: unknown): string | undefined {
  if (typeof value !== "string" || value === "") return undefined
  if (value.length <= ID_MAX) return value
  return clip(value, ID_MAX)
}

/** The video link an event carries: its Meet link, else a video entry point of its conference. */
function joinLink(event: Record<string, unknown>): string | undefined {
  const meet = httpsLink(event["hangoutLink"])
  if (meet) return meet
  const conference = event["conferenceData"]
  const points = isRecord(conference) && Array.isArray(conference["entryPoints"]) ? conference["entryPoints"] : []
  for (const point of points) {
    if (!isRecord(point) || point["entryPointType"] !== "video") continue
    const link = httpsLink(point["uri"])
    if (link) return link
  }
  return undefined
}

/** An event time: a timed instant, or an all-day date that starts at that day's first instant in `zone`. */
function timeOf(value: unknown, zone: string): { instant: number; allDay: boolean } | undefined {
  if (!isRecord(value)) return undefined
  if (typeof value["dateTime"] === "string") {
    // A local time without a zone is not an instant, and a value that only looks like one is refused rather than
    // rolled forward: `2026-02-30T10:00:00Z` and `2026-11-20T10:00Z` are not times this agenda carries.
    const instant = instantOfDateTime(value["dateTime"])
    return instant === undefined ? undefined : { instant, allDay: false }
  }
  const day = typeof value["date"] === "string" ? parseDate(value["date"]) : undefined
  return day ? { instant: startOf(day, zone), allDay: true } : undefined
}

/** An event time as an instant; a date-only value is the start of that day in `zone`, not UTC midnight. */
export function eventInstant(value: unknown, zone: string): number | undefined {
  return timeOf(value, zone)?.instant
}

/** Whether the signed-in person declined the event. */
function declined(event: Record<string, unknown>): boolean {
  const attendees = Array.isArray(event["attendees"]) ? event["attendees"] : []
  return attendees.some((attendee) => isRecord(attendee) && attendee["self"] === true && attendee["responseStatus"] === "declined")
}

/**
 * Google's `items` turned into one day's events: inside the day's bounds in `zone`, not cancelled, not declined and
 * not a working-location marker. Earliest first, at most 50. An item missing an id or a usable start and end is left
 * out; a missing title reads as "(No title)".
 *
 * An event's raw title, location or calendar name holding a secret leaves the event out entirely, before any field is
 * cut: `clip` ends a cut value with `…`, which would make a truncated secret read as a placeholder and leak its prefix.
 */
export function dayEvents(items: unknown, zone: string, now: number, calendar?: string): AgendaEvent[] {
  const { start: dayStart, end: dayEnd } = todayBounds(now, zone)
  const events: (AgendaEvent & { order: number })[] = []
  for (const item of Array.isArray(items) ? items : []) {
    if (!isRecord(item) || item["status"] === "cancelled" || item["eventType"] === "workingLocation" || declined(item)) continue
    const id = eventId(item["id"])
    const start = timeOf(item["start"], zone)
    const end = timeOf(item["end"], zone)
    if (!id || !start || !end || start.allDay !== end.allDay || end.instant <= start.instant) continue
    if (start.instant >= dayEnd || end.instant <= dayStart) continue
    if (secretKindsOf(item["summary"], item["location"], calendar).length > 0) continue
    const location = clip(item["location"], LOCATION_MAX)
    const url = httpsLink(item["htmlLink"])
    const joinUrl = joinLink(item)
    const calendarName = clip(calendar, CALENDAR_MAX)
    events.push({
      order: start.instant,
      id,
      title: clip(item["summary"], TITLE_MAX) ?? UNTITLED,
      start: iso(start.instant),
      end: iso(end.instant),
      ...(start.allDay ? { allDay: true as const } : {}),
      ...(location ? { location } : {}),
      ...(url ? { url } : {}),
      ...(joinUrl ? { joinUrl } : {}),
      ...(calendarName === undefined ? {} : { calendar: calendarName }),
    })
  }
  return events
    .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
    .slice(0, AGENDA_MAX_EVENTS)
    .map(({ order: _order, ...event }) => event)
}
