import { describe, expect, it } from "vitest"
import { EVENT_LIMITS, type EventsListResult, resultProblems } from "@we-the-rebel-alliance/plugin-contract/events"
import { GwsError } from "../../src/provider/domain/errors.js"
import { NOISE_QUERY } from "../../src/provider/domain/gmail.js"
import { GMAIL_SOURCE, gmailEvents } from "../../src/provider/sources/gmail-events.js"
import { PAGE_MAX_BYTES } from "../../src/provider/sources/page.js"

/**
 * Gmail's cursor is the provider's history record and, in the search fallback, the last provider id. Two messages can
 * share one `internalDate`; a cursor that resumed after the timestamp alone would skip the second. This walks a page
 * boundary with `limit: 1` and both messages at the same time, and checks self-sent actors and history removals.
 */
const NOW = Date.parse("2026-11-02T12:00:00.000Z")
const SINCE = Date.parse("2026-11-01T00:00:00Z")
const ACCOUNT = "work"

interface MessageOptions {
  readonly from?: string
  readonly to?: string
  readonly threadId?: string
  readonly labelIds?: string[]
  readonly subject?: string
}

interface HistoryRecord {
  readonly id: string
  readonly messagesAdded?: Array<{ message: { id: string; labelIds?: string[] } }>
  readonly messagesDeleted?: Array<{ message: { id: string } }>
  readonly labelsAdded?: Array<{ labelIds: string[]; message: { id: string; labelIds?: string[] } }>
  readonly labelsRemoved?: Array<{ labelIds: string[]; message: { id: string; labelIds?: string[] } }>
}

function message(id: string, at: string, options: MessageOptions = {}) {
  return {
    id,
    threadId: options.threadId ?? id,
    labelIds: options.labelIds ?? ["INBOX"],
    snippet: `Synthetic ${id}`,
    internalDate: String(Date.parse(at)),
    payload: {
      mimeType: "text/plain",
      headers: [
        { name: "From", value: options.from ?? `Sender <${id}@example.test>` },
        { name: "To", value: options.to ?? "ana@example.test" },
        { name: "Subject", value: options.subject ?? `Subject ${id}` },
      ],
      body: { data: "" },
    },
  }
}

/**
 * A Gmail that answers as Google does: `messages.list` newest first and ignoring nothing, `history.list` with records
 * after `startHistoryId`. It records each read's operation and parameters, so a test can check the search or history
 * parameters it sent.
 */
