import { createHash } from "node:crypto"
import { decodeBoundCursor, encodeBoundCursor } from "@we-the-rebel-alliance/plugin-contract/cursor"
import {
  EVENT_LIMITS,
  type EventsListRequest,
  type EventsListResult,
  type SourceEvent,
  eventsListResult,
  fitPage,
  makeEvent,
  oldestFirst,
  screenEvents,
  startTime,
} from "@we-the-rebel-alliance/plugin-contract/events"
import type { CallContext } from "../accounts.js"
import type { Runtime } from "../index.js"
import { eventInstant, httpsLink, iso, knownZone } from "../domain/calendar.js"
import { GwsError } from "../errors.js"
import { clip, recordOf, recordsOf, stringsOf } from "../domain/text.js"
import { CALENDAR_SCOPE_KEYS, CALENDAR_SOURCE, CURSOR_PLUGIN, PAGE_MAX_BYTES, PLUGIN_PACKAGE } from "./page.js"
import { readData, sourceOwner } from "./read.js"

/**
 * events_list for Calendar, the source `gws.calendar`: the meetings of the account's calendars, as the contract's
 * events. Every read goes through `runtime.read`, so each one passes the plugin's policy and audit like any other
 * read.
 *
 * - A listing reads one bounded window: from the call's `since` (or the source's first-run window) through seven days
 *   ahead. Google bounds `timeMin` by an event's end and `timeMax` by its start, so a recurring series is expanded only
 *   into the window, never years ahead.
 * - `scope.calendars` names the calendars to read: one or more ids, or `primary`. A call without it reads the account's
 *   primary calendar only.
 * - The event id is the calendar id and the Google event id, joined, so two calendars that share an event id never
 *   collide; a cancelled instance is listed with the `cancelled` label and no text or actors, so a consumer retracts it.
 * - The cursor is the contract's version 2, bound to (gws, calendar, account, scope), and names the window's opening
 *   time and the page token it reached; a cursor from another account or scope is refused with CURSOR_INVALID.
 * - A meeting holding a secret is refused for good (`refused[]`, reason `secret`). A Calendar page is one `list_events`
 *   answer per calendar, so a calendar that fails the whole call fails the read rather than one event.
 */

/** The source's declared scope keys. */
export const CALENDAR_SCOPE_KEY_LIST: readonly string[] = CALENDAR_SCOPE_KEYS

/** How far ahead a window reaches, in days. */
const AHEAD_DAYS = 7
/** Events asked of one gwscli `calendar.list_events` call. */
const PAGE_SIZE = 100
/** The most bytes of one meeting's description an event carries. */
const TEXT_MAX = 2_000

/** What a call narrows the source to: the calendars it reads. */
export interface CalendarScope {
  readonly calendars: readonly string[]
}

/** The calendars a call names, checked. A call without them reads the primary calendar. */
export function calendarScope(request: EventsListRequest): CalendarScope {
  const named = recordOf(request.scope)
  const value = named["calendars"]
  if (value === undefined) return { calendars: ["primary"] }
  const calendars = stringsOf(value).map((id) => id.trim()).filter((id) => id !== "")
  if (calendars.length === 0) {
    throw new GwsError("INPUT_INVALID", "scope.calendars names no calendar", {
      next: 'Pass one calendar id, "primary", or leave scope out to read the primary calendar.',
    })
  }
  if (calendars.length > EVENT_LIMITS.scopeValues) {
    throw new GwsError("INPUT_INVALID", `scope.calendars names more than ${EVENT_LIMITS.scopeValues} calendars`, {
      next: "Read fewer calendars in one call, or leave the scope out to read the primary calendar.",
    })
  }
  return { calendars }
}

