import { createHash } from "node:crypto"
import { decodeBoundCursor, encodeBoundCursor } from "@we-the-rebel-alliance/plugin-contract/cursor"
import {
  EVENT_LIMITS,
  FIRST_RUN_HOURS,
  type EventsListRequest,
  type EventsListResult,
  type SourceEvent,
  eventsListResult,
  makeEvent,
  oldestFirst,
  startTime,
} from "@we-the-rebel-alliance/plugin-contract/events"
import type { CallContext } from "../accounts.js"
import { calendarZoneOf, eventInstant, httpsLink, iso } from "../domain/calendar.js"
import { EVENT_SOURCE_READ_SCOPES } from "../domain/scopes.js"
import { GwsError } from "../errors.js"
import { clip, recordOf, recordsOf, sharedEmail, stringsOf } from "../domain/text.js"
import { type EventItem, secretRefusal, sortedItems } from "./event-item.js"
import { CALENDAR_SCOPE_KEYS, CALENDAR_SOURCE, CURSOR_BUDGET, CURSOR_PLUGIN, PAGE_MAX_BYTES, PLUGIN_PACKAGE, pageStep } from "./page.js"
import { type SourceRuntime, assertCursorOwner, isOwnerHash, ownerHash, readData, resolveOwner } from "./read.js"

/**
 * events_list for Calendar, the source `gws.calendar`: the meetings of the account's calendars, as the contract's
 * events. Every read goes through `runtime.read`, so each one passes the plugin's policy and audit like any other
 * read.
 *
 * - A listing covers the full range from the call's `since` (or the source's first-run window) through seven days
 *   ahead, walking in seven-day chunks newest first so upcoming events arrive first and no week between `since` and
 *   today is skipped. Google bounds `timeMin` by an event's end and `timeMax` by its start, so a recurring series is
 *   expanded only into each chunk, never years ahead.
 * - `scope.calendars` names the calendars to read: one or more ids, or `primary`. Repeats are dropped, so a scope never
 *   reads one calendar twice. A call without it reads all owned, non-hidden calendars (up to 64, primary first, sorted
 *   deterministically), falling back to the account's primary calendar when none match or `accessRole` is absent.
 * - The event id is the calendar id and the Google event id, joined, so two calendars that share an event id never
 *   collide; a cancelled instance is listed with the `cancelled` label and no text or actors, so a consumer retracts it.
 * - The cursor is the contract's version 2, bound to (gws, calendar, account, scope). It names the current chunk start
 *   (`w`), chunk end (`e`), overall walk lower bound (`l`), the calendar it reached (`i`), that calendar's own page token
 *   (`t`), the offset answered inside that page (`o`), and whether the walk is drained (`d`). A cursor from another
 *   account or scope is refused with CURSOR_INVALID, a trimmed page continues where it stopped, and one calendar's token
 *   is never replayed against another. When `since` precedes `now - 1d`, the first chunk covers `[now - 1d, now + 7d]`
 *   and subsequent chunks step backwards seven days at a time down to `since`; events spanning a chunk boundary may be
 *   delivered in both adjacent chunks (at-least-once delivery). A drained cursor is a poll: the next call starts a fresh
 *   default window instead of answering empty forever.
 * - A meeting holding a secret is refused for good (`refused[]`, reason `secret`). A Calendar page is one `list_events`
 *   answer per calendar, so a calendar that fails the whole call fails the read rather than one event.
 */

/** The source's declared scope keys. */
export const CALENDAR_SCOPE_KEY_LIST: readonly string[] = CALENDAR_SCOPE_KEYS

/** One day in milliseconds. */
const DAY_MS = 24 * 60 * 60 * 1000
/** Maximum epoch millisecond supported by JavaScript Date. */
const MAX_DATE_MS = 8_640_000_000_000_000

/** True when `value` is a safe integer epoch millisecond representable by `Date`. */
function isTimestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= MAX_DATE_MS
}

/** Clamp an initial epoch-millisecond timestamp into the range valid for cursor encoding. */
function clampTimestamp(value: number): number {
  return Math.min(MAX_DATE_MS, Math.max(0, Math.floor(value)))
}

/** Floor an epoch-millisecond timestamp to whole UTC seconds, matching `iso()` output. */
function floorSeconds(value: number): number {
  return Math.floor(value / 1000)
}