function gmail(rows: Array<[id: string, at: string, options?: MessageOptions]>, ownerEmail = "ana@example.test") {
  const calls: Array<{ operation: string; params?: Record<string, unknown>; fields?: string }> = []
  const messages = new Map(rows.map(([id, at, options]) => [id, message(id, at, options)]))
  const historyLog: HistoryRecord[] = []
  const failStatus = new Map<string, number>()
  let head = 1000
  const pushHistory = (record: Omit<HistoryRecord, "id">) => {
    head += 1
    historyLog.push({ id: String(head), ...record })
    return String(head)
  }
  return {
    calls,
    /** Fail `messages.get` for `id` with an HTTP status (404 or 500); omit status to clear. */
    failGet(id: string, status?: number) {
      if (status === undefined) failStatus.delete(id)
      else failStatus.set(id, status)
    },
    /** Stores a message without creating a history record (for tests that assemble a combined history record). */
    put(id: string, at: string, options: MessageOptions = {}) {
      const built = message(id, at, options)
      messages.set(id, built)
      return built
    },
    /** A message that arrives after the first read, and the history record that lists it. */
    add(id: string, at: string, options: MessageOptions = {}) {
      const built = message(id, at, options)
      messages.set(id, built)
      return pushHistory({ messagesAdded: [{ message: { id, labelIds: built.labelIds } }] })
    },
    /** Appends an arbitrary history record (deletions, label changes, or combined changes) at the next history id. */
    recordHistory(record: Omit<HistoryRecord, "id">) {
      return pushHistory(record)
    },
    /** Deletes a message from the mailbox and records `messagesDeleted`. */
    deleteMessage(id: string) {
      messages.delete(id)
      return pushHistory({ messagesDeleted: [{ message: { id } }] })
    },
    /** Removes labels from a message and records `labelsRemoved`. */
    removeLabels(id: string, labelIds: string[]) {
      const existing = messages.get(id)
      const nextLabels = existing ? existing.labelIds.filter((label) => !labelIds.includes(label)) : []
      if (existing) existing.labelIds = nextLabels
      return pushHistory({ labelsRemoved: [{ labelIds, message: { id, labelIds: nextLabels } }] })
    },
    /** Adds labels to a message and records `labelsAdded`. */
    addLabels(id: string, labelIds: string[]) {
      const existing = messages.get(id)
      const nextLabels = existing ? [...new Set([...existing.labelIds, ...labelIds])] : [...labelIds]
      if (existing) existing.labelIds = nextLabels
      return pushHistory({ labelsAdded: [{ labelIds, message: { id, labelIds: nextLabels } }] })
    },
    read: async (input: { operation: string; params?: Record<string, unknown>; fields?: string }) => {
      calls.push({ operation: input.operation, params: input.params, fields: input.fields })
      if (input.operation === "gmail.users.getProfile") {
        return { data: { emailAddress: ownerEmail, historyId: String(head) } }
      }
      if (input.operation === "gmail.users.messages.list") {
        return { data: { messages: [...messages.keys()].reverse().map((id) => ({ id })) } }
      }
      if (input.operation === "gmail.users.messages.get") {
        const id = input.params?.["id"]
        if (typeof id === "string" && failStatus.has(id)) {
          const status = failStatus.get(id)!
          throw new GwsError("GWS_API_ERROR", `simulated ${status} for ${id}`, { status })
        }
        const found = typeof id === "string" ? messages.get(id) : undefined
        if (found === undefined) throw new GwsError("GWS_API_ERROR", `no message ${String(id)}`, { status: 404 })
        return { data: found }
      }
      if (input.operation === "gmail.users.history.list") {
        const start = BigInt(String(input.params?.["startHistoryId"] ?? "0"))
        const history = historyLog.filter((entry) => BigInt(entry.id) > start)
        return { data: { historyId: String(head), history } }
      }
      throw new Error(`unexpected operation ${input.operation}`)
    },
  }
}

const ctx = { sessionId: "session", agentId: "build", signal: new AbortController().signal }
const ids = (page: EventsListResult) => page.events.map((event) => event.external_id)
const searches = (box: ReturnType<typeof gmail>) => box.calls.filter((call) => call.operation === "gmail.users.messages.list").map((call) => String(call.params?.["q"]))
const AT = "2026-11-01T10:00:00.000Z"

describe("Gmail events across a same-timestamp page boundary", () => {
  it("keeps a since older than the first-run window, returning each same-timestamp message once", async () => {
    // SINCE is 36 hours before NOW: a dropped filter defaulting to 24 hours would exclude both messages.
    const box = gmail([
      ["msg_a", AT],
      ["msg_b", AT],
    ])
    const first = await gmailEvents(box as never, ACCOUNT, { since: SINCE, limit: 1 }, ctx, NOW)
    expect(ids(first)).toEqual(["msg_a"])
    expect(first.more).toBe(true)
    expect(first.source).toBe(GMAIL_SOURCE)
    expect(resultProblems(first, 1, PAGE_MAX_BYTES)).toEqual([])

    const second = await gmailEvents(box as never, ACCOUNT, { cursor: first.cursor, limit: 1 }, ctx, NOW)
    expect(ids(second)).toEqual(["msg_b"])
    expect(second.more).toBe(false)
    expect(resultProblems(second, 1, PAGE_MAX_BYTES)).toEqual([])

    const third = await gmailEvents(box as never, ACCOUNT, { cursor: second.cursor, limit: 1 }, ctx, NOW)
    expect(ids(third)).toEqual([])
    expect(third.more).toBe(false)
    expect(resultProblems(third, 1, PAGE_MAX_BYTES)).toEqual([])
  })
})

