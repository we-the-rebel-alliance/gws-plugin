import { createHash } from "node:crypto"
import { decodeBoundCursor, encodeBoundCursor } from "@we-the-rebel-alliance/plugin-contract/cursor"
import {
  EVENT_LIMITS,
  type EventsListRequest,
  type EventsListResult,
  type SourceEvent,
  eventsListResult,
  makeEvent,
  oldestFirst,
  startTime,
} from "@we-the-rebel-alliance/plugin-contract/events"
import type { CallContext } from "../accounts.js"
import { EVENT_SOURCE_READ_SCOPES } from "../domain/scopes.js"
import { GwsError } from "../errors.js"
import { clip, recordOf, recordsOf, sharedEmail } from "../domain/text.js"
import { type EventItem, secretRefusal, sortedItems } from "./event-item.js"
import { CURSOR_BUDGET, CURSOR_PLUGIN, DRIVE_SCOPE_KEYS, DRIVE_SOURCE, PAGE_MAX_BYTES, PLUGIN_PACKAGE, pageStep } from "./page.js"
import { type SourceRuntime, assertCursorOwner, isOwnerHash, ownerHash, readData, resolveOwner } from "./read.js"

/**
 * events_list for Drive, the source `gws.drive`: the files the account changed, as the contract's events. Every read
 * goes through `runtime.read`, so each one passes the plugin's policy and audit like any other read.
 *
 * - A listing reads the account's recent files, or the files one Drive query matches, and lists each as `kind: "file"`
 *   with its name, its owner, its modified time and its Drive link.
 * - `scope.query` narrows the listing to one Drive query, such as `mimeType = 'application/pdf'` or
 *   `'me' in owners`. A call without it lists the files the account changed most recently.
 * - The event id is the Drive file id; its title the file name; its text the file's description, or, for a folder, a
 *   sentence naming it as a folder.
 * - The cursor is the contract's version 2, bound to (gws, drive, account, scope). It names a digest of the query, the
 *   provider page token it is walking and the offset answered inside that page, so Drive's own next page is read
 *   instead of page one again, a page trimmed by `limit` continues where it stopped, and a cursor from another account
 *   or scope is refused with CURSOR_INVALID.
 * - A file holding a secret is refused for good (`refused[]`, reason `secret`).
 */

/** The source's declared scope keys. */
export const DRIVE_SCOPE_KEY_LIST: readonly string[] = DRIVE_SCOPE_KEYS

/** Files asked of one gwscli `drive.search_files` call. */
const PAGE_SIZE = 100
/** The most bytes of one file's description an event carries. */
const TEXT_MAX = 1_000
/** Maximum epoch millisecond supported by JavaScript Date. */
const MAX_DATE_MS = 8_640_000_000_000_000
/** Overlap subtracted from the walk start time on drain to absorb clock skew and indexing lag. */
const DRAIN_OVERLAP_MS = 60_000

/** True when `value` is a safe integer epoch millisecond representable by `Date`. */
function isTimestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= MAX_DATE_MS
}

/** Clamp an initial epoch-millisecond timestamp into the range valid for cursor encoding. */
function clampTimestamp(value: number): number {
  return Math.min(MAX_DATE_MS, Math.max(0, Math.floor(value)))
}

/** True when an explicit Drive query mentions `trashed` outside single-quoted string literals. */
function queryMentionsTrashed(query: string): boolean {
  const unquoted = query.replace(/'(?:\\.|[^'\\])*'/gu, " ")
  return /(?:^|[\s(])trashed\s*(?:=|!=)/iu.test(unquoted)
}

/** True when an explicit Drive query uses `fullText`, where Drive API ignores `orderBy` and sorts by relevance. */
function queryUsesFullText(query: string | undefined): boolean {
  if (query === undefined) return false
  const unquoted = query.replace(/'(?:\\.|[^'\\])*'/gu, " ")
  return /(?:^|[\s(])fullText\s+contains\b/iu.test(unquoted)
}