/** How far ahead a window reaches, in days. */
const AHEAD_DAYS = 7
/** Width of each historical chunk when walking backwards across more than one week, in days. */
const CHUNK_DAYS = 7
/** Default lookback when polling from a drained cursor. */
const FIRST_RUN_MS = FIRST_RUN_HOURS * 60 * 60 * 1000
/** Events asked of one gwscli `calendar.list_events` call. */
const PAGE_SIZE = 100
/** The most bytes of one meeting's description an event carries. */
const TEXT_MAX = 2_000

/** Maximum `calendar.list_calendars` pages read when resolving default owned calendars. */
const MAX_CALENDAR_LIST_PAGES = 5

/** How long a cached `calendar.list_calendars` response stays fresh per runtime, account, owner and scope mode. */
const CALENDAR_LIST_CACHE_TTL_MS = 5 * 60 * 1000
/** Maximum cached `calendar.list_calendars` entries retained per runtime. */
const CALENDAR_LIST_CACHE_MAX_ENTRIES = 64

interface CalendarListCacheEntry {
  readonly account: string
  readonly listedCalendars: readonly Record<string, unknown>[]
  readonly fetchedAtMs: number
}

const calendarListCaches = new WeakMap<SourceRuntime, Map<string, CalendarListCacheEntry>>()

function isFreshCalendarListEntry(entry: CalendarListCacheEntry, now: number): boolean {
  return Number.isFinite(now) && now >= entry.fetchedAtMs && now - entry.fetchedAtMs < CALENDAR_LIST_CACHE_TTL_MS
}

function calendarListCacheKey(account: string, h: string, explicit: boolean): string {
  return JSON.stringify([account, h, explicit])
}

function readCalendarListCache(
  runtime: SourceRuntime,
  account: string,
  h: string,
  explicit: boolean,
  now: number,
): readonly Record<string, unknown>[] | undefined {
  const cache = calendarListCaches.get(runtime)
  if (cache === undefined) return undefined
  const key = calendarListCacheKey(account, h, explicit)
  const direct = cache.get(key)
  if (direct !== undefined) {
    if (isFreshCalendarListEntry(direct, now)) return direct.listedCalendars
    cache.delete(key)
  }
  // An explicit-scope call may reuse a fresh full (!explicit) list, never the reverse.
  if (explicit) {
    const fullKey = calendarListCacheKey(account, h, false)
    const full = cache.get(fullKey)
    if (full !== undefined) {
      if (isFreshCalendarListEntry(full, now)) return full.listedCalendars
      cache.delete(fullKey)
    }
  }
  return undefined
}

function writeCalendarListCache(
  runtime: SourceRuntime,
  account: string,
  h: string,
  explicit: boolean,
  listedCalendars: readonly Record<string, unknown>[],
  now: number,
): void {
  if (!Number.isFinite(now)) return
  let cache = calendarListCaches.get(runtime)
  if (cache === undefined) {
    cache = new Map()
    calendarListCaches.set(runtime, cache)
  }
  const key = calendarListCacheKey(account, h, explicit)
  cache.delete(key)
  if (cache.size >= CALENDAR_LIST_CACHE_MAX_ENTRIES) {
    for (const [entryKey, entry] of cache) {
      if (!isFreshCalendarListEntry(entry, now)) cache.delete(entryKey)
    }
    while (cache.size >= CALENDAR_LIST_CACHE_MAX_ENTRIES) {
      const oldest = cache.keys().next().value
      if (oldest === undefined) break
      cache.delete(oldest)
    }
  }
  cache.set(key, {
    account,
    listedCalendars: listedCalendars.map((entry) => ({ ...entry })),
    fetchedAtMs: now,
  })
}

/** Drop cached `calendar.list_calendars` entries for `runtime`, optionally narrowed to one `account`. */
export function clearCalendarListCache(runtime: SourceRuntime, account?: string): void {
  const cache = calendarListCaches.get(runtime)
  if (cache === undefined) return
  if (account === undefined) {
    cache.clear()
    return
  }
  for (const [key, entry] of cache) {
    if (entry.account === account) cache.delete(key)
  }
}

/** What a call narrows the source to: the calendars it reads, and whether they were explicitly named. */
interface CalendarScope {
  readonly calendars: readonly string[]
  readonly explicit: boolean
}