describe("Gmail events narrowed by a search", () => {
  it("sends the query with the noise filter and the window, and never follows history", async () => {
    const box = gmail([
      ["msg_a", "2026-11-01T09:00:00.000Z"],
      ["msg_b", "2026-11-01T10:00:00.000Z"],
    ])
    const first = await gmailEvents(box as never, ACCOUNT, { since: SINCE, limit: 10, scope: { query: "in:inbox" } }, ctx, NOW)
    expect(ids(first)).toEqual(["msg_a", "msg_b"])
    expect(first.more).toBe(false)
    expect(first.scope).toEqual({ query: "in:inbox" })
    expect(searches(box)).toEqual([`after:${Math.floor(SINCE / 1000) - 1} in:inbox ${NOISE_QUERY}`])
    expect(box.calls.some((call) => call.operation === "gmail.users.history.list")).toBe(false)
    expect(resultProblems(first, 10, PAGE_MAX_BYTES)).toEqual([])

    box.add("msg_c", "2026-11-01T11:00:00.000Z")
    const second = await gmailEvents(box as never, ACCOUNT, { cursor: first.cursor, limit: 10, scope: { query: "in:inbox" } }, ctx, NOW)
    expect(ids(second)).toEqual(["msg_c"])
    expect(second.more).toBe(false)
    expect(resultProblems(second, 10, PAGE_MAX_BYTES)).toEqual([])
  })

  it("refuses a search that is empty and an order it does not read", async () => {
    const box = gmail([["msg_a", AT]])
    await expect(gmailEvents(box as never, ACCOUNT, { limit: 10, scope: { query: "  " } }, ctx, NOW)).rejects.toThrow(/^INPUT_INVALID: Scope\.query must be one Gmail search/)
    await expect(gmailEvents(box as never, ACCOUNT, { limit: 10, scope: { query: ["in:inbox"] } }, ctx, NOW)).rejects.toThrow(/^INPUT_INVALID: Scope\.query must be one Gmail search/)
    await expect(gmailEvents(box as never, ACCOUNT, { limit: 10, scope: { order: "sideways" } }, ctx, NOW)).rejects.toThrow(/^INPUT_INVALID: Scope\.order must be "oldest" or "newest"/)
    expect(box.calls).toEqual([])
  })
})

describe("Gmail events read newest first", () => {
  it("lists the newest matches oldest first, with no lower bound when since is absent", async () => {
    const box = gmail([
      ["msg_a", "2026-11-01T09:00:00.000Z"],
      ["msg_b", "2026-11-01T10:00:00.000Z"],
      ["msg_c", "2026-11-01T11:00:00.000Z"],
    ])
    const page = await gmailEvents(box as never, ACCOUNT, { limit: 2, scope: { order: "newest" } }, ctx, NOW)
    expect(ids(page)).toEqual(["msg_b", "msg_c"])
    expect(page.more).toBe(false)
    expect(page.scope).toEqual({ order: "newest" })
    expect(searches(box)).toEqual([NOISE_QUERY])
    expect(resultProblems(page, 2, PAGE_MAX_BYTES)).toEqual([])

    box.add("msg_d", "2026-11-02T09:00:00.000Z")
    const next = await gmailEvents(box as never, ACCOUNT, { cursor: page.cursor, limit: 2, scope: { order: "newest" } }, ctx, NOW)
    expect(ids(next)).toEqual(["msg_d"])
    expect(next.more).toBe(false)
    expect(resultProblems(next, 2, PAGE_MAX_BYTES)).toEqual([])
  })

  it("says a window with more matches than the page carries was read only in part", async () => {
    const box = gmail([
      ["msg_a", "2026-11-01T09:00:00.000Z"],
      ["msg_b", "2026-11-01T10:00:00.000Z"],
      ["msg_c", "2026-11-01T11:00:00.000Z"],
    ])
    const page = await gmailEvents(box as never, ACCOUNT, { since: SINCE, limit: 1, scope: { order: "newest" } }, ctx, NOW)
    expect(ids(page)).toEqual(["msg_c"])
    expect(page.gap).toEqual({ reason: "window-truncated", since: new Date(SINCE).toISOString() })
    expect(resultProblems(page, 1, PAGE_MAX_BYTES)).toEqual([])
  })

  it("keeps reading the search when it has a query", async () => {
    const box = gmail([
      ["msg_a", "2026-11-01T09:00:00.000Z"],
      ["msg_b", "2026-11-01T10:00:00.000Z"],
    ])
    const first = await gmailEvents(box as never, ACCOUNT, { limit: 1, scope: { query: "in:inbox", order: "newest" } }, ctx, NOW)
    expect(ids(first)).toEqual(["msg_b"])
    expect(first.more).toBe(false)
    expect(searches(box)).toEqual([`in:inbox ${NOISE_QUERY}`])

    box.add("msg_c", "2026-11-02T11:00:00.000Z")
    const second = await gmailEvents(box as never, ACCOUNT, { cursor: first.cursor, limit: 1, scope: { query: "in:inbox", order: "newest" } }, ctx, NOW)
    expect(ids(second)).toEqual(["msg_c"])
    expect(box.calls.some((call) => call.operation === "gmail.users.history.list")).toBe(false)
    expect(resultProblems(second, 1, PAGE_MAX_BYTES)).toEqual([])
  })
})

