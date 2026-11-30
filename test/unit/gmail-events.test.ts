import { describe, expect, it } from "vitest"
import { type EventsListResult, resultProblems } from "@we-the-rebel-alliance/plugin-contract/events"
import { NOISE_QUERY } from "../../src/provider/domain/gmail.js"
import { GMAIL_SOURCE, gmailEvents } from "../../src/provider/sources/gmail-events.js"
import { PAGE_MAX_BYTES } from "../../src/provider/sources/page.js"

/**
 * Gmail's cursor is the provider's history record and, in the search fallback, the last provider id. Two messages can
 * share one `internalDate`; a cursor that resumed after the timestamp alone would skip the second. This walks a page
 * boundary with `limit: 1` and both messages at the same time.
 */
const NOW = Date.parse("2026-11-02T12:00:00.000Z")
const SINCE = Date.parse("2026-11-01T00:00:00Z")
const ACCOUNT = "work"

function message(id: string, at: string) {
  return {
    id,
    threadId: id,
    labelIds: ["INBOX"],
    snippet: `Synthetic ${id}`,
    internalDate: String(Date.parse(at)),
    payload: {
      mimeType: "text/plain",
      headers: [
        { name: "From", value: `Sender <${id}@example.test>` },
        { name: "To", value: "ana@example.test" },
        { name: "Subject", value: `Subject ${id}` },
      ],
      body: { data: "" },
    },
  }
}

/**
 * A Gmail that answers as Google does: `messages.list` newest first and ignoring nothing, `history.list` with what was
 * added since the last call. It records each read's operation and parameters, so a test can check the search it sent.
 */
function gmail(rows: Array<[id: string, at: string]>) {
  const calls: Array<{ operation: string; params?: Record<string, unknown> }> = []
  const messages = new Map(rows.map(([id, at]) => [id, message(id, at)]))
  const added: string[] = []
  let head = 1000
  return {
    calls,
    /** A message that arrives after the first read, and the history record that lists it. */
    add(id: string, at: string) {
      messages.set(id, message(id, at))
      head += 1
      added.push(id)
    },
    read: async (input: { operation: string; params?: Record<string, unknown> }) => {
      calls.push({ operation: input.operation, params: input.params })
      if (input.operation === "gmail.users.getProfile") {
        return { data: { emailAddress: "ana@example.test", historyId: String(head) } }
      }
      if (input.operation === "gmail.users.messages.list") {
        return { data: { messages: [...messages.keys()].reverse().map((id) => ({ id })) } }
      }
      if (input.operation === "gmail.users.messages.get") {
        const id = input.params?.["id"]
        const found = typeof id === "string" ? messages.get(id) : undefined
        if (found === undefined) throw new Error(`no message ${String(id)}`)
        return { data: found }
      }
      if (input.operation === "gmail.users.history.list") {
        const records = added.splice(0, added.length)
        const history = records.length === 0 ? [] : [{ id: String(head), messagesAdded: records.map((id) => ({ message: { id, labelIds: ["INBOX"] } })) }]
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