/** Build the server-side `drive.search_files` query with `modifiedTime >=` and default `trashed = false`. */
function driveSearchQuery(query: string | undefined, sinceMs: number): string {
  const lower = `modifiedTime >= '${new Date(clampTimestamp(sinceMs)).toISOString()}'`
  if (query === undefined) return `trashed = false and ${lower}`
  const parts = [`(${query})`]
  if (!queryMentionsTrashed(query)) parts.push("trashed = false")
  parts.push(lower)
  return parts.join(" and ")
}

/** A folder's MIME type. */
const FOLDER = "application/vnd.google-apps.folder"

/** What a call narrows the source to: the Drive query it lists. */
interface DriveScope {
  readonly query?: string
}

/** The Drive query a call names, checked. A call without one lists the account's most recently changed files. */
export function driveScope(request: EventsListRequest): DriveScope {
  const named = recordOf(request.scope)
  const query = named["query"]
  if (query === undefined) return {}
  if (typeof query !== "string" || query.trim() === "") {
    throw new GwsError("INPUT_INVALID", "scope.query must be one Drive query, such as mimeType = 'application/pdf'", {
      next: "Pass one Drive query string under scope.query, or leave it out to read the most recently changed files.",
    })
  }
  return { query: query.trim() }
}

/** One Drive file as the contract's event, or the refusal its raw text earns. */
export function driveEvent(file: Record<string, unknown>, account: string): EventItem {
  const id = typeof file["id"] === "string" && file["id"] !== "" ? file["id"] : undefined
  const modified = typeof file["modifiedTime"] === "string" ? Date.parse(file["modifiedTime"]) : Number.NaN
  const created = typeof file["createdTime"] === "string" ? Date.parse(file["createdTime"]) : Number.NaN
  const at = Number.isFinite(modified) ? modified : created
  if (id === undefined || !Number.isFinite(at)) return undefined
  const actors: { role: string; id: string; name?: string }[] = []
  for (const owner of recordsOf(file["owners"])) {
    const email = sharedEmail(owner["emailAddress"])
    if (email === undefined) continue
    const name = typeof owner["displayName"] === "string" ? owner["displayName"] : undefined
    actors.push({ role: "owner", id: `mailto:${email}`, ...(name === undefined ? {} : { name }) })
    if (actors.length >= EVENT_LIMITS.actors) break
  }
  // The name, description and owner fields are screened before any is cut, so no truncated secret reaches an event.
  const ownerValues = recordsOf(file["owners"]).flatMap((owner) => [owner["displayName"], owner["emailAddress"]])
  const refused = secretRefusal(id, file["name"], file["description"], ...ownerValues)
  if (refused !== undefined) return refused
  const mimeType = typeof file["mimeType"] === "string" ? file["mimeType"] : undefined
  const folder = mimeType === FOLDER
  const name = clip(file["name"], EVENT_LIMITS.title) ?? "(untitled file)"
  const description = clip(file["description"], TEXT_MAX)
  const url = typeof file["webViewLink"] === "string" && file["webViewLink"].startsWith("https://") ? (file["webViewLink"] as string) : null
  return {
    event: makeEvent({
      source: DRIVE_SOURCE,
      account,
      external_id: id,
      kind: "file",
      occurred_at: at,
      thread: null,
      actors,
      title: name,
      text: description ?? (folder ? `A folder named ${name}.` : ""),
      url,
      labels: [
        ...(folder ? ["folder"] : []),
        ...(mimeType !== undefined && !folder ? [mimeType.replace(/^application\/vnd\.google-apps\./u, "google-").replace(/[^a-zA-Z0-9-]/gu, "-").toLowerCase()] : []),
        ...(file["trashed"] === true ? ["trashed"] : []),
      ],
      ids: { fileId: id },
    }),
  }
}