describe("Gmail events cursor scope", () => {
  it("refuses a cursor read under another scope", async () => {
    const box = gmail([["msg_a", AT]])
    const page = await gmailEvents(box as never, ACCOUNT, { limit: 10, since: SINCE, scope: { query: "in:inbox" } }, ctx, NOW)
    await expect(gmailEvents(box as never, ACCOUNT, { cursor: page.cursor, limit: 10 }, ctx, NOW)).rejects.toThrow(/^CURSOR_INVALID: /)
    await expect(gmailEvents(box as never, ACCOUNT, { cursor: page.cursor, limit: 10, scope: { query: "label:work" } }, ctx, NOW)).rejects.toThrow(/^CURSOR_INVALID: /)
  })
})

describe("Gmail events self-sent actor marking", () => {
  it("marks the owner's own SENT message with self: true on the from actor and leaves external senders unmarked", async () => {
    const box = gmail(
      [
        ["msg_in", "2026-11-01T09:00:00.000Z", { threadId: "t1", from: "Ama Mensah <ama@example.test>", to: "Ana Silva <ana@example.test>", labelIds: ["INBOX"] }],
        ["msg_sent", "2026-11-01T10:00:00.000Z", { threadId: "t1", from: "Ana Silva <ANA@Example.Test>", to: "Ama Mensah <ama@example.test>", labelIds: ["SENT"] }],
      ],
      "Ana@Example.Test",
    )
    const page = await gmailEvents(box as never, ACCOUNT, { since: SINCE, limit: 10 }, ctx, NOW)
    expect(resultProblems(page, 10, PAGE_MAX_BYTES)).toEqual([])
    expect(ids(page)).toEqual(["msg_in", "msg_sent"])

    const incoming = page.events[0]!
    expect(incoming.actors).toEqual([
      { role: "from", id: "mailto:ama@example.test", name: "Ama Mensah" },
      { role: "to", id: "mailto:ana@example.test", name: "Ana Silva" },
    ])
    expect(incoming.actors[0]?.self).toBeUndefined()
    expect(incoming.actors[1]?.self).toBeUndefined()

    const sent = page.events[1]!
    expect(sent.actors).toEqual([
      { role: "from", id: "mailto:ana@example.test", name: "Ana Silva", self: true },
      { role: "to", id: "mailto:ama@example.test", name: "Ama Mensah" },
    ])
    expect(sent.labels).toEqual(["sent"])
  })

  it("marks an incremental self-sent reply arriving through history.list with self: true", async () => {
    const box = gmail([["msg_in", "2026-11-01T09:00:00.000Z", { threadId: "t1" }]])
    const first = await gmailEvents(box as never, ACCOUNT, { since: SINCE, limit: 10 }, ctx, NOW)
    expect(resultProblems(first, 10, PAGE_MAX_BYTES)).toEqual([])

    box.add("msg_reply", "2026-11-01T11:00:00.000Z", {
      threadId: "t1",
      from: "Ana <ana@example.test>",
      to: "msg_in@example.test",
      labelIds: ["SENT"],
    })
    const second = await gmailEvents(box as never, ACCOUNT, { cursor: first.cursor, limit: 10 }, ctx, NOW)
    expect(resultProblems(second, 10, PAGE_MAX_BYTES)).toEqual([])
    expect(ids(second)).toEqual(["msg_reply"])
    expect(second.events[0]?.thread).toBe("gmail-thread:t1")
    expect(second.events[0]?.actors[0]).toEqual({ role: "from", id: "mailto:ana@example.test", name: "Ana", self: true })
  })
})