/** The calendars a call names, checked and deduplicated. A call without them resolves owned, non-hidden calendars at read time. */
export function calendarScope(request: EventsListRequest): CalendarScope {
  const named = recordOf(request.scope)
  const value = named["calendars"]
  if (value === undefined) return { calendars: ["primary"], explicit: false }
  const calendars = [...new Set(stringsOf(value).map((id) => id.trim()).filter((id) => id !== ""))]
  if (calendars.length === 0) {
    throw new GwsError("INPUT_INVALID", "scope.calendars names no calendar", {
      next: 'Pass one calendar id, "primary", or leave scope out to read all owned, non-hidden calendars.',
    })
  }
  if (calendars.length > EVENT_LIMITS.scopeValues) {
    throw new GwsError("INPUT_INVALID", `scope.calendars names more than ${EVENT_LIMITS.scopeValues} calendars`, {
      next: "Read fewer calendars in one call, or leave the scope out to read all owned, non-hidden calendars.",
    })
  }
  return { calendars, explicit: true }
}

/**
 * Select all owned, non-hidden calendar ids from a `calendar.list_calendars` list, sorted deterministically with the
 * primary calendar first and bounded to `EVENT_LIMITS.scopeValues` (64). Falls back to `["primary"]` when no entry
 * reports `accessRole === "owner"` and `hidden !== true`.
 */
export function defaultCalendarIds(listed: unknown): string[] {
  const seen = new Map<string, boolean>()
  for (const entry of recordsOf(listed)) {
    const id = typeof entry["id"] === "string" ? entry["id"].trim() : ""
    if (id === "") continue
    if (entry["hidden"] === true) continue
    if (entry["accessRole"] !== "owner") continue
    const isPrimary = entry["primary"] === true || id === "primary"
    seen.set(id, (seen.get(id) ?? false) || isPrimary)
  }
  if (seen.size === 0) return ["primary"]
  return [...seen.entries()]
    .sort(([idA, primaryA], [idB, primaryB]) => (primaryA !== primaryB ? (primaryA ? -1 : 1) : idA < idB ? -1 : idA > idB ? 1 : 0))
    .slice(0, EVENT_LIMITS.scopeValues)
    .map(([id]) => id)
}

/** An event's labels: its Google state and the person's response to it. */
function eventLabels(item: Record<string, unknown>): string[] {
  const labels: string[] = []
  const status = item["status"]
  if (typeof status === "string" && status !== "") labels.push(status.toLowerCase())
  const attendees = recordsOf(item["attendees"])
  const self = attendees.find((attendee) => attendee["self"] === true)
  const response = self?.["responseStatus"]
  if (typeof response === "string" && response !== "") labels.push(response.toLowerCase())
  if (item["eventType"] === "outOfOffice") labels.push("out-of-office")
  if (item["eventType"] === "focusTime") labels.push("focus-time")
  return [...new Set(labels)].slice(0, EVENT_LIMITS.labels)
}

/** The people on an event: the organiser first, then the attendees, each as a scheme-qualified id. */
function eventActors(item: Record<string, unknown>): { role: string; id: string; name?: string }[] {
  const actors: { role: string; id: string; name?: string }[] = []
  const organiser = item["organizer"]
  if (typeof organiser === "object" && organiser !== null) {
    const email = sharedEmail((organiser as Record<string, unknown>)["email"])
    if (email !== undefined) {
      actors.push({
        role: "organizer",
        id: `mailto:${email}`,
        ...(typeof (organiser as Record<string, unknown>)["displayName"] === "string" ? { name: (organiser as Record<string, unknown>)["displayName"] as string } : {}),
      })
    }
  }
  for (const attendee of recordsOf(item["attendees"])) {
    const email = sharedEmail(attendee["email"])
    if (email === undefined) continue
    const name = typeof attendee["displayName"] === "string" ? attendee["displayName"] : undefined
    actors.push({ role: attendee["self"] === true ? "self" : "attendee", id: `mailto:${email}`, ...(name === undefined ? {} : { name }) })
    if (actors.length >= EVENT_LIMITS.actors) break
  }
  return actors
}

