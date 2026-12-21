import type { CallContext } from "../accounts.js"
import type { Runtime } from "../index.js"
import { instantOfDateTime, isCalendarDay } from "../domain/instant.js"
import { clip, recordOf, recordsOf, secretKindsOf } from "../domain/text.js"
import { type SnapshotData, fitPrefix, snapshotEnvelope } from "./budget.js"
import { readData } from "./read.js"

/**
 * `tasks_list`, the contract's list snapshot: the account's open tasks, as a to-do list a person can tick off.
 *
 * - The listing reads the account's task lists, then the tasks gwscli answers, one page. A task that is completed or
 *   deleted is left out: the snapshot is what is still to do, so no item ever carries `done: true`.
 * - Each item's id is the task id, its text the title, its note the description clipped to one line, and its due the
 *   task's due date when it has one. The `list` output's own maxima hold: 50 items, a 200-character text and note, a
 *   128-character id, and a due that is an ISO date or an offset ISO date-time.
 * - A task whose title or note holds a secret is dropped, so a list never carries one, and the whole answer stays inside
 *   the source's `maxBytes` envelope.
 * - `editable` is true: the plugin's task actions change the same list, so a host may offer them beside the snapshot.
 */

/** At most this many items one snapshot answers: the `list` output's own maximum. */
const MAX_ITEMS = 50
/** The text, note and id maxima, the list output's own. */
const TEXT_MAX = 200
const NOTE_MAX = 200
const ID_MAX = 128

/** One item of the list snapshot. */
export interface TaskItem {
  readonly id: string
  readonly text: string
  readonly note?: string
  readonly due?: string
}

/** The snapshot answer: its data and when it was read. */
export interface TaskAnswer {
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
export function taskItemOf(value: unknown): TaskItem | undefined {
  const task = recordOf(value)
  const done = task["status"] === "completed" || task["completed"] === true || typeof task["completed"] === "string" || task["deleted"] === true
  if (done) return undefined
  const id = typeof task["id"] === "string" ? task["id"].trim() : ""
  // The raw title, notes and id are screened before any is cut, so no cut prefix of a secret reaches the item.
  if (id === "" || id.length > ID_MAX || secretKindsOf(id, typeof task["title"] === "string" ? task["title"] : undefined, typeof task["notes"] === "string" ? task["notes"] : undefined).length > 0) return undefined
  const text = clip(task["title"], TEXT_MAX) ?? clip(task["notes"], TEXT_MAX)
  if (text === undefined) return undefined
  const note = clip(task["notes"], NOTE_MAX)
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
    // The lists a person has, then the tasks gwscli answers; the pinned `tasks.list_tasks` reads the signed-in
    // account's tasks with a `filter` rather than a list id, so this snapshot reads that one page and drops the
    // completed and deleted tasks itself.
    await read("tasks.list_task_lists", { pageSize: 50 })
    const tasks = await read("tasks.list_tasks", { pageSize: MAX_ITEMS })
    const items: TaskItem[] = []
    for (const task of recordsOf(tasks["items"] ?? tasks["tasks"])) {
      const item = taskItemOf(task)
      if (item !== undefined) items.push(item)
    }
    const seen = new Set<string>()
    const kept = items.filter((item) => {
      if (seen.has(item.id)) return false
      seen.add(item.id)
      return true
    })
    const at = new Date(now()).toISOString()
    const capped = kept.slice(0, MAX_ITEMS)
    const fit = fitPrefix(capped, (list) => snapshotEnvelope({ items: list, editable: true }, at), TASKS_MAX_BYTES)
    return { at, data: { items: capped.slice(0, fit), editable: true } }
  }
}

/** The source's own envelope ceiling: the `gws.tasks` declaration's `maxBytes`. */
export const TASKS_MAX_BYTES = 65_536
