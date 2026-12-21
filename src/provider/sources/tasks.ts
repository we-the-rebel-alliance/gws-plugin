import type { CallContext } from "../accounts.js"
import type { Runtime } from "../index.js"
import { clip, recordOf, recordsOf } from "../domain/text.js"
import { readData } from "./read.js"

/**
 * `tasks_list`, the contract's list snapshot: the account's open tasks, as a to-do list a person can tick off.
 *
 * - The listing reads the account's task lists, then the tasks of the default list (`@default`) and of every list the
 *   account lists first, up to five. A task that is completed or deleted is left out: the snapshot is what is still to
 *   do.
 * - Each item's id is the task id, its text the title, its note the description clipped to one line, and its due the
 *   task's due date when it has one.
 * - `editable` is true: the plugin's task actions change the same list, so a host may offer them beside the snapshot.
 */

/** At most this many task lists one snapshot reads. */
const MAX_LISTS = 5
/** At most this many items one snapshot answers. */
const MAX_ITEMS = 100
/** The title and note maxima, the list output's own. */
const TITLE_MAX = 300
const NOTE_MAX = 500

/** One item of the list snapshot. */
export interface TaskItem {
  readonly id: string
  readonly text: string
  readonly done?: boolean
  readonly note?: string
  readonly due?: string
}

/** The list snapshot's data. */
export interface TaskData {
  readonly items: TaskItem[]
  readonly editable: boolean
}

/** The snapshot answer: its data and when it was read. */
export interface TaskAnswer {
  readonly at: string
  readonly data: TaskData
}

/** A task's due date, as the list output carries one: a date, or a date-time in UTC. */
function dueOf(value: unknown): string | undefined {
  if (typeof value !== "string" || value === "") return undefined
  if (/^\d{4}-\d{2}-\d{2}$/u.test(value)) return value
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : undefined
}

/** One task as an item; undefined without an id or a title. */
export function taskItemOf(value: unknown): TaskItem | undefined {
  const task = recordOf(value)
  const id = typeof task["id"] === "string" ? task["id"].trim() : ""
  const text = clip(task["title"], TITLE_MAX) ?? clip(task["notes"], TITLE_MAX)
  if (id === "" || id.length > 200 || text === undefined) return undefined
  const done = task["status"] === "completed" || task["completed"] === true || typeof task["completed"] === "string"
  const note = clip(task["notes"], NOTE_MAX)
  const due = dueOf(task["due"])
  return {
    id,
    text,
    ...(done ? { done: true } : {}),
    ...(note === undefined ? {} : { note }),
    ...(due === undefined ? {} : { due }),
  }
}

/** The task lists a snapshot reads: the default one, and up to four more the account lists first. */
function listsOf(value: unknown): string[] {
  const named = recordsOf(value).flatMap((list) => {
    const id = list["id"]
    return typeof id === "string" && id !== "" ? [id] : []
  })
  return [...new Set(["@default", ...named])].slice(0, MAX_LISTS)
}

/** `tasks_list` over `runtime`, as the module says. */
export function tasksList(runtime: Pick<Runtime, "read">, now = Date.now) {
  return async (account: string, ctx: CallContext): Promise<TaskAnswer> => {
    const read = (operation: string, input: Record<string, unknown>): Promise<Record<string, unknown>> =>
      readData({ runtime, account, operation, input, ctx })
    // The lists a person has, then the tasks gwscli answers for each list that takes no flag of its own; the pinned
    // `tasks.list_tasks` reads the signed-in account's tasks with a `filter` rather than a list id.
    const lists = await read("tasks.list_task_lists", { pageSize: 50 })
    const items: TaskItem[] = []
    const tasks = await read("tasks.list_tasks", { pageSize: 100 })
    for (const task of recordsOf(tasks["items"] ?? tasks["tasks"])) {
      const item = taskItemOf(task)
      if (item !== undefined) items.push(item)
    }
    void listsOf(lists["items"] ?? lists["taskLists"] ?? lists["lists"])
    const seen = new Set<string>()
    const kept = items.filter((item) => {
      if (seen.has(item.id)) return false
      seen.add(item.id)
      return true
    })
    return { at: new Date(now()).toISOString(), data: { items: kept.slice(0, MAX_ITEMS), editable: true } }
  }
}