/** One Google event on one calendar as the contract's event, or the refusal its raw text earns. */
export function calendarEvent(item: Record<string, unknown>, calendar: string, account: string, zone: string): EventItem {
  const id = typeof item["id"] === "string" && item["id"] !== "" ? item["id"] : undefined
  const at = eventInstant(item["start"], zone)
  if (id === undefined || at === undefined) return undefined
  const externalId = `${calendar}:${id}`
  // The title, description, location and calendar name are cut for the event schema, and a cut value ends with `…`:
  // the raw text is screened first, so no truncated secret reaches an event.
  const refused = secretRefusal(externalId, item["summary"], item["description"], item["location"], calendar)
  if (refused !== undefined) return refused
  const cancelled = item["status"] === "cancelled"
  const summary = clip(item["summary"], EVENT_LIMITS.title) ?? ""
  const description = cancelled ? undefined : clip(item["description"], TEXT_MAX)
  return {
    event: makeEvent({
      source: CALENDAR_SOURCE,
      account,
      external_id: externalId,
      kind: "event",
      occurred_at: at,
      thread: null,
      actors: cancelled ? [] : eventActors(item),
      title: cancelled ? `${summary === "" ? "(cancelled event)" : summary}` : summary,
      text: description ?? "",
      url: httpsLink(item["htmlLink"]),
      labels: eventLabels(item),
      ids: { calendarId: calendar, eventId: id },
    }),
  }
}

