import { createHash } from "node:crypto"
import { decodeBoundCursor, encodeBoundCursor } from "@we-the-rebel-alliance/plugin-contract/cursor"
import { EVENT_LIMITS } from "@we-the-rebel-alliance/plugin-contract/events"
import { describe, expect, it } from "vitest"
import type { CallContext } from "../../src/provider/accounts.js"
import { GwsError } from "../../src/provider/errors.js"
import { gmailEvents } from "../../src/provider/sources/gmail-events.js"
import type { SourceRuntime } from "../../src/provider/sources/read.js"

const NOW = Date.parse("2026-12-28T12:00:00.000Z")
const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR
const ACCOUNT = "work"
const SCOPE = { query: "in:inbox", order: "newest" } as const
const CTX: CallContext = { sessionId: "s-retry", agentId: "a-retry" }

function queryDigest(query: string): string {
  return createHash("sha256").update(query).digest("hex").slice(0, 16)
}

function mailThread(id: string, atMs: number) {
  return {
    id,
    messages: [
      {
        id: `m-${id}`,
        threadId: id,
        internalDate: String(atMs),
        labelIds: ["INBOX"],
        snippet: `Synthetic message ${id}`,
        payload: {
          headers: [
            { name: "Subject", value: `Subject ${id}` },
            { name: "From", value: "sender@example.test" },
            { name: "To", value: "owner@example.test" },
          ],
        },
      },
    ],
  }
}

function freshRuntime(answer: (operation: string, input: Record<string, unknown>) => unknown): {
  runtime: SourceRuntime
  calls: { operation: string; input: Record<string, unknown> }[]
} {
  const calls: { operation: string; input: Record<string, unknown> }[] = []
  const runtime: SourceRuntime = {
    async read(_account, request) {
      calls.push({ operation: request.operation, input: { ...(request.input ?? {}) } })
      return {
        ok: true,
        account: ACCOUNT,
        operation: request.operation,
        service: "gmail",
        data: await answer(request.operation, request.input ?? {}),
        trust: "untrusted",
      }
    },
  }
  return { runtime, calls }
}

function decodeCursor(cursor: string): Record<string, unknown> {
  const decoded = decodeBoundCursor({ plugin: "gws", source: "gmail", account: ACCOUNT, scope: SCOPE }, cursor)
  if (!decoded.ok) throw new Error("expected valid cursor")
  return decoded.state
}