/** An event's labels: its Google state and the person's response to it. */
function eventLabels(item: Record<string, unknown>): string[] {
  const labels: string[] = []
  const status = item["status"]
  if (typeof status === "string" && status !== "") labels.push(status.toLowerCase())
  const attendees = recordsOf(item["attendees"])
  const self = attendees.find((attendee) => attendee["self"] === true)
  const response = self?.["responseStatus"]
  if (typeof response === "string" && response !== "" && response !== "needsAction") labels.push(response.toLowerCase())
  if (item["eventType"] === "outOfOffice") labels.push("out-of-office")
  if (item["eventType"] === "focusTime") labels.push("focus-time")
  return [...new Set(labels)].slice(0, EVENT_LIMITS.labels)
}

/** The people on an event: the organiser first, then the attendees, each as a scheme-qualified id. */
function eventActors(item: Record<string, unknown>): { role: string; id: string; name?: string }[] {
  const actors: { role: string; id: string; name?: string }[] = []
  const organiser = item["organizer"]
  if (typeof organiser === "object" && organiser !== null) {
    const email = (organiser as Record<string, unknown>)["email"]
    if (typeof email === "string" && email.includes("@")) {
      actors.push({ role: "organizer", id: `mailto:${email.toLowerCase()}`, ...(typeof (organiser as Record<string, unknown>)["displayName"] === "string" ? { name: (organiser as Record<string, unknown>)["displayName"] as string } : {}) })
    }
  }
  for (const attendee of recordsOf(item["attendees"])) {
    const email = attendee["email"]
    if (typeof email !== "string" || !email.includes("@")) continue
    const name = typeof attendee["displayName"] === "string" ? attendee["displayName"] : undefined
    actors.push({ role: attendee["self"] === true ? "self" : "attendee", id: `mailto:${email.toLowerCase()}`, ...(name === undefined ? {} : { name }) })
    if (actors.length >= EVENT_LIMITS.actors) break
  }
  return actors
}

/** One Google event on one calendar as the contract's event. */
export function calendarEvent(item: Record<string, unknown>, calendar: string, account: string, zone: string): SourceEvent | undefined {
  const id = typeof item["id"] === "string" && item["id"] !== "" ? item["id"] : undefined
  const at = eventInstant(item["start"], zone)
  if (id === undefined || at === undefined) return undefined
  const cancelled = item["status"] === "cancelled"
  const summary = clip(item["summary"], EVENT_LIMITS.title) ?? ""
  const description = cancelled ? undefined : clip(item["description"], TEXT_MAX)
  return makeEvent({
    source: CALENDAR_SOURCE,
    account,
    external_id: `${calendar}:${id}`,
    kind: "meeting",
    occurred_at: at,
    thread: null,
    actors: cancelled ? [] : eventActors(item),
    title: cancelled ? `${summary === "" ? "(cancelled event)" : summary}` : summary,
    text: description ?? "",
    url: httpsLink(item["htmlLink"]),
    labels: eventLabels(item),
  })
}

/** The state a cursor holds: when the window opened, and the page token it reached. */
interface CalendarState extends Record<string, unknown> {
  /** The digest of the calendar scope the window was opened for. */
  readonly c: string
  /** When the window opened, in epoch milliseconds. */
  readonly w: number
  /** gwscli's next page token, absent once the window is drained. */
  readonly t?: string
}

function binding(account: string, scope: EventsListRequest["scope"]): { plugin: string; source: string; account: string; scope?: Record<string, string | readonly string[]> } {
  return { plugin: CURSOR_PLUGIN, source: CALENDAR_SOURCE, account, ...(scope === undefined ? {} : { scope: scope as Record<string, string | readonly string[]> }) }
}

/** The digest of the calendar scope, so a cursor never continues another calendar set's window. */
function scopeDigest(calendars: readonly string[]): string {
  return createHash("sha256").update([...calendars].sort().join("\0")).digest("hex").slice(0, 16)
}

function cursorRefusal(account: string): GwsError {
  return new GwsError("CURSOR_INVALID", `the cursor was not issued by events_list for account '${account}', these calendars and this window`, {
    next: "Call events_list without a cursor to start a new window, or pass the cursor this account and scope last answered.",
  })
}