/** The state a cursor holds: when it last read, the query it belongs to, and where its page walk stopped. */
interface DriveState extends Record<string, unknown> {
  /** The lower bound this walk or the next poll queries from, in epoch milliseconds. */
  readonly a: number
  /** The digest of the query, so one query never continues another's cursor. */
  readonly q: string
  /** gwscli's page token the cursor is walking, absent once the walk is drained. */
  readonly t?: string
  /** How many events of that provider page the cursor answered. */
  readonly o?: number
  /** When the active walk began, in epoch milliseconds; absent when drained. */
  readonly w?: number
  /** True once the current walk has drained and `a` has advanced past the initial window. */
  readonly d?: true
  /** Digest of the account owner (`mailto:<email>`) that issued this cursor. */
  readonly h?: string
}

const DRIVE_STATE_KEYS = new Set(["a", "q", "t", "o", "w", "d", "h"])

function binding(account: string, scope: EventsListRequest["scope"]): { plugin: string; source: string; account: string; scope?: Record<string, string | readonly string[]> } {
  return { plugin: CURSOR_PLUGIN, source: DRIVE_SOURCE, account, ...(scope === undefined ? {} : { scope: scope as Record<string, string | readonly string[]> }) }
}

/** The digest of a query, or of the default listing when there is none. */
function queryDigest(query: string | undefined): string {
  return createHash("sha256").update(query ?? "").digest("hex").slice(0, 16)
}

function cursorRefusal(account: string): GwsError {
  return new GwsError("CURSOR_INVALID", `the cursor was not issued by events_list for account '${account}' and this Drive query`, {
    next: "Call events_list without a cursor to read the files again, or pass the cursor this account and query last answered.",
  })
}

/** The state a cursor holds, when this account's query issued it. */
function driveStateOf(cursor: string, account: string, scope: EventsListRequest["scope"], query: string | undefined): DriveState {
  const decoded = decodeBoundCursor(binding(account, scope), cursor)
  if (!decoded.ok) throw cursorRefusal(account)
  const state = decoded.state
  for (const key of Object.keys(state)) {
    if (!DRIVE_STATE_KEYS.has(key)) throw cursorRefusal(account)
  }
  const a = state["a"]
  const q = state["q"]
  const t = state["t"]
  const o = state["o"]
  const w = state["w"]
  const d = state["d"]
  const h = state["h"]
  if (!isTimestamp(a)) throw cursorRefusal(account)
  if (typeof q !== "string" || q !== queryDigest(query)) throw cursorRefusal(account)
  if (t !== undefined && (typeof t !== "string" || t === "")) throw cursorRefusal(account)
  if (o !== undefined && (typeof o !== "number" || !Number.isSafeInteger(o) || o < 0)) throw cursorRefusal(account)
  if (w !== undefined && !isTimestamp(w)) throw cursorRefusal(account)
  if (d !== undefined && d !== true) throw cursorRefusal(account)
  if (d === true && (t !== undefined || o !== undefined || w !== undefined)) throw cursorRefusal(account)
  if (h !== undefined && !isOwnerHash(h)) throw cursorRefusal(account)
  return {
    a,
    q,
    ...(typeof t === "string" ? { t } : {}),
    ...(typeof o === "number" ? { o } : {}),
    ...(typeof w === "number" ? { w } : {}),
    ...(d === true ? { d: true } : {}),
    ...(typeof h === "string" ? { h } : {}),
  }
}

/**
 * Lists the Drive files of `account` after the request's cursor, or since its `since`. `runtime.read` runs each read
 * under the plugin's read policy; `ctx` cancels them.
 */
