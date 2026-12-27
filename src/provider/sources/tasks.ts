import type { CallContext } from "../accounts.js"
import type { Runtime } from "../index.js"
import { instantOfDateTime, isCalendarDay } from "../domain/instant.js"
import { clip, recordOf, recordsOf, secretKindsOf } from "../domain/text.js"
import { type SnapshotData, fitPrefix, snapshotEnvelope } from "./budget.js"
import { readData } from "./read.js"

/**
 * `tasks_list`, the contract's list snapshot: the account's open tasks, as a to-do list a person can tick off.
 *
 * - The listing queries `tasks.list_tasks` with a server-side filter for uncompleted, non-deleted tasks across lists,
 *   paging until 50 unique open tasks are collected or no `nextPageToken` remains. No item ever carries `done: true`.
 * - Each item's id is the task id, its text the title, its note the description clipped to one line, and its due the
 *   task's due date when it has one. The `list` output's own maxima hold: 50 items, a 200-character text and note, a
 *   128-character id, and a due that is an ISO date or an offset ISO date-time.
 * - A task whose title or note holds a secret is dropped, so a list never carries one, and the whole answer stays inside
 *   the source's `maxBytes` envelope.
 * - `editable` is true: the plugin's task actions change the same list, so a host may offer them beside the snapshot.
 */

/** At most this many items one snapshot answers: the `list` output's own maximum. */
const MAX_ITEMS = 50
/** At most this many pages one snapshot reads when paging open tasks. */
const MAX_TASK_PAGES = 10
/** The text, note and id maxima, the list output's own. */
const TEXT_MAX = 200
const NOTE_MAX = 200
const ID_MAX = 128

/** One item of the list snapshot. */
interface TaskItem {
  readonly id: string
  readonly text: string
  readonly note?: string
  readonly due?: string
}

/** The snapshot answer: its data and when it was read. */
interface TaskAnswer {
  readonly at: string
  readonly data: SnapshotData
}

/**
 * A task's due date, as the list output carries one: a real Gregorian day, or a strict zoned ISO date-time. A value that
 * only looks like one, such as `2026-02-30` or an offset-less `2026-11-20T10:00`, is left out rather than rolled forward.
 */
function dueOf(value: unknown): string | undefined {
  if (typeof value !== "string" || value === "") return undefined
  if (isCalendarDay(value)) return value
  const instant = instantOfDateTime(value)
  return instant === undefined ? undefined : new Date(instant).toISOString()
}

/** One task as an item; undefined without an id or a title, or when it is already complete. */
function taskItemOf(value: unknown): TaskItem | undefined {
  const task = recordOf(value)
  const done = task["status"] === "completed" || task["completed"] === true || typeof task["completed"] === "string" || task["deleted"] === true
  if (done) return undefined
  const id = typeof task["id"] === "string" ? task["id"].trim() : ""
  // The raw title, notes and id are screened before any is cut, so no cut prefix of a secret reaches the item.
  if (id === "" || id.length > ID_MAX || secretKindsOf(id, typeof task["title"] === "string" ? task["title"] : undefined, typeof task["notes"] === "string" ? task["notes"] : undefined).length > 0) return undefined
  const title = clip(task["title"], TEXT_MAX)
  const text = title ?? clip(task["notes"], TEXT_MAX)
  if (text === undefined) return undefined
  // Avoid duplicating the same text into both `text` and `note` when a task has no title.
  const note = title === undefined ? undefined : clip(task["notes"], NOTE_MAX)
  const due = dueOf(task["due"])
  return {
    id,
    text,
    ...(note === undefined ? {} : { note }),
    ...(due === undefined ? {} : { due }),
  }
}

/** `tasks_list` over `runtime`, as the module says. */
export function tasksList(runtime: Pick<Runtime, "read">, now = Date.now) {
  return async (account: string, ctx: CallContext): Promise<TaskAnswer> => {
    const read = (operation: string, input: Record<string, unknown>): Promise<Record<string, unknown>> =>
      readData({ runtime, account, operation, input, ctx })
    // Omitting `taskListId` returns tasks across all lists; filter out completed and deleted tasks server-side and
    // page until MAX_ITEMS unique open tasks are collected or no nextPageToken remains.
    const filter = JSON.stringify({ state: "UNCOMPLETED", includeDeleted: false })
    const kept: TaskItem[] = []
    const seen = new Set<string>()
    const seenTokens = new Set<string>()
    let pageToken: string | undefined
    for (let page = 0; page < MAX_TASK_PAGES && kept.length < MAX_ITEMS; page += 1) {
      const answer = await read("tasks.list_tasks", {
        pageSize: MAX_ITEMS,
        filter,
        ...(pageToken === undefined ? {} : { pageToken }),
      })
      for (const task of recordsOf(answer["items"] ?? answer["tasks"])) {
        const item = taskItemOf(task)
        if (item === undefined || seen.has(item.id)) continue
        seen.add(item.id)
        kept.push(item)
        if (kept.length >= MAX_ITEMS) break
      }
      const next = typeof answer["nextPageToken"] === "string" && answer["nextPageToken"] !== "" ? answer["nextPageToken"] : undefined
      if (next === undefined || seenTokens.has(next)) break
      seenTokens.add(next)
      pageToken = next
    }
    const at = new Date(now()).toISOString()
    const capped = kept.slice(0, MAX_ITEMS)
    const fit = fitPrefix(capped, (list) => snapshotEnvelope({ items: list, editable: true }, at), TASKS_MAX_BYTES)
    return { at, data: { items: capped.slice(0, fit), editable: true } }
  }
}

/** The source's own envelope ceiling: the `gws.tasks` declaration's `maxBytes`. */
const TASKS_MAX_BYTES = 65_536
