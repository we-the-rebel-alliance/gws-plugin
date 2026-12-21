import { EVENT_LIMITS } from "@we-the-rebel-alliance/plugin-contract/events"
import { GwsError } from "../errors.js"
import { bytesOf, fitPrefix } from "./budget.js"

/** The package name every page names, and the cursor binding's plugin segment. */
export const PLUGIN_PACKAGE = "@we-the-rebel-alliance/gws-plugin"

/** The cursor binding's plugin: the source ids' first segment (`gws` in `gws.gmail`), as the contract's D16 has it. */
export const CURSOR_PLUGIN = "gws"

/** The most bytes of JSON one events page takes: both events declarations state this ceiling. */
export const PAGE_MAX_BYTES = 262_144

/**
 * The longest cursor a page may carry, as a fixed-length string for a byte estimate: a page's own cursor is minted
 * after its items are chosen, so the estimate counts a cursor of the contract's maximum length and never undercounts.
 */
export const CURSOR_BUDGET = "x".repeat(EVENT_LIMITS.cursor)

/** Where one provider page left off: the events a page carried, and how the next call continues the walk. */
export interface PageStep<T> {
  /** The events this answer carries, oldest first. */
  readonly page: T[]
  /** How many events of the provider page a following call must skip; 0 when the page was delivered whole. */
  readonly offset: number
  /** The provider token that fetches the page the following call continues, absent for the first page. */
  readonly token?: string
  readonly more: boolean
}

/**
 * One provider page walked by offset. A page trimmed by `limit` or by the byte budget keeps the token that fetched it
 * and advances the offset, so the next call continues this page instead of looping on its first item; a page delivered
 * whole moves the cursor to the provider's next token.
 *
 * A provider page whose very first event does not fit the envelope answers no item and no cursor: `more` is false, so a
 * caller is never handed a cursor it would only re-read at `count === 0` forever, and the envelope is the source's own
 * `build([])`, which its declaration's `maxBytes` bounds.
 */
export function pageStep<T>(options: {
  /** This provider page's events, oldest first, already screened. */
  readonly events: readonly T[]
  /** The offset the caller's cursor reached inside this provider page. */
  readonly offset: number
  /** The token that fetched this provider page; absent for the first page. */
  readonly token?: string
  readonly limit: number
  /** The provider's next page, as its own token names it, when it answered one. */
  readonly next?: string
  /** Renders the answer for a prefix of `events`, so the byte budget counts the whole envelope. */
  readonly build: (events: T[]) => unknown
  readonly maxBytes: number
}): PageStep<T> {
  const start = Math.min(Math.max(options.offset, 0), options.events.length)
  const remaining = options.events.slice(start)
  const allowed = Math.min(remaining.length, Math.max(options.limit, 0))
  const count = fitPrefix(remaining.slice(0, allowed), options.build, options.maxBytes)
  if (count === 0 && remaining.length > 0) {
    // The envelope alone is over the source's ceiling, whether from its scope, its refusals or an enormous single event:
    // answering its first item would be over the limit, and answering an empty continuation would loop. Refuse instead.
    if (bytesOf(options.build([])) > options.maxBytes) {
      throw new GwsError("TOO_LARGE", `the page's own envelope is over its ${options.maxBytes}-byte limit`, {
        next: "Narrow the scope, ask for fewer fields, or read fewer events in one page.",
      })
    }
    // One event is over the budget and the envelope fits: no item can be answered, and a cursor that re-read this page
    // at `count === 0` would loop. Answer the empty page and say there is no more.
    return { page: [], offset: 0, more: false }
  }
  const page = remaining.slice(0, count)
  const trimmed = page.length < remaining.length
  if (trimmed) {
    return {
      page,
      offset: start + page.length,
      more: true,
      ...(options.token === undefined ? {} : { token: options.token }),
    }
  }
  return {
    page,
    offset: 0,
    more: options.next !== undefined,
    ...(options.next === undefined ? {} : { token: options.next }),
  }
}

/** The `source` value that names the Gmail events feed. */
export const GMAIL_SOURCE = "gmail"
/** The Gmail search a read narrows to, and the order it reads in. */
export const GMAIL_SCOPE_KEYS: readonly string[] = ["query", "order"]

/** The `source` value that names the Calendar events feed. */
export const CALENDAR_SOURCE = "calendar"
/** The calendars a Calendar read names. */
export const CALENDAR_SCOPE_KEYS: readonly string[] = ["calendars"]

/** The `source` value that names the Chat events feed. */
export const CHAT_SOURCE = "chat"
/** Chat reads the whole account, so it declares no scope keys. */
export const CHAT_SCOPE_KEYS: readonly string[] = []

/** The `source` value that names the Drive events feed. */
export const DRIVE_SOURCE = "drive"
/** The Drive query a read narrows to. */
export const DRIVE_SCOPE_KEYS: readonly string[] = ["query"]