export async function driveEvents(
  runtime: SourceRuntime,
  account: string,
  request: EventsListRequest,
  ctx: CallContext,
  now = Date.now(),
): Promise<EventsListResult> {
  const scope = driveScope(request)
  const sourceCtx: CallContext = { ...ctx, brokerScopes: EVENT_SOURCE_READ_SCOPES.drive }
  const read = (operation: string, input: Record<string, unknown>): Promise<Record<string, unknown>> =>
    readData({ runtime, account, operation, input, ctx: sourceCtx })
  const owner = await resolveOwner(runtime, account, sourceCtx)
  const decoded = request.cursor === undefined ? undefined : driveStateOf(request.cursor, account, request.scope, scope.query)
  if (decoded !== undefined) assertCursorOwner(decoded.h, owner, account)
  const h = ownerHash(owner.id)
  // A drained cursor opens a fresh poll starting from its advanced `a`; a mid-walk cursor keeps its pinned window.
  const started = decoded?.d === true ? undefined : decoded
  const since = decoded?.d === true ? decoded.a : (started?.a ?? clampTimestamp(startTime(request, now)))
  const walkStartedAt = started?.w ?? clampTimestamp(now)
  const asOf = new Date(now).toISOString()

  const answer = await read("drive.search_files", {
    pageSize: PAGE_SIZE,
    orderBy: "modifiedTime desc",
    excludeContentSnippets: true,
    query: driveSearchQuery(scope.query, since),
    ...(started?.t === undefined ? {} : { pageToken: started.t }),
  })
  const files = recordsOf(answer["files"] ?? answer["items"])
  const collected = files.flatMap((file) => {
    const event = driveEvent(file, account)
    return event === undefined ? [] : [event]
  })
  // A `since` bounds the events by their own time; a refusal carries no time and is always named, so a consumer retracts
  // it whatever window the call asked for.
  const bounded = collected.filter((item) => item.refused !== undefined || (item.event !== undefined && Date.parse(item.event.occurred_at) >= since))

  // The raw text of every file was screened before it was cut, so the events need no second screen.
  const { events, refused } = sortedItems(bounded)
  const morePage = typeof answer["nextPageToken"] === "string" && answer["nextPageToken"] !== "" ? answer["nextPageToken"] : undefined
  // Stop following `nextPageToken` once a `modifiedTime desc` page returns only files older than `since`.
  // Skip this optimisation for `fullText contains` queries because Drive API sorts those by relevance.
  const pastWindow =
    !queryUsesFullText(scope.query) &&
    files.length > 0 &&
    collected.length === files.length &&
    events.length === 0 &&
    refused.length === 0 &&
    collected.every((item) => item.event !== undefined && Date.parse(item.event.occurred_at) < since)
  const nextPage = pastWindow ? undefined : morePage
  const build = (page: SourceEvent[]) =>
    eventsListResult({ source: DRIVE_SOURCE, account, owner }, page, CURSOR_BUDGET, false, {
      plugin: PLUGIN_PACKAGE,
      asOf,
      ...(request.scope === undefined ? {} : { scope: request.scope }),
      ...(refused.length === 0 ? {} : { refused }),
    })
  const step = pageStep({ events: oldestFirst(events), offset: started?.o ?? 0, limit: request.limit, ...(started?.t === undefined ? {} : { token: started?.t }), ...(nextPage === undefined ? {} : { next: nextPage }), build, maxBytes: PAGE_MAX_BYTES })

  const drained = !step.more && step.offset === 0 && step.token === undefined
  const state: DriveState = drained
    ? {
        a: Math.max(since, clampTimestamp(walkStartedAt - DRAIN_OVERLAP_MS)),
        q: queryDigest(scope.query),
        d: true,
        h,
      }
    : {
        a: since,
        q: queryDigest(scope.query),
        w: walkStartedAt,
        ...(step.token === undefined ? {} : { t: step.token }),
        ...(step.offset === 0 ? {} : { o: step.offset }),
        h,
      }
  return eventsListResult({ source: DRIVE_SOURCE, account, owner }, step.page, encodeBoundCursor(binding(account, request.scope), state), step.more, {
    plugin: PLUGIN_PACKAGE,
    asOf,
    ...(request.scope === undefined ? {} : { scope: request.scope }),
    ...(refused.length === 0 ? {} : { refused }),
  })
}