describe("Gmail events history removals", () => {
  const AS_OF = new Date(NOW).toISOString()

  it("emits deleted removals for messagesDeleted and advances the cursor without stalling", async () => {
    const box = gmail([["msg_a", AT]])
    const first = await gmailEvents(box as never, ACCOUNT, { since: SINCE, limit: 10 }, ctx, NOW)
    expect(first.removals).toBeUndefined()
    expect(resultProblems(first, 10, PAGE_MAX_BYTES)).toEqual([])

    box.deleteMessage("msg_a")
    const second = await gmailEvents(box as never, ACCOUNT, { cursor: first.cursor, limit: 10 }, ctx, NOW)
    expect(ids(second)).toEqual([])
    expect(second.removals).toEqual([{ external_id: "msg_a", at: AS_OF, reason: "deleted" }])
    expect(second.more).toBe(false)
    expect(resultProblems(second, 10, PAGE_MAX_BYTES)).toEqual([])

    const historyCall = box.calls.findLast((call) => call.operation === "gmail.users.history.list")
    expect(historyCall?.params?.["historyTypes"]).toEqual(["messageAdded", "messageDeleted", "labelAdded", "labelRemoved"])

    const third = await gmailEvents(box as never, ACCOUNT, { cursor: second.cursor, limit: 10 }, ctx, NOW)
    expect(ids(third)).toEqual([])
    expect(third.removals).toBeUndefined()
    expect(third.more).toBe(false)
    expect(resultProblems(third, 10, PAGE_MAX_BYTES)).toEqual([])
  })

  it("emits withheld removals when labelsRemoved removes INBOX and ignores non-INBOX label removals", async () => {
    const box = gmail([
      ["msg_a", "2026-11-01T09:00:00.000Z", { labelIds: ["INBOX", "UNREAD"] }],
      ["msg_b", "2026-11-01T10:00:00.000Z", { labelIds: ["INBOX", "UNREAD"] }],
    ])
    const first = await gmailEvents(box as never, ACCOUNT, { since: SINCE, limit: 10 }, ctx, NOW)

    // Marking msg_a read leaves it in INBOX; archiving msg_b removes INBOX.
    box.removeLabels("msg_a", ["UNREAD"])
    box.removeLabels("msg_b", ["INBOX", "UNREAD"])

    const second = await gmailEvents(box as never, ACCOUNT, { cursor: first.cursor, limit: 10 }, ctx, NOW)
    expect(ids(second)).toEqual([])
    expect(second.removals).toEqual([{ external_id: "msg_b", at: AS_OF, reason: "withheld" }])
    expect(second.more).toBe(false)
    expect(resultProblems(second, 10, PAGE_MAX_BYTES)).toEqual([])

    const third = await gmailEvents(box as never, ACCOUNT, { cursor: second.cursor, limit: 10 }, ctx, NOW)
    expect(third.removals).toBeUndefined()
    expect(third.more).toBe(false)
    expect(resultProblems(third, 10, PAGE_MAX_BYTES)).toEqual([])
  })

  it("emits deleted removals when labelsAdded adds TRASH or SPAM and coalesces with INBOX removal", async () => {
    const box = gmail([
      ["msg_trash", "2026-11-01T09:00:00.000Z"],
      ["msg_spam", "2026-11-01T09:30:00.000Z"],
      ["msg_star", "2026-11-01T10:00:00.000Z"],
      ["msg_archive_then_trash", "2026-11-01T10:30:00.000Z"],
    ])
    const first = await gmailEvents(box as never, ACCOUNT, { since: SINCE, limit: 10 }, ctx, NOW)

    // Real Gmail trash combines labelsAdded TRASH and labelsRemoved INBOX in one record.
    box.recordHistory({
      labelsAdded: [{ labelIds: ["TRASH"], message: { id: "msg_trash", labelIds: ["TRASH"] } }],
      labelsRemoved: [{ labelIds: ["INBOX"], message: { id: "msg_trash", labelIds: ["TRASH"] } }],
    })
    box.addLabels("msg_spam", ["SPAM"])
    box.addLabels("msg_star", ["STARRED"])
    // Archiving then trashing in two separate records on the same page also coalesces to one deleted entry.
    box.removeLabels("msg_archive_then_trash", ["INBOX"])
    box.addLabels("msg_archive_then_trash", ["TRASH"])

    const second = await gmailEvents(box as never, ACCOUNT, { cursor: first.cursor, limit: 10 }, ctx, NOW)
    expect(ids(second)).toEqual([])
    expect(second.removals).toEqual([
      { external_id: "msg_trash", at: AS_OF, reason: "deleted" },
      { external_id: "msg_spam", at: AS_OF, reason: "deleted" },
      { external_id: "msg_archive_then_trash", at: AS_OF, reason: "deleted" },
    ])
    expect(second.more).toBe(false)
    expect(resultProblems(second, 10, PAGE_MAX_BYTES)).toEqual([])
  })

  it("handles same-page arrival plus archive, delete, and retryable fetch failure without contract conflicts", async () => {
    const box = gmail([["msg_seed", "2026-11-01T08:00:00.000Z"]])
    const first = await gmailEvents(box as never, ACCOUNT, { since: SINCE, limit: 10 }, ctx, NOW)

    // msg_archived arrives and is archived in the same page (valid tombstone: event + withheld removal).
    box.add("msg_archived", "2026-11-01T09:00:00.000Z")
    box.removeLabels("msg_archived", ["INBOX"])
    // msg_gone arrives and is deleted in the same page (messages.get 404 -> only deleted removal).
    box.add("msg_gone", "2026-11-01T09:30:00.000Z")
    box.deleteMessage("msg_gone")

    const second = await gmailEvents(box as never, ACCOUNT, { cursor: first.cursor, limit: 10 }, ctx, NOW)
    expect(ids(second)).toEqual(["msg_archived"])
    expect(second.events[0]?.labels).toEqual([])
    expect(second.removals).toEqual([
      { external_id: "msg_archived", at: AS_OF, reason: "withheld" },
      { external_id: "msg_gone", at: AS_OF, reason: "deleted" },
    ])
    expect(resultProblems(second, 10, PAGE_MAX_BYTES)).toEqual([])

    // If a message fails transiently on messages.get, it must not also appear in removals[] while failed[].
    box.add("msg_retry", "2026-11-01T10:00:00.000Z")
    box.removeLabels("msg_retry", ["INBOX"])
    box.failGet("msg_retry", 500)

    const third = await gmailEvents(box as never, ACCOUNT, { cursor: second.cursor, limit: 10 }, ctx, NOW)
    expect(third.failed).toEqual([{ external_id: "msg_retry", code: "UNAVAILABLE" }])
    expect(third.removals).toBeUndefined()
    expect(third.cursor).toBe(second.cursor)
    expect(resultProblems(third, 10, PAGE_MAX_BYTES)).toEqual([])

    box.failGet("msg_retry")
    const fourth = await gmailEvents(box as never, ACCOUNT, { cursor: third.cursor, limit: 10 }, ctx, NOW)
    expect(ids(fourth)).toEqual(["msg_retry"])
    expect(fourth.failed).toBeUndefined()
    expect(fourth.removals).toEqual([{ external_id: "msg_retry", at: AS_OF, reason: "withheld" }])
    expect(resultProblems(fourth, 10, PAGE_MAX_BYTES)).toEqual([])
  })

  it("paginates cleanly across the removal limit and mixed add/remove history records", async () => {
    const box = gmail([["msg_seed", "2026-11-01T08:00:00.000Z"]])
    const first = await gmailEvents(box as never, ACCOUNT, { since: SINCE, limit: 10 }, ctx, NOW)

    // Exceed EVENT_LIMITS.refused (500) removals to verify paging and cursor resumption.
    const total = EVENT_LIMITS.refused + 5
    box.recordHistory({
      labelsRemoved: Array.from({ length: total }, (_, index) => ({
        labelIds: ["INBOX"],
        message: { id: `msg_r_${index}`, labelIds: [] },
      })),
    })

    const page1 = await gmailEvents(box as never, ACCOUNT, { cursor: first.cursor, limit: 10 }, ctx, NOW)
    expect(page1.removals).toHaveLength(EVENT_LIMITS.refused)
    expect(page1.more).toBe(true)
    expect(resultProblems(page1, 10, PAGE_MAX_BYTES)).toEqual([])

    const page2 = await gmailEvents(box as never, ACCOUNT, { cursor: page1.cursor, limit: 10 }, ctx, NOW)
    expect(page2.removals).toHaveLength(5)
    expect(page2.more).toBe(false)
    expect(resultProblems(page2, 10, PAGE_MAX_BYTES)).toEqual([])

    const page3 = await gmailEvents(box as never, ACCOUNT, { cursor: page2.cursor, limit: 10 }, ctx, NOW)
    expect(page3.removals).toBeUndefined()
    expect(page3.more).toBe(false)
    expect(resultProblems(page3, 10, PAGE_MAX_BYTES)).toEqual([])
  })

  it("resumes mid-record across a limit boundary without dropping or repeating additions or removals", async () => {
    const box = gmail([["msg_seed", "2026-11-01T08:00:00.000Z"]])
    const first = await gmailEvents(box as never, ACCOUNT, { since: SINCE, limit: 10 }, ctx, NOW)

    // Combine two additions and an inbox removal inside a single Gmail history record.
    box.put("msg_1", "2026-11-01T09:00:00.000Z")
    box.put("msg_2", "2026-11-01T10:00:00.000Z")
    box.recordHistory({
      messagesAdded: [
        { message: { id: "msg_1", labelIds: ["INBOX"] } },
        { message: { id: "msg_2", labelIds: ["INBOX"] } },
      ],
      labelsRemoved: [{ labelIds: ["INBOX"], message: { id: "msg_seed", labelIds: [] } }],
    })

    const p1 = await gmailEvents(box as never, ACCOUNT, { cursor: first.cursor, limit: 1 }, ctx, NOW)
    expect(ids(p1)).toEqual(["msg_1"])
    expect(p1.removals).toBeUndefined()
    expect(p1.more).toBe(true)
    expect(resultProblems(p1, 1, PAGE_MAX_BYTES)).toEqual([])

    const p2 = await gmailEvents(box as never, ACCOUNT, { cursor: p1.cursor, limit: 1 }, ctx, NOW)
    expect(ids(p2)).toEqual(["msg_2"])
    expect(p2.removals).toEqual([{ external_id: "msg_seed", at: AS_OF, reason: "withheld" }])
    expect(p2.more).toBe(false)
    expect(resultProblems(p2, 1, PAGE_MAX_BYTES)).toEqual([])

    const p3 = await gmailEvents(box as never, ACCOUNT, { cursor: p2.cursor, limit: 1 }, ctx, NOW)
    expect(ids(p3)).toEqual([])
    expect(p3.removals).toBeUndefined()
    expect(p3.more).toBe(false)
    expect(resultProblems(p3, 1, PAGE_MAX_BYTES)).toEqual([])
  })

  it("delivers inbox removals on incremental calls after an order: newest read", async () => {
    const box = gmail([
      ["msg_a", "2026-11-01T09:00:00.000Z"],
      ["msg_b", "2026-11-01T10:00:00.000Z"],
    ])
    const first = await gmailEvents(box as never, ACCOUNT, { limit: 2, scope: { order: "newest" } }, ctx, NOW)
    expect(ids(first)).toEqual(["msg_a", "msg_b"])
    expect(resultProblems(first, 2, PAGE_MAX_BYTES)).toEqual([])

    box.removeLabels("msg_b", ["INBOX"])
    const second = await gmailEvents(box as never, ACCOUNT, { cursor: first.cursor, limit: 2, scope: { order: "newest" } }, ctx, NOW)
    expect(ids(second)).toEqual([])
    expect(second.removals).toEqual([{ external_id: "msg_b", at: AS_OF, reason: "withheld" }])
    expect(second.more).toBe(false)
    expect(resultProblems(second, 2, PAGE_MAX_BYTES)).toEqual([])
  })
})
