import { describe, expect, it } from "vitest"
import { type EventsListResult, resultProblems } from "@we-the-rebel-alliance/plugin-contract/events"
import { GwsError } from "../../src/provider/domain/errors.js"
import { NOISE_QUERY } from "../../src/provider/domain/gmail.js"
import { GMAIL_SOURCE, gmailEvents } from "../../src/provider/sources/gmail-events.js"
import { PAGE_MAX_BYTES } from "../../src/provider/sources/page.js"

/**
 * Gmail's cursor is the provider's history record and, in the search fallback, the last provider id. Two messages can
 * share one `internalDate`; a cursor that resumed after the timestamp alone would skip the second. This walks a page
 * boundary with `limit: 1` and both messages at the same time, and checks self-sent actors, history removals, restores
 * and inbox-label updates across whole-mailbox and inbox-narrowed feeds.
 */
const NOW = Date.parse("2026-11-02T12:00:00.000Z")
const SINCE = Date.parse("2026-11-01T00:00:00Z")
const ACCOUNT = "work"
const MAX_REMOVALS = 500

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
  readonly messagesDeleted?: Array<{ message: { id: string; labelIds?: string[] } }>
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

/** Filters one history record to entries matching `labelId`, mirroring Gmail's `history.list` `labelId` parameter. */
function filterHistoryByLabel(entry: HistoryRecord, labelId: string): HistoryRecord | undefined {
  const messagesAdded = entry.messagesAdded?.filter((item) => item.message.labelIds === undefined || item.message.labelIds.includes(labelId))
  const messagesDeleted = entry.messagesDeleted?.filter((item) => item.message.labelIds === undefined || item.message.labelIds.includes(labelId))
  const labelsAdded = entry.labelsAdded?.filter((item) => item.labelIds.includes(labelId) || item.message.labelIds?.includes(labelId))
  const labelsRemoved = entry.labelsRemoved?.filter((item) => item.labelIds.includes(labelId) || item.message.labelIds?.includes(labelId))
  const filtered: HistoryRecord = {
    id: entry.id,
    ...(messagesAdded && messagesAdded.length > 0 ? { messagesAdded } : {}),
    ...(messagesDeleted && messagesDeleted.length > 0 ? { messagesDeleted } : {}),
    ...(labelsAdded && labelsAdded.length > 0 ? { labelsAdded } : {}),
    ...(labelsRemoved && labelsRemoved.length > 0 ? { labelsRemoved } : {}),
  }
  return filtered.messagesAdded || filtered.messagesDeleted || filtered.labelsAdded || filtered.labelsRemoved ? filtered : undefined
}

/**
 * A Gmail that answers as Google does: `messages.list` newest first, `history.list` with records after `startHistoryId`
 * (filtered by `labelId` when requested, and answering 404 for expired history ids). It records each read's operation,
 * parameters and field mask, so a test can verify the exact API calls sent.
 */
function gmail(rows: Array<[id: string, at: string, options?: MessageOptions]>, ownerEmail = "ana@example.test") {
  const calls: Array<{ operation: string; params?: Record<string, unknown>; fields?: string }> = []
  const messages = new Map(rows.map(([id, at, options]) => [id, message(id, at, options)]))
  const historyLog: HistoryRecord[] = []
  const failStatus = new Map<string, number>()
  let head = 1000
  let minHistoryId = 0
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
    /** Expires all history ids below `floor` and advances the mailbox head past it so `history.list` answers 404. */
    expireHistory(floor: number) {
      minHistoryId = floor
      if (head < floor) head = floor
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
    /** Deletes a message from the mailbox and records `messagesDeleted` with its prior labels when known. */
    deleteMessage(id: string) {
      const existing = messages.get(id)
      messages.delete(id)
      return pushHistory({ messagesDeleted: [{ message: { id, ...(existing ? { labelIds: existing.labelIds } : {}) } }] })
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
        const q = String(input.params?.["q"] ?? "")
        const inboxRequired = /\b(?:in|label):inbox\b/i.test(q)
        const matching = [...messages.values()]
          .filter((entry) => !entry.labelIds.includes("TRASH") && !entry.labelIds.includes("SPAM"))
          .filter((entry) => !inboxRequired || entry.labelIds.includes("INBOX"))
          .reverse()
          .map((entry) => ({ id: entry.id }))
        return { data: { messages: matching } }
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
        if (start < BigInt(minHistoryId)) {
          throw new GwsError("GWS_API_ERROR", `history id ${start.toString()} expired`, { status: 404 })
        }
        const labelId = typeof input.params?.["labelId"] === "string" ? input.params["labelId"] : undefined
        const afterStart = historyLog.filter((entry) => BigInt(entry.id) > start)
        const history = labelId === undefined ? afterStart : afterStart.flatMap((entry) => {
          const matched = filterHistoryByLabel(entry, labelId)
          return matched ? [matched] : []
        })
        return { data: { historyId: String(head), history } }
      }
      throw new Error(`unexpected operation ${input.operation}`)
    },
  }
}