/** The state a cursor holds, when this account's window issued it. */
export function calendarStateOf(cursor: string, account: string, scope: EventsListRequest["scope"], calendars: readonly string[]): CalendarState {
  const decoded = decodeBoundCursor(binding(account, scope), cursor)
  if (!decoded.ok) throw cursorRefusal(account)
  const state = decoded.state
  const c = state["c"]
  const w = state["w"]
  const t = state["t"]
  if (typeof c !== "string" || c !== scopeDigest(calendars)) throw cursorRefusal(account)
  if (typeof w !== "number" || !Number.isSafeInteger(w) || w < 0) throw cursorRefusal(account)
  if (t !== undefined && typeof t !== "string") throw cursorRefusal(account)
  return { c, w, ...(typeof t === "string" ? { t } : {}) }
}

/** The primary calendar's time zone, from its `list_calendars` answer; UTC when it names none. */
function zoneOf(calendars: unknown): string {
  for (const calendar of recordsOf(calendars)) {
    const zone = calendar["timeZone"]
    if (knownZone(zone)) return zone
  }
  return "UTC"
}

/**
 * Lists the meetings of `account`'s calendars inside the request's window. `runtime.read` runs each read under the
 * plugin's read policy; `ctx` cancels them.
 */
export async function calendarEvents(
  runtime: Pick<Runtime, "read">,
  account: string,
  request: EventsListRequest,
  ctx: CallContext,
  now = Date.now(),
): Promise<EventsListResult> {
  const scope = calendarScope(request)
  const read = (operation: string, input: Record<string, unknown>): Promise<Record<string, unknown>> =>
    readData({ runtime, account, operation, input, ctx })
  const owner = sourceOwner(account)
  const started = request.cursor === undefined ? undefined : calendarStateOf(request.cursor, account, request.scope, scope.calendars)
  const asOf = new Date(now).toISOString()

  const calendars = await read("calendar.list_calendars", { pageSize: 50 })
  const zone = zoneOf(calendars["calendars"] ?? calendars["items"] ?? calendars)
  const windowStart = started?.w ?? startTime(request, now)
  const timeMin = iso(windowStart)
  const timeMax = iso(windowStart + AHEAD_DAYS * 24 * 60 * 60 * 1000)

  const collected: SourceEvent[] = []
  let next: string | undefined
  for (const calendar of scope.calendars) {
    const answer = await read("calendar.list_events", {
      calendarId: calendar,
      startTime: timeMin,
      endTime: timeMax,
      pageSize: PAGE_SIZE,
      orderBy: "startTime",
      eventType: ["default", "outOfOffice", "focusTime"],
      ...(started?.t === undefined ? {} : { pageToken: started.t }),
    })
    for (const item of recordsOf(answer["items"] ?? answer["events"])) {
      const event = calendarEvent(item, calendar, account, zone)
      if (event !== undefined) collected.push(event)
    }
    const token = answer["nextPageToken"]
    if (typeof token === "string" && token !== "" && next === undefined) next = token
  }

  const screened = screenEvents(oldestFirst(collected))
  const fit = fitPage(screened.events, request.limit, PAGE_MAX_BYTES)
  const page = screened.events.slice(0, fit)
  const trimmed = page.length < screened.events.length
  const more = trimmed || next !== undefined
  const state: CalendarState = {
    c: scopeDigest(scope.calendars),
    w: windowStart,
    ...(next === undefined ? {} : { t: next }),
  }
  return eventsListResult({ source: CALENDAR_SOURCE, account, owner }, page, encodeBoundCursor(binding(account, request.scope), state), more, {
    plugin: PLUGIN_PACKAGE,
    asOf,
    ...(request.scope === undefined ? {} : { scope: request.scope }),
    ...(screened.refused.length === 0 ? {} : { refused: screened.refused }),
  })
}