describe("gmail retry queue (r) and kept: true", () => {
  it("delivers 199 readable threads across 4 pages with a fresh runtime per call, advances past 1 unreadable thread, and delivers it later after a advances", async () => {
    const since = NOW - 10 * DAY
    const allIds = Array.from({ length: 200 }, (_, index) => `t-${String(index).padStart(3, "0")}`)
    const badId = "t-017"
    const badDate = NOW - 5 * DAY
    let badAvailable = false

    const makeServer = () =>
      freshRuntime((operation, input) => {
        if (operation === "gmail.search_threads") {
          const query = String(input["query"] ?? "")
          const afterMatch = /after:(\d+)/u.exec(query)
          const afterMs = afterMatch === null ? 0 : Number(afterMatch[1]) * 1000
          if (afterMs > NOW - DAY) {
            // After drain, the search window no longer contains the 5-day-old thread.
            return { threads: [] }
          }
          const pageIndex = input["pageToken"] === undefined ? 0 : Number(String(input["pageToken"]).replace("page-", ""))
          const start = pageIndex * 50
          const slice = allIds.slice(start, start + 50)
          const next = start + 50 < allIds.length ? `page-${pageIndex + 1}` : undefined
          return {
            threads: slice.map((id) => ({ id })),
            ...(next === undefined ? {} : { nextPageToken: next }),
          }
        }
        const id = String(input["threadId"] ?? "")
        if (id === badId && !badAvailable) throw new GwsError("GWS_UNAVAILABLE", "synthetic outage")
        const idx = Number(id.slice(2))
        const at = id === badId ? badDate : NOW - (idx + 1) * 60_000
        return mailThread(id, at)
      })

    const received: string[] = []
    let cursor: string | undefined
    let more = true
    let pages = 0
    while (more) {
      pages += 1
      const { runtime } = makeServer()
      const result = await gmailEvents(
        runtime,
        ACCOUNT,
        { source: "gmail", ...(cursor === undefined ? { since } : { cursor }), limit: 50, scope: SCOPE },
        CTX,
        NOW + pages * 1_000,
      )
      received.push(...result.events.map((event) => event.external_id))
      expect(result.failed).toEqual([{ external_id: badId, code: "UNAVAILABLE", kept: true }])
      cursor = result.cursor
      more = result.more
    }

    expect(pages).toBe(4)
    expect(new Set(received).size).toBe(199)
    expect(received).not.toContain(badId)
    expect(cursor).toBeTypeOf("string")
    const drainedState = decodeCursor(cursor!)
    expect(drainedState["d"]).toBe(true)
    expect(drainedState["r"]).toEqual([[badId, 4, Math.floor((NOW + 4_000) / 1000), Math.floor((NOW + 1_000) / 1000)]])

    // Fresh runtime poll after drain: attempt 5 still retries immediately and succeeds when Gmail recovers.
    badAvailable = true
    const { runtime: retryRuntime, calls: retryCalls } = makeServer()
    const recovered = await gmailEvents(
      retryRuntime,
      ACCOUNT,
      { source: "gmail", cursor, limit: 50, scope: SCOPE },
      CTX,
      NOW + 10 * 60_000,
    )
    expect(recovered.more).toBe(false)
    expect(recovered.failed).toBeUndefined()
    expect(recovered.events.map((event) => event.external_id)).toEqual([badId])
    expect(retryCalls.some((call) => call.operation === "gmail.get_thread" && call.input["threadId"] === badId)).toBe(true)
    expect(decodeCursor(recovered.cursor)["r"]).toBeUndefined()
  })

  it("retries 5 times fast, switches to daily backoff with more: false, and emits refused reason unreadable after 7 days", async () => {
    const startMs = NOW
    const startSec = Math.floor(startMs / 1000)
    const badId = "thread-stuck"
    const runPoll = async (cursor: string | undefined, atMs: number) => {
      const { runtime, calls } = freshRuntime((operation, _input) => {
        if (operation === "gmail.search_threads") {
          return cursor === undefined ? { threads: [{ id: badId }] } : { threads: [] }
        }
        throw new GwsError("RATE_LIMITED", "still failing", { next: "retry later" })
      })
      const result = await gmailEvents(
        runtime,
        ACCOUNT,
        { source: "gmail", ...(cursor === undefined ? { since: startMs - DAY } : { cursor }), limit: 50, scope: SCOPE },
        CTX,
        atMs,
      )
      return { result, getCalls: calls.filter((call) => call.operation === "gmail.get_thread").length }
    }

    // Attempts 1..5 run immediately on consecutive polls.
    let cursor: string | undefined
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const { result, getCalls } = await runPoll(cursor, startMs + (attempt - 1) * 1_000)
      expect(getCalls).toBe(1)
      expect(result.more).toBe(false)
      expect(result.refused).toBeUndefined()
      expect(result.failed).toEqual([{ external_id: badId, code: "RATE_LIMITED", kept: true }])
      const state = decodeCursor(result.cursor)
      expect(state["d"]).toBe(true)
      expect((state["r"] as unknown[][])[0]?.[1]).toBe(attempt)
      cursor = result.cursor
    }

    // Within 24h after attempt 5, the entry awaits daily backoff without fetching or failing.
    const waiting = await runPoll(cursor, startMs + 2 * HOUR)
    expect(waiting.getCalls).toBe(0)
    expect(waiting.result.more).toBe(false)
    expect(waiting.result.failed).toBeUndefined()
    expect(waiting.result.refused).toBeUndefined()
    expect(decodeCursor(waiting.result.cursor)["r"]).toEqual([[badId, 5, Math.floor((startMs + 4_000) / 1000), startSec]])

    // Daily retries on days 1..6 keep retrying with kept: true.
    cursor = waiting.result.cursor
    for (let day = 1; day <= 6; day += 1) {
      const step = await runPoll(cursor, startMs + day * DAY + 10_000)
      expect(step.getCalls).toBe(1)
      expect(step.result.more).toBe(false)
      expect(step.result.refused).toBeUndefined()
      expect(step.result.failed).toEqual([{ external_id: badId, code: "RATE_LIMITED", kept: true }])
      cursor = step.result.cursor
    }

    // On day 7 (>= 7 days since firstAttemptSec and attempts >= 5), give up into refused[] with reason "unreadable".
    const final = await runPoll(cursor, startMs + 7 * DAY + 10_000)
    expect(final.getCalls).toBe(1)
    expect(final.result.more).toBe(false)
    expect(final.result.failed).toBeUndefined()
    expect(final.result.refused).toEqual([
      {
        external_id: badId,
        reason: "unreadable",
        detail: "Gmail could not return this thread after repeated retries over 7 days.",
      },
    ])
    expect(decodeCursor(final.result.cursor)["r"]).toBeUndefined()
  })

  it("treats >10 unreadable threads or encoded cursors over 1,024 chars as an outage without kept: true", async () => {
    const elevenIds = Array.from({ length: 11 }, (_, index) => `bad-${String(index).padStart(2, "0")}`)
    const { runtime: elevenRuntime } = freshRuntime((operation) => {
      if (operation === "gmail.search_threads") return { threads: elevenIds.map((id) => ({ id })) }
      throw new GwsError("GWS_UNAVAILABLE", "outage")
    })
    const elevenResult = await gmailEvents(elevenRuntime, ACCOUNT, { source: "gmail", since: NOW - DAY, limit: 50, scope: SCOPE }, CTX, NOW)
    expect(elevenResult.failed?.length).toBe(11)
    expect(elevenResult.failed?.every((entry) => entry.kept === undefined)).toBe(true)
    const heldState = decodeCursor(elevenResult.cursor)
    expect(heldState["d"]).toBeUndefined()
    expect(heldState["r"]).toBeUndefined()

    // Fewer than 10 entries, but very long thread ids push the encoded cursor over EVENT_LIMITS.cursor (1,024 chars).
    const longIds = Array.from({ length: 3 }, (_, index) => `long-${index}-${"x".repeat(380)}`)
    const incomingCursor = encodeBoundCursor(
      { plugin: "gws", source: "gmail", account: ACCOUNT, scope: SCOPE },
      { q: queryDigest(SCOPE.query), a: NOW - DAY, w: NOW - 1_000 },
    )
    const { runtime: longRuntime } = freshRuntime((operation) => {
      if (operation === "gmail.search_threads") return { threads: longIds.map((id) => ({ id })) }
      throw new GwsError("RATE_LIMITED", "too large")
    })
    const longResult = await gmailEvents(longRuntime, ACCOUNT, { source: "gmail", cursor: incomingCursor, limit: 50, scope: SCOPE }, CTX, NOW)
    expect(longResult.failed?.length).toBe(3)
    expect(longResult.failed?.every((entry) => entry.kept === undefined)).toBe(true)
    expect(longResult.cursor).toBe(incomingCursor)
    expect(longResult.cursor!.length).toBeLessThanOrEqual(EVENT_LIMITS.cursor)
  })

  it("rejects malformed, duplicate, oversized or inconsistent retry queues with CURSOR_INVALID and allows d: true with r", async () => {
    const q = queryDigest(SCOPE.query)
    const nowSec = Math.floor(NOW / 1000)
    const makeCursor = (state: Record<string, unknown>) =>
      encodeBoundCursor({ plugin: "gws", source: "gmail", account: ACCOUNT, scope: SCOPE }, state)
    const { runtime } = freshRuntime(() => ({ threads: [] }))

    const badQueues: unknown[] = [
      "not-an-array",
      [{ id: "t1" }],
      [["t1", 1, nowSec]],
      [["t1", 1, nowSec, nowSec, "extra"]],
      [["", 1, nowSec, nowSec]],
      [["   ", 1, nowSec, nowSec]],
      [["t1", 0, nowSec, nowSec]],
      [["t1", 1.5, nowSec, nowSec]],
      [["t1", 1, -1, 0]],
      [["t1", 1, nowSec, -1]],
      [["t1", 1, nowSec - 10, nowSec]],
      [["dup", 1, nowSec, nowSec], ["dup", 2, nowSec, nowSec]],
      Array.from({ length: 11 }, (_, idx) => [`t-${idx}`, 1, nowSec, nowSec]),
    ]

    for (const r of badQueues) {
      const badCursor = makeCursor({ q, a: NOW - DAY, d: true, r })
      await expect(gmailEvents(runtime, ACCOUNT, { source: "gmail", cursor: badCursor, limit: 10, scope: SCOPE }, CTX, NOW)).rejects.toMatchObject({
        code: "CURSOR_INVALID",
      })
    }

    // d: true with t/o/w is still invalid even when r is valid.
    for (const forbidden of [{ t: "tok" }, { o: 1 }, { w: NOW }]) {
      const badDrained = makeCursor({ q, a: NOW - DAY, d: true, r: [["t1", 1, nowSec, nowSec]], ...forbidden })
      await expect(gmailEvents(runtime, ACCOUNT, { source: "gmail", cursor: badDrained, limit: 10, scope: SCOPE }, CTX, NOW)).rejects.toMatchObject({
        code: "CURSOR_INVALID",
      })
    }

    // Valid d: true carrying non-due r stays accepted and preserves r without failing.
    const validCursor = makeCursor({ q, a: NOW - DAY, d: true, r: [["t-wait", 5, nowSec, nowSec]] })
    const res = await gmailEvents(runtime, ACCOUNT, { source: "gmail", cursor: validCursor, limit: 10, scope: SCOPE }, CTX, NOW + 60_000)
    expect(res.more).toBe(false)
    expect(res.failed).toBeUndefined()
    expect(decodeCursor(res.cursor)["r"]).toEqual([["t-wait", 5, nowSec, nowSec]])
  })

  it("preserves pending r entries across a pastWindow stop and drain", async () => {
    const nowSec = Math.floor(NOW / 1000)
    const since = NOW - DAY
    const incomingCursor = encodeBoundCursor(
      { plugin: "gws", source: "gmail", account: ACCOUNT, scope: SCOPE },
      { q: queryDigest(SCOPE.query), a: since, w: NOW - 5_000, r: [["pending-backoff", 5, nowSec, nowSec]] },
    )
    const strictlyOld = mailThread("old-thread", since - 10_000)
    const { runtime } = freshRuntime((operation) => {
      if (operation === "gmail.search_threads") return { threads: [strictlyOld], nextPageToken: "p2" }
      throw new Error("should not hydrate old or non-due thread")
    })
    const result = await gmailEvents(runtime, ACCOUNT, { source: "gmail", cursor: incomingCursor, limit: 50, scope: SCOPE }, CTX, NOW + 60_000)
    expect(result.events).toEqual([])
    expect(result.more).toBe(false)
    expect(result.failed).toBeUndefined()
    const state = decodeCursor(result.cursor)
    expect(state["d"]).toBe(true)
    expect(state["r"]).toEqual([["pending-backoff", 5, nowSec, nowSec]])
  })

  it("keeps search page offsets aligned when a direct retry succeeds on a trimmed page", async () => {
    const nowSec = Math.floor(NOW / 1000)
    const since = NOW - 2 * DAY
    const incomingCursor = encodeBoundCursor(
      { plugin: "gws", source: "gmail", account: ACCOUNT, scope: SCOPE },
      { q: queryDigest(SCOPE.query), a: since, w: NOW - 1_000, r: [["retried-old", 1, nowSec - 10, nowSec - 10]] },
    )
    const pageThreads = [mailThread("g-new", NOW - 1_000), mailThread("g-mid", NOW - 2_000)]
    const { runtime } = freshRuntime((operation, input) => {
      if (operation === "gmail.search_threads") return { threads: pageThreads }
      if (input["threadId"] === "retried-old") return mailThread("retried-old", NOW - 5 * DAY)
      throw new Error(`unexpected read ${String(input["threadId"])}`)
    })

    const first = await gmailEvents(runtime, ACCOUNT, { source: "gmail", cursor: incomingCursor, limit: 1, scope: SCOPE }, CTX, NOW)
    expect(first.events.map((event) => event.external_id)).toEqual(["retried-old"])
    expect(first.more).toBe(true)
    expect(decodeCursor(first.cursor)["r"]).toBeUndefined()

    const second = await gmailEvents(runtime, ACCOUNT, { source: "gmail", cursor: first.cursor, limit: 10, scope: SCOPE }, CTX, NOW + 1_000)
    expect(second.events.map((event) => event.external_id)).toEqual(["g-mid", "g-new"])
    expect(second.more).toBe(false)
  })

  it("throws GWS_UNAVAILABLE when overflow occurs with zero failures, and forces more: false when failures overflow", async () => {
    const nowSec = Math.floor(NOW / 1000)
    // 10 entries in daily backoff whose encoded d:true cursor sits just under 1,024 characters; adding w/t/o overflows.
    const filler = Array.from({ length: 10 }, (_, idx) => [`id-${String(idx).padStart(2, "0")}-${"a".repeat(30)}`, 5, nowSec, nowSec] as const)
    const tightDrainedCursor = encodeBoundCursor(
      { plugin: "gws", source: "gmail", account: ACCOUNT, scope: SCOPE },
      { q: queryDigest(SCOPE.query), a: NOW - DAY, d: true, r: filler },
    )
    expect(tightDrainedCursor.length).toBeLessThanOrEqual(EVENT_LIMITS.cursor)
    expect(tightDrainedCursor.length).toBeGreaterThan(850)

    const { runtime: zeroFailRuntime } = freshRuntime((operation) => {
      if (operation === "gmail.search_threads") {
        return { threads: [mailThread("one", NOW - 1_000)], nextPageToken: "p".repeat(120) }
      }
      throw new Error("should not hydrate non-due entries")
    })
    await expect(
      gmailEvents(zeroFailRuntime, ACCOUNT, { source: "gmail", cursor: tightDrainedCursor, limit: 10, scope: SCOPE }, CTX, NOW + 60_000),
    ).rejects.toMatchObject({ code: "GWS_UNAVAILABLE" })

    // Overflow with failures AND step.more === true must return more: false, held-back cursor, and no kept flag.
    const incomingCursor = encodeBoundCursor(
      { plugin: "gws", source: "gmail", account: ACCOUNT, scope: SCOPE },
      { q: queryDigest(SCOPE.query), a: NOW - DAY, w: NOW - 1_000 },
    )
    const elevenIds = Array.from({ length: 11 }, (_, idx) => `ov-${String(idx).padStart(2, "0")}`)
    const { runtime: failMoreRuntime } = freshRuntime((operation) => {
      if (operation === "gmail.search_threads") {
        return { threads: elevenIds.map((id) => ({ id })), nextPageToken: "p2" }
      }
      throw new GwsError("RATE_LIMITED", "overflow")
    })
    const overflowResult = await gmailEvents(failMoreRuntime, ACCOUNT, { source: "gmail", cursor: incomingCursor, limit: 50, scope: SCOPE }, CTX, NOW)
    expect(overflowResult.more).toBe(false)
    expect(overflowResult.cursor).toBe(incomingCursor)
    expect(overflowResult.failed?.length).toBe(11)
    expect(overflowResult.failed?.every((entry) => entry.kept === undefined)).toBe(true)
  })

  it("rejects padded, control-character and oversized thread ids in r", async () => {
    const q = queryDigest(SCOPE.query)
    const nowSec = Math.floor(NOW / 1000)
    const { runtime } = freshRuntime(() => ({ threads: [] }))
    const makeCursor = (r: unknown) =>
      encodeBoundCursor({ plugin: "gws", source: "gmail", account: ACCOUNT, scope: SCOPE }, { q, a: NOW - DAY, d: true, r })

    for (const badId of [" t1 ", "t1 ", " t1", "t\n1", "t\x001", "t\x7f1", "x".repeat(EVENT_LIMITS.externalId + 1)]) {
      const badCursor = makeCursor([[badId, 1, nowSec, nowSec]])
      await expect(gmailEvents(runtime, ACCOUNT, { source: "gmail", cursor: badCursor, limit: 10, scope: SCOPE }, CTX, NOW)).rejects.toMatchObject({
        code: "CURSOR_INVALID",
      })
    }
  })

  it("drops deleted threads (NOT_FOUND and classifyFailure 404) on direct retry while rethrowing non-404 validation and auth errors", async () => {
    const nowSec = Math.floor(NOW / 1000)
    const incomingCursor = encodeBoundCursor(
      { plugin: "gws", source: "gmail", account: ACCOUNT, scope: SCOPE },
      { q: queryDigest(SCOPE.query), a: NOW - DAY, d: true, r: [["deleted-thread", 1, nowSec - 10, nowSec - 10]] },
    )
    for (const notFoundError of [
      new GwsError("NOT_FOUND", "deleted"),
      new GwsError("GWS_VALIDATION_ERROR", "the requested resource was not found (HTTP 404)"),
    ]) {
      const { runtime: deletedRuntime } = freshRuntime((operation) => {
        if (operation === "gmail.search_threads") return { threads: [] }
        throw notFoundError
      })
      const deletedResult = await gmailEvents(deletedRuntime, ACCOUNT, { source: "gmail", cursor: incomingCursor, limit: 10, scope: SCOPE }, CTX, NOW)
      expect(deletedResult.events).toEqual([])
      expect(deletedResult.failed).toBeUndefined()
      expect(deletedResult.refused).toBeUndefined()
      expect(decodeCursor(deletedResult.cursor)["r"]).toBeUndefined()
    }

    const { runtime: badArgRuntime } = freshRuntime((operation) => {
      if (operation === "gmail.search_threads") return { threads: [] }
      throw new GwsError("GWS_VALIDATION_ERROR", "gwscli rejected the arguments (HTTP 400)")
    })
    await expect(gmailEvents(badArgRuntime, ACCOUNT, { source: "gmail", cursor: incomingCursor, limit: 10, scope: SCOPE }, CTX, NOW)).rejects.toMatchObject({
      code: "GWS_VALIDATION_ERROR",
    })

    for (const authCode of ["AUTH_REQUIRED", "AUTH_SCOPE_MISSING"] as const) {
      const { runtime: authRuntime } = freshRuntime((operation) => {
        if (operation === "gmail.search_threads") return { threads: [] }
        throw new GwsError(authCode, "auth problem")
      })
      await expect(gmailEvents(authRuntime, ACCOUNT, { source: "gmail", cursor: incomingCursor, limit: 10, scope: SCOPE }, CTX, NOW)).rejects.toMatchObject({
        code: authCode,
      })
    }
  })

  it("removes noise and secret refusals from r on direct retry, preserves prior entry when trimmed, deduplicates search ids, handles backward clock skew and propagates search 500", async () => {
    const nowSec = Math.floor(NOW / 1000)
    const secret = ["ghp", "123456789012345678901234567890123456"].join("_")
    const makeIncoming = (r: unknown[]) =>
      encodeBoundCursor(
        { plugin: "gws", source: "gmail", account: ACCOUNT, scope: SCOPE },
        { q: queryDigest(SCOPE.query), a: NOW - DAY, d: true, r },
      )

    // Noise and secret refusal drop from r.
    const { runtime: cleanRuntime } = freshRuntime((operation, input) => {
      if (operation === "gmail.search_threads") return { threads: [] }
      if (input["threadId"] === "noise-t") {
        const t = mailThread("noise-t", NOW - 2 * DAY)
        t.messages[0]!.labelIds = ["CATEGORY_PROMOTIONS"]
        return t
      }
      const s = mailThread("secret-t", NOW - 2 * DAY)
      s.messages[0]!.snippet = `key=${secret}`
      return s
    })
    const clean = await gmailEvents(
      cleanRuntime,
      ACCOUNT,
      {
        source: "gmail",
        cursor: makeIncoming([
          ["noise-t", 2, nowSec - 10, nowSec - 20],
          ["secret-t", 2, nowSec - 10, nowSec - 20],
        ]),
        limit: 10,
        scope: SCOPE,
      },
      CTX,
      NOW,
    )
    expect(clean.events).toEqual([])
    expect(clean.refused?.map((entry) => [entry.external_id, entry.reason])).toEqual([["secret-t", "secret"]])
    expect(decodeCursor(clean.cursor)["r"]).toBeUndefined()

    // Two succeeding direct retries trimmed to limit: 1 restore the undelivered prior entry without bumping attempts.
    const { runtime: trimRuntime } = freshRuntime((operation, input) => {
      if (operation === "gmail.search_threads") return { threads: [] }
      if (input["threadId"] === "r-older") return mailThread("r-older", NOW - 5 * DAY)
      return mailThread("r-newer", NOW - 4 * DAY)
    })
    const trimmed = await gmailEvents(
      trimRuntime,
      ACCOUNT,
      {
        source: "gmail",
        cursor: makeIncoming([
          ["r-older", 2, nowSec - 10, nowSec - 20],
          ["r-newer", 3, nowSec - 15, nowSec - 30],
        ]),
        limit: 1,
        scope: SCOPE,
      },
      CTX,
      NOW,
    )
    expect(trimmed.events.map((event) => event.external_id)).toEqual(["r-older"])
    expect(trimmed.more).toBe(true)
    expect(decodeCursor(trimmed.cursor)["r"]).toEqual([["r-newer", 3, nowSec - 15, nowSec - 30]])

    // Duplicate thread ids in gmail.search_threads increment attempts only once.
    const { runtime: dupRuntime } = freshRuntime((operation) => {
      if (operation === "gmail.search_threads") return { threads: [{ id: "dup-t" }, { id: "dup-t" }] }
      throw new GwsError("RATE_LIMITED", "once")
    })
    const dupResult = await gmailEvents(dupRuntime, ACCOUNT, { source: "gmail", since: NOW - DAY, limit: 10, scope: SCOPE }, CTX, NOW)
    expect(dupResult.failed).toEqual([{ external_id: "dup-t", code: "RATE_LIMITED", kept: true }])
    expect(decodeCursor(dupResult.cursor)["r"]).toEqual([["dup-t", 1, nowSec, nowSec]])

    // Backward clock skew (now < lastAttemptSec * 1000) keeps firstAttemptSec <= lastAttemptSec.
    const futureSec = nowSec + 300
    const { runtime: skewRuntime } = freshRuntime((operation) => {
      if (operation === "gmail.search_threads") return { threads: [] }
      throw new GwsError("GWS_UNAVAILABLE", "skew")
    })
    const skewResult = await gmailEvents(
      skewRuntime,
      ACCOUNT,
      { source: "gmail", cursor: makeIncoming([["skew-t", 1, futureSec, nowSec]]), limit: 10, scope: SCOPE },
      CTX,
      NOW,
    )
    const skewEntry = (decodeCursor(skewResult.cursor)["r"] as [string, number, number, number][])[0]!
    expect(skewEntry[1]).toBe(2)
    expect(skewEntry[2]).toBe(futureSec)
    expect(skewEntry[3]).toBe(nowSec)
    expect(skewEntry[3]).toBeLessThanOrEqual(skewEntry[2])

    // gmail.search_threads throwing GWS_UNAVAILABLE while r is non-empty propagates the error cleanly.
    const { runtime: outageRuntime } = freshRuntime(() => {
      throw new GwsError("GWS_UNAVAILABLE", "HTTP 500")
    })
    await expect(
      gmailEvents(outageRuntime, ACCOUNT, { source: "gmail", cursor: makeIncoming([["keep-t", 1, nowSec - 10, nowSec - 10]]), limit: 10, scope: SCOPE }, CTX, NOW),
    ).rejects.toMatchObject({ code: "GWS_UNAVAILABLE" })
  })

  it("holds back a resumed trimmed page when an earlier search thread fails transiently so no unread thread is skipped", async () => {
    const since = NOW - 2 * DAY
    let failT0 = false
    const makeServer = () =>
      freshRuntime((operation, input) => {
        if (operation === "gmail.search_threads") {
          return { threads: [{ id: "t2" }, { id: "t1" }, { id: "t0" }] }
        }
        const id = String(input["threadId"] ?? "")
        if (id === "t0" && failT0) throw new GwsError("RATE_LIMITED", "transient")
        const offset = id === "t0" ? 3_000 : id === "t1" ? 2_000 : 1_000
        return mailThread(id, NOW - offset)
      })

    const call0 = await gmailEvents(makeServer().runtime, ACCOUNT, { source: "gmail", since, limit: 1, scope: SCOPE }, CTX, NOW)
    expect(call0.events.map((event) => event.external_id)).toEqual(["t0"])
    expect(call0.more).toBe(true)
    expect(decodeCursor(call0.cursor)["o"]).toBe(1)

    failT0 = true
    const call1 = await gmailEvents(makeServer().runtime, ACCOUNT, { source: "gmail", cursor: call0.cursor, limit: 10, scope: SCOPE }, CTX, NOW + 1_000)
    expect(call1.events).toEqual([])
    expect(call1.more).toBe(false)
    expect(call1.cursor).toBe(call0.cursor)
    expect(call1.failed).toEqual([{ external_id: "t0", code: "RATE_LIMITED" }])
    expect(decodeCursor(call1.cursor)["d"]).toBeUndefined()

    failT0 = false
    const call2 = await gmailEvents(makeServer().runtime, ACCOUNT, { source: "gmail", cursor: call1.cursor, limit: 10, scope: SCOPE }, CTX, NOW + 2_000)
    expect(call2.events.map((event) => event.external_id)).toEqual(["t1", "t2"])
    expect(call2.more).toBe(false)
    expect(call2.failed).toBeUndefined()
  })

  it("does not stall a resumed trimmed page when a thread already in r fails again or gives up after 7 days", async () => {
    const nowSec = Math.floor(NOW / 1000)
    const since = NOW - 2 * DAY
    const makeCursor = (r: unknown[]) =>
      encodeBoundCursor(
        { plugin: "gws", source: "gmail", account: ACCOUNT, scope: SCOPE },
        { q: queryDigest(SCOPE.query), a: since, w: NOW - 1_000, o: 1, r },
      )
    const { runtime } = freshRuntime((operation, input) => {
      if (operation === "gmail.search_threads") {
        return { threads: [{ id: "t2" }, { id: "t1" }, { id: "tracked" }] }
      }
      const id = String(input["threadId"] ?? "")
      if (id === "tracked") throw new GwsError("RATE_LIMITED", "still failing")
      return mailThread(id, NOW - (id === "t1" ? 2_000 : 1_000))
    })

    // Already in `r` with attempts=1: keeps retrying with kept: true and delivers remaining page cleanly.
    const stillRetrying = await gmailEvents(
      runtime,
      ACCOUNT,
      { source: "gmail", cursor: makeCursor([["tracked", 1, nowSec - 10, nowSec - 10]]), limit: 10, scope: SCOPE },
      CTX,
      NOW,
    )
    expect(stillRetrying.events.map((event) => event.external_id)).toEqual(["t2"])
    expect(stillRetrying.failed).toEqual([{ external_id: "tracked", code: "RATE_LIMITED", kept: true }])
    expect(stillRetrying.more).toBe(false)
    expect(decodeCursor(stillRetrying.cursor)["r"]).toEqual([["tracked", 2, nowSec, nowSec - 10]])

    // Crossing the 7-day threshold on a resumed page gives up into refused[] without throwing GWS_UNAVAILABLE.
    const eightDaysAgoSec = nowSec - 8 * 24 * 60 * 60
    const givenUp = await gmailEvents(
      runtime,
      ACCOUNT,
      { source: "gmail", cursor: makeCursor([["tracked", 5, eightDaysAgoSec, eightDaysAgoSec]]), limit: 10, scope: SCOPE },
      CTX,
      NOW,
    )
    expect(givenUp.events.map((event) => event.external_id)).toEqual(["t2"])
    expect(givenUp.failed).toBeUndefined()
    expect(givenUp.refused).toEqual([
      {
        external_id: "tracked",
        reason: "unreadable",
        detail: "Gmail could not return this thread after repeated retries over 7 days.",
      },
    ])
    expect(decodeCursor(givenUp.cursor)["r"]).toBeUndefined()
  })

  it("honours 24h daily backoff when a non-due queued thread reappears on a search page", async () => {
    const nowSec = Math.floor(NOW / 1000)
    const since = NOW - 2 * DAY
    const incomingCursor = encodeBoundCursor(
      { plugin: "gws", source: "gmail", account: ACCOUNT, scope: SCOPE },
      { q: queryDigest(SCOPE.query), a: since, d: true, r: [["backing-off", 5, nowSec - 60, nowSec - 3_600]] },
    )
    const { runtime, calls } = freshRuntime((operation, input) => {
      if (operation === "gmail.search_threads") {
        return { threads: [{ id: "backing-off" }, { id: "fresh" }] }
      }
      if (input["threadId"] === "backing-off") throw new Error("should not hydrate non-due thread")
      return mailThread("fresh", NOW - 1_000)
    })

    const result = await gmailEvents(runtime, ACCOUNT, { source: "gmail", cursor: incomingCursor, limit: 10, scope: SCOPE }, CTX, NOW)
    expect(result.events.map((event) => event.external_id)).toEqual(["fresh"])
    expect(result.failed).toBeUndefined()
    expect(calls.some((call) => call.operation === "gmail.get_thread" && call.input["threadId"] === "backing-off")).toBe(false)
    expect(decodeCursor(result.cursor)["r"]).toEqual([["backing-off", 5, nowSec - 60, nowSec - 3_600]])
  })

  it("holds back without kept: true when a live search-page failure carries an invalid retry id", async () => {
    const incomingCursor = encodeBoundCursor(
      { plugin: "gws", source: "gmail", account: ACCOUNT, scope: SCOPE },
      { q: queryDigest(SCOPE.query), a: NOW - DAY, w: NOW - 1_000 },
    )
    for (const badId of ["bad\nid", "x".repeat(EVENT_LIMITS.externalId + 1)]) {
      const { runtime } = freshRuntime((operation) => {
        if (operation === "gmail.search_threads") return { threads: [{ id: badId }] }
        throw new GwsError("RATE_LIMITED", "bad id failed")
      })
      const result = await gmailEvents(runtime, ACCOUNT, { source: "gmail", cursor: incomingCursor, limit: 10, scope: SCOPE }, CTX, NOW)
      expect(result.more).toBe(false)
      expect(result.cursor).toBe(incomingCursor)
      expect(result.failed).toEqual([{ external_id: badId, code: "RATE_LIMITED" }])
      expect(decodeCursor(result.cursor)["r"]).toBeUndefined()
    }
  })
})