const ctx = { sessionId: "session", agentId: "build", signal: new AbortController().signal }
const ids = (page: EventsListResult) => page.events.map((event) => event.external_id)
const searches = (box: ReturnType<typeof gmail>) => box.calls.filter((call) => call.operation === "gmail.users.messages.list").map((call) => String(call.params?.["q"]))
const historyCalls = (box: ReturnType<typeof gmail>) => box.calls.filter((call) => call.operation === "gmail.users.history.list")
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
  it("sends a non-inbox query with the noise filter and the window, and never follows history", async () => {
    const box = gmail([
      ["msg_a", "2026-11-01T09:00:00.000Z"],
      ["msg_b", "2026-11-01T10:00:00.000Z"],
    ])
    const first = await gmailEvents(box as never, ACCOUNT, { since: SINCE, limit: 10, scope: { query: "label:work" } }, ctx, NOW)
    expect(ids(first)).toEqual(["msg_a", "msg_b"])
    expect(first.more).toBe(false)
    expect(first.scope).toEqual({ query: "label:work" })
    expect(searches(box)).toEqual([`after:${Math.floor(SINCE / 1000) - 1} label:work ${NOISE_QUERY}`])
    expect(historyCalls(box)).toEqual([])
    expect(resultProblems(first, 10, PAGE_MAX_BYTES)).toEqual([])

    box.add("msg_c", "2026-11-01T11:00:00.000Z")
    const second = await gmailEvents(box as never, ACCOUNT, { cursor: first.cursor, limit: 10, scope: { query: "label:work" } }, ctx, NOW)
    expect(ids(second)).toEqual(["msg_c"])
    expect(second.more).toBe(false)
    expect(historyCalls(box)).toEqual([])
    expect(resultProblems(second, 10, PAGE_MAX_BYTES)).toEqual([])
  })

  it("does not follow history for a composite query that combines in:inbox with another predicate", async () => {
    const box = gmail([["msg_a", AT]])
    const first = await gmailEvents(box as never, ACCOUNT, { since: SINCE, limit: 10, scope: { query: "in:inbox is:unread" } }, ctx, NOW)
    expect(ids(first)).toEqual(["msg_a"])
    expect(historyCalls(box)).toEqual([])
    expect(resultProblems(first, 10, PAGE_MAX_BYTES)).toEqual([])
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

  it("keeps reading the search when it has an arbitrary query", async () => {
    const box = gmail([
      ["msg_a", "2026-11-01T09:00:00.000Z"],
      ["msg_b", "2026-11-01T10:00:00.000Z"],
    ])
    const first = await gmailEvents(box as never, ACCOUNT, { limit: 1, scope: { query: "label:work", order: "newest" } }, ctx, NOW)
    expect(ids(first)).toEqual(["msg_b"])
    expect(first.more).toBe(false)
    expect(searches(box)).toEqual([`label:work ${NOISE_QUERY}`])

    box.add("msg_c", "2026-11-02T11:00:00.000Z")
    const second = await gmailEvents(box as never, ACCOUNT, { cursor: first.cursor, limit: 1, scope: { query: "label:work", order: "newest" } }, ctx, NOW)
    expect(ids(second)).toEqual(["msg_c"])
    expect(historyCalls(box)).toEqual([])
    expect(resultProblems(second, 1, PAGE_MAX_BYTES)).toEqual([])
  })

  it("follows inbox history after an order: newest read with scope.query in:inbox", async () => {
    const AS_OF = new Date(NOW).toISOString()
    const box = gmail([
      ["msg_a", "2026-11-01T09:00:00.000Z"],
      ["msg_b", "2026-11-01T10:00:00.000Z"],
    ])
    const first = await gmailEvents(box as never, ACCOUNT, { limit: 1, scope: { query: "in:inbox", order: "newest" } }, ctx, NOW)
    expect(ids(first)).toEqual(["msg_b"])
    expect(first.more).toBe(false)
    expect(searches(box)).toEqual([`in:inbox ${NOISE_QUERY}`])
    expect(resultProblems(first, 1, PAGE_MAX_BYTES)).toEqual([])

    box.removeLabels("msg_b", ["INBOX"])
    box.add("msg_c", "2026-11-02T11:00:00.000Z")
    const second = await gmailEvents(box as never, ACCOUNT, { cursor: first.cursor, limit: 2, scope: { query: "in:inbox", order: "newest" } }, ctx, NOW)
    expect(ids(second)).toEqual(["msg_c"])
    expect(second.removals).toEqual([{ external_id: "msg_b", at: AS_OF, reason: "withheld" }])
    expect(historyCalls(box).at(-1)?.params?.["labelId"]).toBe("INBOX")
    expect(resultProblems(second, 2, PAGE_MAX_BYTES)).toEqual([])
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

describe("Gmail events history removals, restores and inbox updates", () => {
  const AS_OF = new Date(NOW).toISOString()

  it("emits deleted removals for messagesDeleted on the whole-mailbox feed and requests labelIds on deletions", async () => {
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

    const historyCall = historyCalls(box).at(-1)
    expect(historyCall?.params?.["historyTypes"]).toEqual(["messageAdded", "messageDeleted", "labelAdded", "labelRemoved"])
    expect(historyCall?.params?.["labelId"]).toBeUndefined()
    expect(historyCall?.fields).toContain("messagesDeleted(message(id,labelIds))")

    const third = await gmailEvents(box as never, ACCOUNT, { cursor: second.cursor, limit: 10 }, ctx, NOW)
    expect(ids(third)).toEqual([])
    expect(third.removals).toBeUndefined()
    expect(third.more).toBe(false)
    expect(resultProblems(third, 10, PAGE_MAX_BYTES)).toEqual([])
  })

  it("re-lists archived and inbox-restored messages with updated labels and hash on the whole-mailbox feed without emitting removals", async () => {
    const box = gmail([
      ["msg_a", "2026-11-01T09:00:00.000Z", { labelIds: ["INBOX", "UNREAD"] }],
      ["msg_b", "2026-11-01T10:00:00.000Z", { labelIds: ["INBOX", "UNREAD"] }],
    ])
    const first = await gmailEvents(box as never, ACCOUNT, { since: SINCE, limit: 10 }, ctx, NOW)
    const initialB = first.events.find((event) => event.external_id === "msg_b")!
    expect(initialB.labels).toEqual(["inbox", "unread"])

    // Marking msg_a read or starring it does not remove or re-list it; archiving msg_b re-lists it with updated labels.
    box.removeLabels("msg_a", ["UNREAD"])
    box.addLabels("msg_a", ["STARRED"])
    box.removeLabels("msg_b", ["INBOX"])

    const second = await gmailEvents(box as never, ACCOUNT, { cursor: first.cursor, limit: 10 }, ctx, NOW)
    expect(second.removals).toBeUndefined()
    expect(ids(second)).toEqual(["msg_b"])
    expect(second.events[0]?.labels).toEqual(["unread"])
    expect(second.events[0]?.hash).not.toBe(initialB.hash)
    expect(second.more).toBe(false)
    expect(resultProblems(second, 10, PAGE_MAX_BYTES)).toEqual([])

    // Moving msg_b back into INBOX re-lists it again with the inbox label restored.
    box.addLabels("msg_b", ["INBOX"])
    const third = await gmailEvents(box as never, ACCOUNT, { cursor: second.cursor, limit: 10 }, ctx, NOW)
    expect(third.removals).toBeUndefined()
    expect(ids(third)).toEqual(["msg_b"])
    expect(third.events[0]?.labels).toContain("inbox")
    expect(third.events[0]?.hash).not.toBe(second.events[0]?.hash)
    expect(third.more).toBe(false)
    expect(resultProblems(third, 10, PAGE_MAX_BYTES)).toEqual([])
  })

  it("follows history with labelId INBOX on in:inbox and label:inbox feeds, emitting withheld on archive/trash/spam and deleted on permanent delete", async () => {
    const box = gmail([
      ["msg_keep", "2026-11-01T08:30:00.000Z", { labelIds: ["INBOX", "UNREAD"] }],
      ["msg_archive", "2026-11-01T09:00:00.000Z", { labelIds: ["INBOX", "UNREAD"] }],
      ["msg_trash", "2026-11-01T09:30:00.000Z", { labelIds: ["INBOX"] }],
      ["msg_spam", "2026-11-01T10:00:00.000Z", { labelIds: ["INBOX"] }],
      ["msg_delete", "2026-11-01T10:30:00.000Z", { labelIds: ["INBOX"] }],
    ])
    const first = await gmailEvents(box as never, ACCOUNT, { since: SINCE, limit: 10, scope: { query: "in:inbox" } }, ctx, NOW)
    expect(ids(first)).toEqual(["msg_keep", "msg_archive", "msg_trash", "msg_spam", "msg_delete"])
    expect(searches(box)).toEqual([`after:${Math.floor(SINCE / 1000) - 1} in:inbox ${NOISE_QUERY}`])
    expect(historyCalls(box).at(-1)?.params?.["labelId"]).toBe("INBOX")
    expect(resultProblems(first, 10, PAGE_MAX_BYTES)).toEqual([])

    // Reading msg_keep leaves it in INBOX; the other four leave INBOX through archive, trash, spam and delete.
    box.removeLabels("msg_keep", ["UNREAD"])
    box.removeLabels("msg_archive", ["INBOX", "UNREAD"])
    box.recordHistory({
      labelsAdded: [{ labelIds: ["TRASH"], message: { id: "msg_trash", labelIds: ["TRASH"] } }],
      labelsRemoved: [{ labelIds: ["INBOX"], message: { id: "msg_trash", labelIds: ["TRASH"] } }],
    })
    box.addLabels("msg_spam", ["SPAM"])
    box.deleteMessage("msg_delete")

    const second = await gmailEvents(box as never, ACCOUNT, { cursor: first.cursor, limit: 10, scope: { query: "in:inbox" } }, ctx, NOW)
    expect(ids(second)).toEqual([])
    expect(second.removals).toEqual([
      { external_id: "msg_archive", at: AS_OF, reason: "withheld" },
      { external_id: "msg_trash", at: AS_OF, reason: "withheld" },
      { external_id: "msg_spam", at: AS_OF, reason: "withheld" },
      { external_id: "msg_delete", at: AS_OF, reason: "deleted" },
    ])
    expect(historyCalls(box).at(-1)?.params?.["labelId"]).toBe("INBOX")
    expect(second.more).toBe(false)
    expect(resultProblems(second, 10, PAGE_MAX_BYTES)).toEqual([])

    // Case-insensitive and trimmed label:inbox queries follow history with labelId INBOX too.
    const box2 = gmail([["msg_a", AT, { labelIds: ["INBOX"] }]])
    const l1 = await gmailEvents(box2 as never, ACCOUNT, { since: SINCE, limit: 10, scope: { query: "  LABEL:INBOX  " } }, ctx, NOW)
    box2.removeLabels("msg_a", ["INBOX"])
    const l2 = await gmailEvents(box2 as never, ACCOUNT, { cursor: l1.cursor, limit: 10, scope: { query: "  LABEL:INBOX  " } }, ctx, NOW)
    expect(historyCalls(box2).at(-1)?.params?.["labelId"]).toBe("INBOX")
    expect(l2.removals).toEqual([{ external_id: "msg_a", at: AS_OF, reason: "withheld" }])
    expect(resultProblems(l2, 10, PAGE_MAX_BYTES)).toEqual([])
  })

  it("handles 404 expired history fallback on the in:inbox feed and resumes following inbox history", async () => {
    const box = gmail([
      ["msg_a", "2026-11-01T09:00:00.000Z", { labelIds: ["INBOX"] }],
      ["msg_b", "2026-11-01T10:00:00.000Z", { labelIds: ["INBOX"] }],
    ])
    const first = await gmailEvents(box as never, ACCOUNT, { since: SINCE, limit: 10, scope: { query: "in:inbox" } }, ctx, NOW)
    expect(ids(first)).toEqual(["msg_a", "msg_b"])

    // Archive msg_a, add msg_c, then expire the old history id so Gmail answers 404.
    box.removeLabels("msg_a", ["INBOX"])
    box.add("msg_c", "2026-11-01T11:00:00.000Z", { labelIds: ["INBOX"] })
    box.expireHistory(5000)

    const fallback = await gmailEvents(box as never, ACCOUNT, { cursor: first.cursor, limit: 10, scope: { query: "in:inbox" } }, ctx, NOW)
    expect(fallback.gap).toEqual({ reason: "expired", since: "2026-11-01T10:00:00.000Z" })
    expect(ids(fallback)).toEqual(["msg_b", "msg_c"])
    expect(historyCalls(box).at(-1)?.params?.["labelId"]).toBe("INBOX")
    expect(resultProblems(fallback, 10, PAGE_MAX_BYTES)).toEqual([])

    // After fallback, the fresh cursor resumes incremental history with labelId INBOX.
    box.removeLabels("msg_c", ["INBOX"])
    const next = await gmailEvents(box as never, ACCOUNT, { cursor: fallback.cursor, limit: 10, scope: { query: "in:inbox" } }, ctx, NOW)
    expect(ids(next)).toEqual([])
    expect(next.removals).toEqual([{ external_id: "msg_c", at: AS_OF, reason: "withheld" }])
    expect(next.gap).toBeUndefined()
    expect(resultProblems(next, 10, PAGE_MAX_BYTES)).toEqual([])
  })

  it("emits zero removals for deleted drafts, Promotions, Social and other noise messages", async () => {
    const wholeBox = gmail([["msg_seed", AT]])
    const w1 = await gmailEvents(wholeBox as never, ACCOUNT, { since: SINCE, limit: 10 }, ctx, NOW)

    // Draft revisions deleted as the user saves, deleted Promotions/Social/Spam/Trash, and trashed noise messages.
    wholeBox.put("draft_v1", AT, { labelIds: ["DRAFT"] })
    wholeBox.deleteMessage("draft_v1")
    wholeBox.recordHistory({
      messagesDeleted: [
        { message: { id: "promo_del", labelIds: ["INBOX", "CATEGORY_PROMOTIONS"] } },
        { message: { id: "social_del", labelIds: ["INBOX", "CATEGORY_SOCIAL"] } },
        { message: { id: "spam_del", labelIds: ["SPAM"] } },
        { message: { id: "trash_del", labelIds: ["TRASH"] } },
      ],
      labelsAdded: [
        { labelIds: ["TRASH"], message: { id: "draft_trash", labelIds: ["DRAFT", "TRASH"] } },
        { labelIds: ["TRASH"], message: { id: "promo_trash", labelIds: ["CATEGORY_PROMOTIONS", "TRASH"] } },
        { labelIds: ["SPAM"], message: { id: "social_spam", labelIds: ["CATEGORY_SOCIAL", "SPAM"] } },
        { labelIds: ["TRASH"], message: { id: "spam_to_trash", labelIds: ["TRASH"] } },
      ],
      labelsRemoved: [
        { labelIds: ["SPAM"], message: { id: "spam_to_trash", labelIds: ["TRASH"] } },
        { labelIds: ["INBOX"], message: { id: "promo_archive", labelIds: ["CATEGORY_PROMOTIONS"] } },
        { labelIds: ["INBOX"], message: { id: "social_archive", labelIds: ["CATEGORY_SOCIAL"] } },
      ],
    })

    const w2 = await gmailEvents(wholeBox as never, ACCOUNT, { cursor: w1.cursor, limit: 10 }, ctx, NOW)
    expect(ids(w2)).toEqual([])
    expect(w2.removals).toBeUndefined()
    expect(resultProblems(w2, 10, PAGE_MAX_BYTES)).toEqual([])

    // Same noise events on the in:inbox feed also emit zero removals.
    const inboxBox = gmail([["msg_seed", AT, { labelIds: ["INBOX"] }]])
    const i1 = await gmailEvents(inboxBox as never, ACCOUNT, { since: SINCE, limit: 10, scope: { query: "in:inbox" } }, ctx, NOW)
    inboxBox.recordHistory({
      messagesDeleted: [
        { message: { id: "draft_v1", labelIds: ["INBOX", "DRAFT"] } },
        { message: { id: "promo_del", labelIds: ["INBOX", "CATEGORY_PROMOTIONS"] } },
      ],
      labelsAdded: [
        { labelIds: ["TRASH"], message: { id: "promo_trash", labelIds: ["INBOX", "CATEGORY_PROMOTIONS", "TRASH"] } },
      ],
      labelsRemoved: [
        { labelIds: ["INBOX"], message: { id: "promo_1", labelIds: ["CATEGORY_PROMOTIONS"] } },
        { labelIds: ["INBOX"], message: { id: "social_1", labelIds: ["CATEGORY_SOCIAL"] } },
        { labelIds: ["INBOX"], message: { id: "draft_1", labelIds: ["DRAFT"] } },
        { labelIds: ["INBOX"], message: { id: "promo_trashed", labelIds: ["TRASH", "CATEGORY_PROMOTIONS"] } },
      ],
    })
    const i2 = await gmailEvents(inboxBox as never, ACCOUNT, { cursor: i1.cursor, limit: 10, scope: { query: "in:inbox" } }, ctx, NOW)
    expect(ids(i2)).toEqual([])
    expect(i2.removals).toBeUndefined()
    expect(resultProblems(i2, 10, PAGE_MAX_BYTES)).toEqual([])
  })

  it("emits withheld for TRASH and SPAM, lets messagesDeleted override withheld, and re-lists restored messages", async () => {
    const box = gmail([
      ["msg_trash", "2026-11-01T09:00:00.000Z", { labelIds: ["INBOX"] }],
      ["msg_spam", "2026-11-01T09:30:00.000Z", { labelIds: ["INBOX"] }],
      ["msg_trash_then_delete", "2026-11-01T10:00:00.000Z", { labelIds: ["INBOX"] }],
    ])
    const first = await gmailEvents(box as never, ACCOUNT, { since: SINCE, limit: 10 }, ctx, NOW)

    // Real Gmail trash combines labelsAdded TRASH and labelsRemoved INBOX in one record.
    box.put("msg_trash", "2026-11-01T09:00:00.000Z", { labelIds: ["TRASH"] })
    box.recordHistory({
      labelsAdded: [{ labelIds: ["TRASH"], message: { id: "msg_trash", labelIds: ["TRASH"] } }],
      labelsRemoved: [{ labelIds: ["INBOX"], message: { id: "msg_trash", labelIds: ["TRASH"] } }],
    })
    box.addLabels("msg_spam", ["SPAM"])
    // Trashing then permanently deleting in the same page coalesces to one deleted entry.
    box.addLabels("msg_trash_then_delete", ["TRASH"])
    box.recordHistory({ messagesDeleted: [{ message: { id: "msg_trash_then_delete" } }] })

    const second = await gmailEvents(box as never, ACCOUNT, { cursor: first.cursor, limit: 10 }, ctx, NOW)
    expect(ids(second)).toEqual([])
    expect(second.removals).toEqual([
      { external_id: "msg_trash", at: AS_OF, reason: "withheld" },
      { external_id: "msg_spam", at: AS_OF, reason: "withheld" },
      { external_id: "msg_trash_then_delete", at: AS_OF, reason: "deleted" },
    ])
    expect(second.more).toBe(false)
    expect(resultProblems(second, 10, PAGE_MAX_BYTES)).toEqual([])

    // Restoring msg_trash (removing TRASH) and msg_spam (removing SPAM) re-lists both as events.
    box.removeLabels("msg_trash", ["TRASH"])
    box.removeLabels("msg_spam", ["SPAM"])
    const third = await gmailEvents(box as never, ACCOUNT, { cursor: second.cursor, limit: 10 }, ctx, NOW)
    expect(ids(third)).toEqual(["msg_trash", "msg_spam"])
    expect(third.removals).toBeUndefined()
    expect(resultProblems(third, 10, PAGE_MAX_BYTES)).toEqual([])

    // On in:inbox, restoring from TRASH re-lists only when INBOX is present.
    const inboxBox = gmail([
      ["msg_restore_inbox", "2026-11-01T09:00:00.000Z", { labelIds: ["INBOX"] }],
      ["msg_restore_archive", "2026-11-01T09:30:00.000Z", { labelIds: ["INBOX"] }],
    ])
    const ib1 = await gmailEvents(inboxBox as never, ACCOUNT, { since: SINCE, limit: 10, scope: { query: "in:inbox" } }, ctx, NOW)
    inboxBox.put("msg_restore_inbox", "2026-11-01T09:00:00.000Z", { labelIds: ["TRASH"] })
    inboxBox.put("msg_restore_archive", "2026-11-01T09:30:00.000Z", { labelIds: ["TRASH"] })
    inboxBox.recordHistory({
      labelsRemoved: [
        { labelIds: ["INBOX"], message: { id: "msg_restore_inbox", labelIds: ["TRASH"] } },
        { labelIds: ["INBOX"], message: { id: "msg_restore_archive", labelIds: ["TRASH"] } },
      ],
    })
    const ib2 = await gmailEvents(inboxBox as never, ACCOUNT, { cursor: ib1.cursor, limit: 10, scope: { query: "in:inbox" } }, ctx, NOW)
    expect(ib2.removals).toEqual([
      { external_id: "msg_restore_inbox", at: AS_OF, reason: "withheld" },
      { external_id: "msg_restore_archive", at: AS_OF, reason: "withheld" },
    ])

    inboxBox.put("msg_restore_inbox", "2026-11-01T09:00:00.000Z", { labelIds: ["INBOX"] })
    inboxBox.put("msg_restore_archive", "2026-11-01T09:30:00.000Z", { labelIds: [] })
    inboxBox.recordHistory({
      labelsRemoved: [
        { labelIds: ["TRASH"], message: { id: "msg_restore_inbox", labelIds: ["INBOX"] } },
        { labelIds: ["TRASH"], message: { id: "msg_restore_archive", labelIds: [] } },
      ],
    })
    const ib3 = await gmailEvents(inboxBox as never, ACCOUNT, { cursor: ib2.cursor, limit: 10, scope: { query: "in:inbox" } }, ctx, NOW)
    expect(ids(ib3)).toEqual(["msg_restore_inbox"])
    expect(ib3.removals).toBeUndefined()
    expect(resultProblems(ib3, 10, PAGE_MAX_BYTES)).toEqual([])
  })

  it("delivers other removals when failed[] holds the cursor back and re-delivers them on the retry", async () => {
    const box = gmail([
      ["msg_seed", "2026-11-01T08:00:00.000Z", { labelIds: ["INBOX"] }],
      ["msg_other", "2026-11-01T08:30:00.000Z", { labelIds: ["INBOX"] }],
    ])
    const first = await gmailEvents(box as never, ACCOUNT, { since: SINCE, limit: 10, scope: { query: "in:inbox" } }, ctx, NOW)

    // msg_archived arrives and is archived in the same page (valid tombstone: event + withheld removal).
    box.add("msg_archived", "2026-11-01T09:00:00.000Z", { labelIds: ["INBOX"] })
    box.removeLabels("msg_archived", ["INBOX"])
    // msg_gone arrives and is deleted in the same page (messages.get 404 -> only deleted removal).
    box.add("msg_gone", "2026-11-01T09:30:00.000Z", { labelIds: ["INBOX"] })
    box.deleteMessage("msg_gone")

    const second = await gmailEvents(box as never, ACCOUNT, { cursor: first.cursor, limit: 10, scope: { query: "in:inbox" } }, ctx, NOW)
    expect(ids(second)).toEqual(["msg_archived"])
    expect(second.events[0]?.labels).toEqual([])
    expect(second.removals).toEqual([
      { external_id: "msg_archived", at: AS_OF, reason: "withheld" },
      { external_id: "msg_gone", at: AS_OF, reason: "deleted" },
    ])
    expect(resultProblems(second, 10, PAGE_MAX_BYTES)).toEqual([])

    // msg_retry fails transiently while msg_other is archived on the same page:
    // msg_retry stays out of removals[], msg_other is delivered now, and the held cursor delivers msg_other again next time.
    box.add("msg_retry", "2026-11-01T10:00:00.000Z", { labelIds: ["INBOX"] })
    box.removeLabels("msg_retry", ["INBOX"])
    box.removeLabels("msg_other", ["INBOX"])
    box.failGet("msg_retry", 500)

    const third = await gmailEvents(box as never, ACCOUNT, { cursor: second.cursor, limit: 10, scope: { query: "in:inbox" } }, ctx, NOW)
    expect(third.failed).toEqual([{ external_id: "msg_retry", code: "UNAVAILABLE" }])
    expect(third.removals).toEqual([{ external_id: "msg_other", at: AS_OF, reason: "withheld" }])
    expect(third.cursor).toBe(second.cursor)
    expect(resultProblems(third, 10, PAGE_MAX_BYTES)).toEqual([])

    box.failGet("msg_retry")
    const fourth = await gmailEvents(box as never, ACCOUNT, { cursor: third.cursor, limit: 10, scope: { query: "in:inbox" } }, ctx, NOW)
    expect(ids(fourth)).toEqual(["msg_retry"])
    expect(fourth.failed).toBeUndefined()
    expect(fourth.removals).toEqual([
      { external_id: "msg_retry", at: AS_OF, reason: "withheld" },
      { external_id: "msg_other", at: AS_OF, reason: "withheld" },
    ])
    expect(resultProblems(fourth, 10, PAGE_MAX_BYTES)).toEqual([])

    const fifth = await gmailEvents(box as never, ACCOUNT, { cursor: fourth.cursor, limit: 10, scope: { query: "in:inbox" } }, ctx, NOW)
    expect(ids(fifth)).toEqual([])
    expect(fifth.removals).toBeUndefined()
    expect(resultProblems(fifth, 10, PAGE_MAX_BYTES)).toEqual([])
  })

  it("paginates cleanly across the 500-removal cap and resumes without skipping", async () => {
    const box = gmail([["msg_seed", "2026-11-01T08:00:00.000Z", { labelIds: ["INBOX"] }]])
    const first = await gmailEvents(box as never, ACCOUNT, { since: SINCE, limit: 10, scope: { query: "in:inbox" } }, ctx, NOW)

    const total = MAX_REMOVALS + 5
    box.recordHistory({
      labelsRemoved: Array.from({ length: total }, (_, index) => ({
        labelIds: ["INBOX"],
        message: { id: `msg_r_${index}`, labelIds: [] },
      })),
    })

    const page1 = await gmailEvents(box as never, ACCOUNT, { cursor: first.cursor, limit: 10, scope: { query: "in:inbox" } }, ctx, NOW)
    expect(page1.removals).toHaveLength(MAX_REMOVALS)
    expect(page1.more).toBe(true)
    expect(resultProblems(page1, 10, PAGE_MAX_BYTES)).toEqual([])

    const page2 = await gmailEvents(box as never, ACCOUNT, { cursor: page1.cursor, limit: 10, scope: { query: "in:inbox" } }, ctx, NOW)
    expect(page2.removals).toHaveLength(5)
    expect(page2.more).toBe(false)
    expect(resultProblems(page2, 10, PAGE_MAX_BYTES)).toEqual([])

    const page3 = await gmailEvents(box as never, ACCOUNT, { cursor: page2.cursor, limit: 10, scope: { query: "in:inbox" } }, ctx, NOW)
    expect(page3.removals).toBeUndefined()
    expect(page3.more).toBe(false)
    expect(resultProblems(page3, 10, PAGE_MAX_BYTES)).toEqual([])
  })

  it("resumes mid-record across a limit boundary without dropping or repeating additions or removals", async () => {
    const box = gmail([["msg_seed", "2026-11-01T08:00:00.000Z", { labelIds: ["INBOX"] }]])
    const first = await gmailEvents(box as never, ACCOUNT, { since: SINCE, limit: 10, scope: { query: "in:inbox" } }, ctx, NOW)

    // Combine two additions and an inbox removal inside a single Gmail history record.
    box.put("msg_1", "2026-11-01T09:00:00.000Z", { labelIds: ["INBOX"] })
    box.put("msg_2", "2026-11-01T10:00:00.000Z", { labelIds: ["INBOX"] })
    box.recordHistory({
      messagesAdded: [
        { message: { id: "msg_1", labelIds: ["INBOX"] } },
        { message: { id: "msg_2", labelIds: ["INBOX"] } },
      ],
      labelsRemoved: [{ labelIds: ["INBOX"], message: { id: "msg_seed", labelIds: [] } }],
    })

    const p1 = await gmailEvents(box as never, ACCOUNT, { cursor: first.cursor, limit: 1, scope: { query: "in:inbox" } }, ctx, NOW)
    expect(ids(p1)).toEqual(["msg_1"])
    expect(p1.removals).toBeUndefined()
    expect(p1.more).toBe(true)
    expect(resultProblems(p1, 1, PAGE_MAX_BYTES)).toEqual([])

    const p2 = await gmailEvents(box as never, ACCOUNT, { cursor: p1.cursor, limit: 1, scope: { query: "in:inbox" } }, ctx, NOW)
    expect(ids(p2)).toEqual(["msg_2"])
    expect(p2.removals).toEqual([{ external_id: "msg_seed", at: AS_OF, reason: "withheld" }])
    expect(p2.more).toBe(false)
    expect(resultProblems(p2, 1, PAGE_MAX_BYTES)).toEqual([])

    const p3 = await gmailEvents(box as never, ACCOUNT, { cursor: p2.cursor, limit: 1, scope: { query: "in:inbox" } }, ctx, NOW)
    expect(ids(p3)).toEqual([])
    expect(p3.removals).toBeUndefined()
    expect(p3.more).toBe(false)
    expect(resultProblems(p3, 1, PAGE_MAX_BYTES)).toEqual([])
  })

  it("drops a stale withheld removal when the same message is trashed and restored within one page", async () => {
    const box = gmail([["msg_a", AT, { labelIds: ["INBOX"] }]])
    const first = await gmailEvents(box as never, ACCOUNT, { since: SINCE, limit: 10 }, ctx, NOW)

    box.addLabels("msg_a", ["TRASH"])
    box.removeLabels("msg_a", ["TRASH"])

    const second = await gmailEvents(box as never, ACCOUNT, { cursor: first.cursor, limit: 10 }, ctx, NOW)
    expect(ids(second)).toEqual(["msg_a"])
    expect(second.removals).toBeUndefined()
    expect(resultProblems(second, 10, PAGE_MAX_BYTES)).toEqual([])
  })

  it("delivers without a withheld removal when a message arrives, is trashed and is restored within one window on the whole-mailbox feed", async () => {
    const box = gmail([["msg_seed", AT, { labelIds: ["INBOX"] }]])
    const first = await gmailEvents(box as never, ACCOUNT, { since: SINCE, limit: 10 }, ctx, NOW)

    box.add("msg_undo", "2026-11-01T10:30:00.000Z", { labelIds: ["INBOX"] })
    box.put("msg_undo", "2026-11-01T10:30:00.000Z", { labelIds: ["TRASH"] })
    box.recordHistory({
      labelsAdded: [{ labelIds: ["TRASH"], message: { id: "msg_undo", labelIds: ["TRASH"] } }],
      labelsRemoved: [{ labelIds: ["INBOX"], message: { id: "msg_undo", labelIds: ["TRASH"] } }],
    })
    box.put("msg_undo", "2026-11-01T10:30:00.000Z", { labelIds: ["INBOX"] })
    box.recordHistory({
      labelsRemoved: [{ labelIds: ["TRASH"], message: { id: "msg_undo", labelIds: ["INBOX"] } }],
    })

    const second = await gmailEvents(box as never, ACCOUNT, { cursor: first.cursor, limit: 10 }, ctx, NOW)
    expect(ids(second)).toEqual(["msg_undo"])
    expect(second.events[0]?.labels).toEqual(["inbox"])
    expect(second.removals).toBeUndefined()
    expect(box.calls.filter((call) => call.operation === "gmail.users.messages.get" && call.params?.["id"] === "msg_undo")).toHaveLength(1)
    expect(resultProblems(second, 10, PAGE_MAX_BYTES)).toEqual([])
  })

  it("delivers without a withheld removal when a message arrives, is archived and returns to the inbox within one window on in:inbox", async () => {
    const box = gmail([["msg_seed", AT, { labelIds: ["INBOX"] }]])
    const first = await gmailEvents(box as never, ACCOUNT, { since: SINCE, limit: 10, scope: { query: "in:inbox" } }, ctx, NOW)

    box.add("msg_bounce", "2026-11-01T10:30:00.000Z", { labelIds: ["INBOX"] })
    box.removeLabels("msg_bounce", ["INBOX"])
    box.addLabels("msg_bounce", ["INBOX"])

    const second = await gmailEvents(box as never, ACCOUNT, { cursor: first.cursor, limit: 10, scope: { query: "in:inbox" } }, ctx, NOW)
    expect(ids(second)).toEqual(["msg_bounce"])
    expect(second.events[0]?.labels).toEqual(["inbox"])
    expect(second.removals).toBeUndefined()
    expect(box.calls.filter((call) => call.operation === "gmail.users.messages.get" && call.params?.["id"] === "msg_bounce")).toHaveLength(1)
    expect(resultProblems(second, 10, PAGE_MAX_BYTES)).toEqual([])
  })

  it("keeps a final withheld or deleted removal that follows an earlier same-window restore", async () => {
    const inboxBox = gmail([["msg_seed", AT, { labelIds: ["INBOX"] }]])
    const i1 = await gmailEvents(inboxBox as never, ACCOUNT, { since: SINCE, limit: 10, scope: { query: "in:inbox" } }, ctx, NOW)

    inboxBox.add("msg_rearchived", "2026-11-01T10:30:00.000Z", { labelIds: ["INBOX"] })
    inboxBox.removeLabels("msg_rearchived", ["INBOX"])
    inboxBox.addLabels("msg_rearchived", ["INBOX"])
    inboxBox.removeLabels("msg_rearchived", ["INBOX"])

    const i2 = await gmailEvents(inboxBox as never, ACCOUNT, { cursor: i1.cursor, limit: 10, scope: { query: "in:inbox" } }, ctx, NOW)
    expect(ids(i2)).toEqual(["msg_rearchived"])
    expect(i2.removals).toEqual([{ external_id: "msg_rearchived", at: AS_OF, reason: "withheld" }])
    expect(resultProblems(i2, 10, PAGE_MAX_BYTES)).toEqual([])

    const wholeBox = gmail([["msg_seed", AT, { labelIds: ["INBOX"] }]])
    const w1 = await gmailEvents(wholeBox as never, ACCOUNT, { since: SINCE, limit: 10 }, ctx, NOW)

    wholeBox.add("msg_deleted", "2026-11-01T10:30:00.000Z", { labelIds: ["INBOX"] })
    wholeBox.addLabels("msg_deleted", ["TRASH"])
    wholeBox.removeLabels("msg_deleted", ["TRASH"])
    wholeBox.deleteMessage("msg_deleted")

    const w2 = await gmailEvents(wholeBox as never, ACCOUNT, { cursor: w1.cursor, limit: 10 }, ctx, NOW)
    expect(ids(w2)).toEqual([])
    expect(w2.removals).toEqual([{ external_id: "msg_deleted", at: AS_OF, reason: "deleted" }])
    expect(resultProblems(w2, 10, PAGE_MAX_BYTES)).toEqual([])
  })
})