/** The state a cursor holds: the current chunk, the walk lower bound, and where in the calendars its page stopped. */
interface CalendarState extends Record<string, unknown> {
  /** The digest of the calendar scope the window was opened for. */
  readonly c: string
  /** When the current chunk opened, in epoch milliseconds. */
  readonly w: number
  /** When the current chunk closes, in epoch milliseconds. */
  readonly e?: number
  /** The overall lower bound of the backfill walk, in epoch milliseconds. */
  readonly l?: number
  /** The calendar the walk reached, by its index in the deduplicated scope. */
  readonly i: number
  /** That calendar's own page token, absent once its walk is drained. */
  readonly t?: string
  /** How many events of that calendar's page the cursor answered. */
  readonly o?: number
  /** True once all chunks and calendars of the walk are drained. */
  readonly d?: boolean
  /** Digest of the account owner (`mailto:<email>`) that issued this cursor. */
  readonly h?: string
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

const CALENDAR_STATE_KEYS = new Set(["c", "w", "e", "l", "i", "t", "o", "d", "h"])

const SCOPE_DIGEST_RE = /^[0-9a-f]{16}$/

/** Decode and structurally verify a cursor before listing calendars, without checking `c` against resolved ids yet. */
function decodeCalendarCursor(cursor: string, account: string, scope: EventsListRequest["scope"]): CalendarState {
  const decoded = decodeBoundCursor(binding(account, scope), cursor)
  if (!decoded.ok) throw cursorRefusal(account)
  const state = decoded.state
  for (const key of Object.keys(state)) {
    if (!CALENDAR_STATE_KEYS.has(key)) throw cursorRefusal(account)
  }
  const c = state["c"]
  const w = state["w"]
  const e = state["e"]
  const l = state["l"]
  const i = state["i"]
  const t = state["t"]
  const o = state["o"]
  const d = state["d"]
  const h = state["h"]
  if (typeof c !== "string" || !SCOPE_DIGEST_RE.test(c)) throw cursorRefusal(account)
  if (!isTimestamp(w)) throw cursorRefusal(account)
  if (e !== undefined && (!isTimestamp(e) || e <= w)) throw cursorRefusal(account)
  if (l !== undefined && (!isTimestamp(l) || l > w)) throw cursorRefusal(account)
  if (typeof i !== "number" || !Number.isSafeInteger(i) || i < 0 || i > EVENT_LIMITS.scopeValues) throw cursorRefusal(account)
  if (t !== undefined && (typeof t !== "string" || t === "")) throw cursorRefusal(account)
  if (o !== undefined && (typeof o !== "number" || !Number.isSafeInteger(o) || o < 0)) throw cursorRefusal(account)
  if (d !== undefined && d !== true) throw cursorRefusal(account)
  if (d === true && (t !== undefined || o !== undefined)) throw cursorRefusal(account)
  if (h !== undefined && !isOwnerHash(h)) throw cursorRefusal(account)
  return {
    c,
    w,
    ...(typeof e === "number" ? { e } : {}),
    ...(typeof l === "number" ? { l } : {}),
    i,
    ...(typeof t === "string" ? { t } : {}),
    ...(typeof o === "number" ? { o } : {}),
    ...(d === true ? { d: true } : {}),
    ...(typeof h === "string" ? { h } : {}),
  }
}

/** Verify decoded cursor state against the resolved deduplicated calendar list. */
function assertCalendarScopeState(state: CalendarState, account: string, calendars: readonly string[]): void {
  if (state.c !== scopeDigest(calendars)) throw cursorRefusal(account)
  if (state.i > calendars.length) throw cursorRefusal(account)
  if (state.d === true && state.i !== calendars.length) throw cursorRefusal(account)
  if (state.i === calendars.length && (state.t !== undefined || state.o !== undefined)) throw cursorRefusal(account)
}

function calendarItemsOf(answer: Record<string, unknown>): Record<string, unknown>[] {
  return recordsOf(answer["calendars"] ?? answer["items"] ?? answer)
}

/**
 * Lists the meetings of `account`'s calendars inside the request's window. `runtime.read` runs each read under the
 * plugin's read policy; `ctx` cancels them.
 */
export async function calendarEvents(
  runtime: SourceRuntime,
  account: string,
  request: EventsListRequest,
  ctx: CallContext,
  now = Date.now(),
): Promise<EventsListResult> {
  const scope = calendarScope(request)
  const sourceCtx: CallContext = { ...ctx, brokerScopes: EVENT_SOURCE_READ_SCOPES.calendar }
  const read = (operation: string, input: Record<string, unknown>): Promise<Record<string, unknown>> =>
    readData({ runtime, account, operation, input, ctx: sourceCtx })
  const owner = await resolveOwner(runtime, account, sourceCtx)
  const decoded = request.cursor === undefined ? undefined : decodeCalendarCursor(request.cursor, account, request.scope)
  if (decoded !== undefined) assertCursorOwner(decoded.h, owner, account)
  const h = ownerHash(owner.id)

  let listedCalendars: readonly Record<string, unknown>[]
  const cachedCalendars = readCalendarListCache(runtime, account, h, scope.explicit, now)
  if (cachedCalendars !== undefined) {
    listedCalendars = cachedCalendars
  } else {
    const fetchedCalendars: Record<string, unknown>[] = []
    if (scope.explicit) {
      const page = await read("calendar.list_calendars", { pageSize: 50 })
      fetchedCalendars.push(...calendarItemsOf(page))
    } else {
      const seenTokens = new Set<string>()
      let pageToken: string | undefined
      for (let pageNum = 0; pageNum < MAX_CALENDAR_LIST_PAGES; pageNum += 1) {
        const page = await read("calendar.list_calendars", {
          pageSize: 100,
          ...(pageToken === undefined ? {} : { pageToken }),
        })
        fetchedCalendars.push(...calendarItemsOf(page))
        const next = typeof page["nextPageToken"] === "string" && page["nextPageToken"] !== "" ? page["nextPageToken"] : undefined
        if (next === undefined || seenTokens.has(next)) break
        seenTokens.add(next)
        pageToken = next
      }
    }
    writeCalendarListCache(runtime, account, h, scope.explicit, fetchedCalendars, now)
    listedCalendars = fetchedCalendars
  }
  const calendarList = scope.explicit ? scope.calendars : defaultCalendarIds(listedCalendars)
  // Drained omitted-scope cursors always start a fresh poll window, so upgrading from beta.8 or adding/hiding an owned
  // calendar between polls proceeds cleanly; mid-walk and explicit-scope cursors still verify the exact calendar digest.
  const isDrainedDefaultPoll = !scope.explicit && decoded !== undefined && decoded.d === true
  if (decoded !== undefined && !isDrainedDefaultPoll) assertCalendarScopeState(decoded, account, calendarList)

  // A drained cursor is a poll: start a fresh default window instead of answering empty forever.
  const isPoll = decoded !== undefined && (decoded.d === true || decoded.i >= calendarList.length)
  const started = isPoll ? undefined : decoded
  const asOf = new Date(now).toISOString()

  const startIndex = Math.min(started?.i ?? 0, calendarList.length)
  const calendar = calendarList[startIndex]
  if (calendar === undefined) {
    throw new GwsError("INPUT_INVALID", "scope.calendars names no calendar", {
      next: 'Pass one calendar id, "primary", or leave scope out to read all owned, non-hidden calendars.',
    })
  }
  const zone = calendarZoneOf(listedCalendars, calendar)
  const safeNow = clampTimestamp(now)
  const walkStart = started !== undefined ? (started.l ?? started.w) : clampTimestamp(isPoll ? safeNow - FIRST_RUN_MS : startTime(request, safeNow))
  const chunkStart = started !== undefined ? started.w : walkStart < safeNow - DAY_MS ? Math.max(walkStart, safeNow - DAY_MS) : walkStart
  const chunkEnd = started !== undefined ? (started.e ?? Math.min(MAX_DATE_MS, started.w + AHEAD_DAYS * DAY_MS)) : Math.min(MAX_DATE_MS, Math.max(safeNow, walkStart) + AHEAD_DAYS * DAY_MS)
  const timeMin = iso(chunkStart)
  const timeMax = iso(chunkEnd)
  const answer = await read("calendar.list_events", {
    calendarId: calendar,
    startTime: timeMin,
    endTime: timeMax,
    pageSize: PAGE_SIZE,
    orderBy: "startTime",
    eventType: ["default", "outOfOffice", "focusTime"],
    ...(started?.t === undefined ? {} : { pageToken: started.t }),
  })
  const collected: EventItem[] = []
  for (const item of recordsOf(answer["items"] ?? answer["events"])) {
    const event = calendarEvent(item, calendar, account, zone)
    if (event !== undefined) collected.push(event)
  }
  const morePage = typeof answer["nextPageToken"] === "string" && answer["nextPageToken"] !== "" ? answer["nextPageToken"] : undefined

  // The raw text of every item was screened before it was cut, so the events need no second screen.
  const { events, refused } = sortedItems(collected)
  const build = (page: SourceEvent[]) =>
    eventsListResult({ source: CALENDAR_SOURCE, account, owner }, page, CURSOR_BUDGET, false, {
      plugin: PLUGIN_PACKAGE,
      asOf,
      ...(request.scope === undefined ? {} : { scope: request.scope }),
      ...(refused.length === 0 ? {} : { refused }),
    })
  const startOffset = started?.o ?? 0
  const rawStep = pageStep({ events: oldestFirst(events), offset: startOffset, limit: request.limit, ...(started?.t === undefined ? {} : { token: started?.t }), ...(morePage === undefined ? {} : { next: morePage }), build, maxBytes: PAGE_MAX_BYTES })
  const stalled = rawStep.page.length === 0 && !rawStep.more && events.length > startOffset
  if (stalled && request.limit > 0) {
    throw new GwsError("TOO_LARGE", `the page envelope cannot fit the next Calendar event within its ${PAGE_MAX_BYTES}-byte limit`, {
      next: "Narrow the Calendar scope or retry with fewer refusals on the page.",
    })
  }
  const token = started?.t
  const step = stalled ? { page: [] as SourceEvent[], offset: startOffset, more: true, ...(token === undefined ? {} : { token }) } : rawStep

  // A trimmed page keeps its calendar and its offset; a drained page moves to the next calendar, then the previous
  // 7-day chunk until the entire [walkStart, walkEnd] range has been read with no lost weeks. Compare whole UTC seconds
  // so sub-second rounding in `iso()` never issues a zero-width chunk.
  const chunkDone = !step.more && step.offset === 0 && step.token === undefined
  const nextCalendar = startIndex + 1
  const moreCalendars = nextCalendar < calendarList.length
  const moreChunks = floorSeconds(chunkStart) > floorSeconds(walkStart)
  const endProp = chunkEnd > chunkStart ? { e: chunkEnd } : {}
  const state: CalendarState = !chunkDone
    ? {
        c: scopeDigest(calendarList),
        w: chunkStart,
        ...endProp,
        l: walkStart,
        i: startIndex,
        ...(step.token === undefined ? {} : { t: step.token }),
        ...(step.offset === 0 ? {} : { o: step.offset }),
        h,
      }
    : moreCalendars
      ? { c: scopeDigest(calendarList), w: chunkStart, ...endProp, l: walkStart, i: nextCalendar, h }
      : moreChunks
        ? {
            c: scopeDigest(calendarList),
            w: Math.max(walkStart, chunkStart - CHUNK_DAYS * DAY_MS),
            e: chunkStart,
            l: walkStart,
            i: 0,
            h,
          }
        : { c: scopeDigest(calendarList), w: chunkStart, ...endProp, l: walkStart, i: calendarList.length, d: true, h }
  const more = step.more || !chunkDone || moreCalendars || moreChunks
  return eventsListResult({ source: CALENDAR_SOURCE, account, owner }, step.page, encodeBoundCursor(binding(account, request.scope), state), more, {
    plugin: PLUGIN_PACKAGE,
    asOf,
    ...(request.scope === undefined ? {} : { scope: request.scope }),
    ...(refused.length === 0 ? {} : { refused }),
  })
}
