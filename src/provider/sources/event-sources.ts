import { type EventsListRequest, type EventsListResult, SOURCE_PATTERN, parseEventsListInput } from "@we-the-rebel-alliance/plugin-contract/events"
import type { CallContext } from "../accounts.js"
import type { PluginConfig } from "../domain/types.js"
import type { SourceRuntime } from "./read.js"
import { GwsError } from "../errors.js"
import { CALENDAR_SCOPE_KEY_LIST, calendarEvents } from "./calendar-events.js"
import { CHAT_SCOPE_KEY_LIST, chatEvents } from "./chat-events.js"
import { DRIVE_SCOPE_KEY_LIST, driveEvents } from "./drive-events.js"
import { GMAIL_SCOPE_KEY_LIST, gmailEvents } from "./gmail-events.js"

/**
 * The sources `events_list` serves, one module each: Gmail's threads, Calendar's meetings, Chat's messages and Drive's
 * files, as `package.json` `sources` declares them. The page, the event, the screening and the cursor are the source
 * contract's; a source names the reads it makes, the operation `events_list` is asserted on, its scope keys, and the
 * function that lists it, so the tool asserts exactly a source's operations and nothing wider.
 */

/** One source of `events_list`. */
interface EventSource {
  /** The `source` value that names it. */
  readonly id: string
  /** The scope keys it declares; none for a source that reads the whole account. */
  readonly scopeKeys: readonly string[]
  /** Lists the source for `account`, as the source contract describes. */
  readonly run: (runtime: SourceRuntime, account: string, request: EventsListRequest, ctx: CallContext, now?: number) => Promise<EventsListResult>
}

const SOURCES: readonly EventSource[] = [
  { id: "gmail", scopeKeys: GMAIL_SCOPE_KEY_LIST, run: gmailEvents },
  { id: "calendar", scopeKeys: CALENDAR_SCOPE_KEY_LIST, run: calendarEvents },
  { id: "chat", scopeKeys: CHAT_SCOPE_KEY_LIST, run: chatEvents },
  { id: "drive", scopeKeys: DRIVE_SCOPE_KEY_LIST, run: driveEvents },
]

/** The sources events_list serves; the first is the one a call without `source` lists. */
export const EVENT_SOURCES: readonly string[] = SOURCES.map((source) => source.id)

/**
 * The source a call names and its parsed request. An unknown source is SOURCE_UNKNOWN, and a malformed input,
 * including a scope key the source does not declare, is INPUT_INVALID: the contract's two input refusals.
 */
export function eventsRequest(input: unknown): { source: EventSource; request: EventsListRequest } {
  const named = typeof input === "object" && input !== null && !Array.isArray(input) ? (input as Record<string, unknown>)["source"] : undefined
  const source = named === undefined ? SOURCES[0]! : SOURCES.find((candidate) => candidate.id === named)
  if (source === undefined) {
    const known = EVENT_SOURCES.map((id) => `"${id}"`).join(" or ")
    const what = typeof named === "string" && named.length <= 64 && SOURCE_PATTERN.test(named) ? `the source '${named}'` : "the source named"
    throw new GwsError("SOURCE_UNKNOWN", `${what} is not one events_list serves`, { next: `Call events_list without source, or with source ${known}.` })
  }
  const parsed = parseEventsListInput(input, { scopeKeys: source.scopeKeys })
  if (!parsed.ok) throw new GwsError("INPUT_INVALID", parsed.problems.join("; "))
  return { source, request: parsed.value }
}

/**
 * Refuse an event source that is disabled for `account` before resolving the account owner,
 * requesting broker tokens, listing calendars or reading data.
 */
export function assertSourceEnabled(
  runtime: { readonly config: Pick<PluginConfig, "accounts"> },
  account: string,
  sourceId: string,
): void {
  const profile = Object.hasOwn(runtime.config.accounts, account) ? runtime.config.accounts[account] : undefined
  if (profile !== undefined && !profile.enabledServices.includes(sourceId)) {
    throw new GwsError("SOURCE_DISABLED", `service '${sourceId}' is not enabled for '${account}'`, {
      next: `Enable '${sourceId}' in accounts.${account}.enabledServices to read this source.`,
    })
  }
}
