import { describe, expect, it } from "vitest"
import { CALENDAR_PROPOSE_TIME, CALENDAR_RSVP, TypedRunner } from "../../src/provider/actions.js"
import { GwsError } from "../../src/provider/errors.js"
import { planReplyMailHandler } from "../../src/handlers/mail.js"
import { replyMail } from "../../src/provider/mail.js"
import { manifest } from "../../src/manifest.js"
import { messageFacts, replyThreadFacts } from "../../src/provider/domain/gmail.js"
import type { CallContext } from "../../src/provider/accounts.js"
import type { Runtime } from "../../src/provider/index.js"

const ctx: CallContext = { sessionId: "s-cards", agentId: "test-agent" }

function makeStubRuntime(opts: {
  readData?: (operation: string, input: Readonly<Record<string, unknown>>) => unknown
  readError?: Error
  planChanges?: readonly string[]
}) {
  const plannedCalls: { operation: string; input: Readonly<Record<string, unknown>> }[] = []
  return {
    plannedCalls,
    runtime: {
      async read(account: string, req: { operation: string; input: Record<string, unknown> }) {
        if (opts.readError) throw opts.readError
        return {
          ok: true as const,
          account,
          operation: req.operation,
          service: req.operation.split(".")[0] ?? "calendar",
          data: opts.readData ? opts.readData(req.operation, req.input) : {},
          trust: "untrusted" as const,
        }
      },
      async plan(_account: string, _category: string, req: { operation: string; input: Record<string, unknown> }) {
        plannedCalls.push(req)
        return {
          changes: [...(opts.planChanges ?? ["Google will run the operation."])],
          reaches: [],
          cost: "free",
          private: { input: req.input },
        } as never
      },
      async commit() {
        return { data: { ok: true } } as never
      },
    },
  }
}

describe("card actions", () => {
  it("exposes responseComment in preview changes/output, resolves organiser email, suppresses redundant unknown line, and validates edge cases", async () => {
    const unknownLine = "Recipients unknown: responding to an event notifies the organiser, whom the input does not name"
    const stub = makeStubRuntime({
      readData: (op) => (op === "calendar.get_event" ? { id: "evt-1", organizer: { email: "organiser@example.test" } } : {}),
      planChanges: [unknownLine],
    })
    const runner = new TypedRunner(stub.runtime)
    const preview = await runner.preview(
      CALENDAR_RSVP,
      "plan_calendar_rsvp",
      { eventId: "evt-1", responseStatus: "accepted", responseComment: "Looking forward to it." },
      "work",
      ctx,
    )
    expect(preview.output["responseComment"]).toBe("Looking forward to it.")
    expect(preview.changes.some((line) => line.includes("Looking forward to it."))).toBe(true)
    expect(preview.changes.some((line) => line.includes("Recipients unknown:"))).toBe(false)
    expect(preview.reaches).toEqual([{ id: "organiser@example.test", label: "organiser" }])

    const selfStub = makeStubRuntime({
      readData: () => ({ id: "evt-self", organizer: { email: "me@example.test", self: true } }),
      planChanges: [unknownLine],
    })
    const selfPreview = await new TypedRunner(selfStub.runtime).preview(
      CALENDAR_RSVP,
      "plan_calendar_rsvp",
      { eventId: "evt-self", responseStatus: "accepted" },
      "work",
      ctx,
    )
    expect(selfPreview.changes.some((line) => line.includes("You are the organiser (me@example.test)."))).toBe(true)
    expect(selfPreview.reaches).toEqual([{ id: "me@example.test", label: "organiser" }])

    const oversizedStub = makeStubRuntime({
      readData: () => ({ id: "evt-big", organizer: { email: `${"a".repeat(320)}@example.test` } }),
      planChanges: [unknownLine],
    })
    const oversizedPreview = await new TypedRunner(oversizedStub.runtime).preview(
      CALENDAR_RSVP,
      "plan_calendar_rsvp",
      { eventId: "evt-big", responseStatus: "declined" },
      "work",
      ctx,
    )
    expect(oversizedPreview.reaches).toEqual([{ id: "the organiser" }])
    expect(oversizedPreview.changes.some((line) => line.includes("Recipients unknown:"))).toBe(true)

    const fallbackStub = makeStubRuntime({ readError: new Error("read failed"), planChanges: [unknownLine] })
    const fallbackPreview = await new TypedRunner(fallbackStub.runtime).preview(
      CALENDAR_RSVP,
      "plan_calendar_rsvp",
      { eventId: "evt-1", responseStatus: "declined" },
      "work",
      ctx,
    )
    expect(fallbackPreview.reaches).toEqual([{ id: "the organiser" }])
    expect(fallbackPreview.changes.some((line) => line.includes("Recipients unknown:"))).toBe(true)

    const mismatchedStub = makeStubRuntime({
      readData: () => ({ id: "evt-other", organizer: { email: "wrong@example.test" } }),
      planChanges: [unknownLine],
    })
    const mismatchedPreview = await new TypedRunner(mismatchedStub.runtime).preview(
      CALENDAR_RSVP,
      "plan_calendar_rsvp",
      { eventId: "evt-1", responseStatus: "declined" },
      "work",
      ctx,
    )
    expect(mismatchedPreview.reaches).toEqual([{ id: "the organiser" }])
    expect(mismatchedPreview.changes.some((line) => line.includes("Recipients unknown:"))).toBe(true)

    const secretOrgStub = makeStubRuntime({
      readData: () => ({ id: "evt-1", organizer: { email: `${["gh", "p"].join("")}_${"A1b2C3d4".repeat(5)}@example.test` } }),
      planChanges: [unknownLine],
    })
    const secretOrgPreview = await new TypedRunner(secretOrgStub.runtime).preview(
      CALENDAR_RSVP,
      "plan_calendar_rsvp",
      { eventId: "evt-1", responseStatus: "declined" },
      "work",
      ctx,
    )
    expect(secretOrgPreview.reaches).toEqual([{ id: "the organiser" }])
    expect(secretOrgPreview.changes.some((line) => line.includes("Recipients unknown:"))).toBe(true)

    const cancelledStub = makeStubRuntime({ readError: new GwsError("CANCELLED", "call cancelled") })
    await expect(
      new TypedRunner(cancelledStub.runtime).preview(
        CALENDAR_RSVP,
        "plan_calendar_rsvp",
        { eventId: "evt-1", responseStatus: "accepted" },
        "work",
        ctx,
      ),
    ).rejects.toThrow("call cancelled")

    const longComment = `Start ${"note ".repeat(140)}End`
    expect(longComment.length).toBeGreaterThan(600)
    const longRsvpPreview = await runner.preview(
      CALENDAR_RSVP,
      "plan_calendar_rsvp",
      { eventId: "evt-1", responseStatus: "accepted", responseComment: longComment },
      "work",
      ctx,
    )
    expect(longRsvpPreview.output["responseComment"]).toBe(longComment)
    expect(longRsvpPreview.changes.some((line) => line.includes("full text in output"))).toBe(true)

    const abortErr = new Error("aborted")
    abortErr.name = "AbortError"
    const abortStub = makeStubRuntime({ readError: abortErr })
    await expect(
      new TypedRunner(abortStub.runtime).preview(
        CALENDAR_RSVP,
        "plan_calendar_rsvp",
        { eventId: "evt-1", responseStatus: "accepted" },
        "work",
        ctx,
      ),
    ).rejects.toThrow("aborted")

    const controller = new AbortController()
    controller.abort()
    const signalStub = makeStubRuntime({ readError: new Error("cancelled by signal") })
    await expect(
      new TypedRunner(signalStub.runtime).preview(
        CALENDAR_RSVP,
        "plan_calendar_rsvp",
        { eventId: "evt-1", responseStatus: "accepted" },
        "work",
        { ...ctx, signal: controller.signal },
      ),
    ).rejects.toThrow("cancelled by signal")
  })

  it("composes proposed-time comments, defaults to tentative, supports declined, validates fields, and refuses >1000 chars", async () => {
    const stub = makeStubRuntime({
      readData: (op) => (op === "calendar.get_event" ? { id: "evt-2", organizer: { email: "lead@example.test" } } : {}),
    })
    const runner = new TypedRunner(stub.runtime)
    const preview = await runner.preview(
      CALENDAR_PROPOSE_TIME,
      "plan_calendar_propose_time",
      {
        eventId: "evt-2",
        startTime: "2026-12-29T10:00:00Z",
        endTime: "2026-12-29T10:30:00Z",
        timeZone: "UTC",
        note: "I have a conflict at 09:00.",
      },
      "work",
      ctx,
    )
    expect(preview.output["responseStatus"]).toBe("tentative")
    expect(preview.output["responseComment"]).toBe(
      "Proposed new time: 2026-12-29T10:00:00Z to 2026-12-29T10:30:00Z (UTC). I have a conflict at 09:00.",
    )
    expect(preview.changes.some((line) => line.includes("does not move the event"))).toBe(true)
    expect(preview.reaches).toEqual([{ id: "lead@example.test", label: "organiser" }])

    const declined = await runner.preview(
      CALENDAR_PROPOSE_TIME,
      "plan_calendar_propose_time",
      {
        eventId: "evt-2",
        startTime: "2026-12-29",
        endTime: "2026-12-30",
        responseStatus: "declined",
      },
      "work",
      ctx,
    )
    expect(declined.output["responseStatus"]).toBe("declined")

    await expect(
      runner.preview(
        CALENDAR_PROPOSE_TIME,
        "plan_calendar_propose_time",
        { eventId: "evt-2", startTime: "   ", endTime: "2026-12-29T10:30:00Z" },
        "work",
        ctx,
      ),
    ).rejects.toThrow("non-empty")

    await expect(
      runner.preview(
        CALENDAR_PROPOSE_TIME,
        "plan_calendar_propose_time",
        { eventId: "evt-2", startTime: "2026-12-29T11:00:00Z", endTime: "2026-12-29T10:30:00Z" },
        "work",
        ctx,
      ),
    ).rejects.toThrow("after startTime")

    await expect(
      runner.preview(
        CALENDAR_PROPOSE_TIME,
        "plan_calendar_propose_time",
        { eventId: "evt-2", startTime: "2026-12-29T10:00:00Z", endTime: "2026-12-29T10:30:00Z", timeZone: "Not/AZone" },
        "work",
        ctx,
      ),
    ).rejects.toThrow("IANA time zone")

    await expect(
      runner.preview(
        CALENDAR_PROPOSE_TIME,
        "plan_calendar_propose_time",
        { eventId: "evt-2", startTime: "2026-12-29T10:00:00Z", endTime: "2026-12-29T10:30:00Z", note: "line1\nline2" },
        "work",
        ctx,
      ),
    ).rejects.toThrow("control characters")

    await expect(
      runner.preview(
        CALENDAR_PROPOSE_TIME,
        "plan_calendar_propose_time",
        { eventId: "evt-2", startTime: "2026-12-29T10:00:00Z", endTime: "2026-12-29T10:30:00Z", note: "trailing\n" },
        "work",
        ctx,
      ),
    ).rejects.toThrow("control characters")

    await expect(
      runner.preview(
        CALENDAR_PROPOSE_TIME,
        "plan_calendar_propose_time",
        { eventId: "evt-2", startTime: "2026-12-29", endTime: "2026-12-29T10:30:00Z" },
        "work",
        ctx,
      ),
    ).rejects.toThrow("same format")

    await expect(
      runner.preview(
        CALENDAR_PROPOSE_TIME,
        "plan_calendar_propose_time",
        { eventId: "evt-2", startTime: "2026-12-29T10:00:00", endTime: "2026-12-29T10:30:00" },
        "work",
        ctx,
      ),
    ).rejects.toThrow("explicit zone")

    await expect(
      runner.preview(
        CALENDAR_PROPOSE_TIME,
        "plan_calendar_propose_time",
        { eventId: "evt-2", startTime: "2026-12-30", endTime: "2026-12-29" },
        "work",
        ctx,
      ),
    ).rejects.toThrow("precede startTime")

    await expect(
      runner.preview(
        CALENDAR_PROPOSE_TIME,
        "plan_calendar_propose_time",
        { eventId: "evt-2", startTime: "2026-12-29T10:00:00Z\n", endTime: "2026-12-29T10:30:00Z" },
        "work",
        ctx,
      ),
    ).rejects.toThrow("control characters")

    await expect(
      runner.preview(
        CALENDAR_PROPOSE_TIME,
        "plan_calendar_propose_time",
        { eventId: "evt-2", startTime: "2026-12-29T10:00:00Z", endTime: "2026-12-29T10:30:00Z", timeZone: "UTC\n" },
        "work",
        ctx,
      ),
    ).rejects.toThrow("control characters")

    await expect(
      runner.preview(
        CALENDAR_PROPOSE_TIME,
        "plan_calendar_propose_time",
        { eventId: "evt-2", startTime: "2026-12-29T10:00:00Z", endTime: "2026-12-29T10:30:00Z", responseStatus: "accepted" },
        "work",
        ctx,
      ),
    ).rejects.toThrow('must be "tentative" or "declined"')

    await expect(
      runner.preview(
        CALENDAR_PROPOSE_TIME,
        "plan_calendar_propose_time",
        {
          eventId: "evt-2",
          startTime: `2026-12-29T10:00:00.000000000+${"00:00"}`,
          endTime: "2026-12-29T10:30:00Z",
          note: "x".repeat(980),
        },
        "work",
        ctx,
      ),
    ).rejects.toThrow("1,000 characters")
  })

  it("declares expected promptField bindings and removes promptField from gws.calendar.event-update", () => {
    const byId = new Map(manifest.actions.map((action) => [action.id, action]))
    expect(byId.get("gws.mail.reply")?.appliesTo?.events?.[0]?.promptField).toBe("body")
    expect(byId.get("gws.calendar.rsvp")?.appliesTo?.events?.[0]?.promptField).toBe("responseComment")
    expect(byId.get("gws.calendar.propose-time")?.appliesTo?.events?.[0]?.promptField).toBe("note")
    expect(byId.get("gws.calendar.event-update")?.appliesTo?.events?.[0]?.promptField).toBeUndefined()
  })

  it("forwards replyAll through plan_reply_mail, uses target for messageId/subject/to, preserves unclipped headers, deduplicates aliases, and screens cc", async () => {
    const screened = messageFacts({
      id: "m-secret",
      internalDate: String(Date.now()),
      subject: "Hi",
      from: "a@example.test",
      to: "b@example.test",
      cc: `Bearer ${["gh", "p"].join("")}_${"A1b2C3d4".repeat(5)}`,
      labels: ["INBOX"],
    })
    expect(screened?.secretKinds?.length).toBeGreaterThan(0)
    expect(screened?.cc).toBeUndefined()

    const screenedReply = replyThreadFacts({
      id: "thr-secret-cc",
      messages: [
        {
          id: "m-secret",
          internalDate: String(Date.now()),
          subject: "Hi",
          from: "a@example.test",
          to: "b@example.test",
          cc: `Bearer ${["gh", "p"].join("")}_${"A1b2C3d4".repeat(5)}`,
          labels: ["INBOX"],
        },
      ],
    })
    expect(screenedReply?.newest.secretKinds?.length).toBeGreaterThan(0)
    expect(screenedReply?.newest.cc).toBeUndefined()

    const now = Date.now()
    const blankCcStub = makeStubRuntime({
      readData: () => ({
        id: "thr-blank",
        messages: [
          {
            id: "m-blank",
            internalDate: String(now),
            subject: "No cc",
            from: "alice@example.test",
            to: "   ",
            cc: "",
            payload: { headers: [{ name: "To", value: "me@example.test" }] },
            labels: ["INBOX"],
          },
        ],
      }),
    })
    const blankReply = await replyMail(blankCcStub.runtime).plan("work", { threadId: "thr-blank", body: "Got it.", replyAll: true }, ctx)
    expect(blankReply.output.to).toEqual(["alice@example.test", "me@example.test"])

    const redactedTargetStub = makeStubRuntime({
      readData: () => ({
        id: "thr-redacted",
        messages: [
          {
            id: "m-redacted",
            internalDate: String(now),
            subject: "With secret",
            from: "alice@example.test",
            to: "me@example.test",
            cc: `Bearer ${["gh", "p"].join("")}_${"A1b2C3d4".repeat(5)}`,
            labels: ["INBOX"],
          },
        ],
      }),
    })
    await expect(
      replyMail(redactedTargetStub.runtime).plan("work", { threadId: "thr-redacted", body: "Reply" }, ctx),
    ).rejects.toThrow("secret screening")

    const redactedSentStub = makeStubRuntime({
      readData: () => ({
        id: "thr-redacted-sent",
        messages: [
          {
            id: "m-in",
            internalDate: String(now - 60_000),
            subject: "Thread",
            from: "alice@example.test",
            to: "me@example.test",
            labels: ["INBOX"],
          },
          {
            id: "m-sent-secret",
            internalDate: String(now),
            subject: `Bearer ${["gh", "p"].join("")}_${"A1b2C3d4".repeat(5)}`,
            from: "me@example.test",
            to: "alice@example.test",
            labels: ["SENT"],
          },
        ],
      }),
    })
    await expect(
      replyMail(redactedSentStub.runtime).plan("work", { threadId: "thr-redacted-sent", body: "Reply all", replyAll: true }, ctx),
    ).rejects.toThrow("sent message was withheld by secret screening")

    const missingSentFromStub = makeStubRuntime({
      readData: () => ({
        id: "thr-missing-sent-from",
        messages: [
          {
            id: "m-in",
            internalDate: String(now - 60_000),
            subject: "Thread",
            from: "alice@example.test",
            to: "me@example.test",
            labels: ["INBOX"],
          },
          {
            id: "m-sent-blank",
            internalDate: String(now),
            subject: "Re: Thread",
            payload: { headers: [{ name: "From", value: "   " }] },
            to: "alice@example.test",
            labels: ["SENT"],
          },
        ],
      }),
    })
    await expect(
      replyMail(missingSentFromStub.runtime).plan("work", { threadId: "thr-missing-sent-from", body: "Reply all", replyAll: true }, ctx),
    ).rejects.toThrow("missing or unreadable From header")

    const whitespaceShadowStub = makeStubRuntime({
      readData: () => ({
        id: "thr-ws-shadow",
        messages: [
          {
            id: "m-ws",
            internalDate: String(now),
            subject: "Shadowed header",
            from: "alice@example.test",
            payload: {
              headers: [
                { name: "To", value: "   " },
                { name: "To", value: "me@example.test" },
              ],
            },
            labels: ["INBOX"],
          },
        ],
      }),
    })
    const wsReply = await replyMail(whitespaceShadowStub.runtime).plan("work", { threadId: "thr-ws-shadow", body: "Got it.", replyAll: true }, ctx)
    expect(wsReply.output.to).toEqual(["alice@example.test", "me@example.test"])
    const stub = makeStubRuntime({
      readData: () => ({
        id: "thr-1",
        messages: [
          {
            id: "m-old-sent",
            internalDate: String(now - 120_000),
            subject: "Budget review",
            from: "alias@example.test",
            to: "alice@example.test",
            labels: ["SENT"],
          },
          {
            id: "m-1",
            internalDate: String(now - 60_000),
            subject: "Budget review",
            from: "alice@example.test",
            to: "me@example.test, alias@example.test, bob@example.test, BOB@example.test",
            cc: "carol@example.test, alice@example.test",
            labels: ["INBOX"],
          },
          {
            id: "m-2",
            internalDate: String(now),
            subject: "Re: Self follow-up",
            from: "me@example.test",
            to: "alice@example.test",
            labels: ["SENT"],
          },
        ],
      }),
    })
    const handler = planReplyMailHandler(stub.runtime as unknown as Runtime)
    const call = { account: "work", sessionID: "s-cards", agent: "test-agent", bus: { emit: async () => undefined } }

    const single = (await handler.run({ threadId: "thr-1", body: "Following up." }, call as never)) as {
      output: { to: string[]; subject: string }
    }
    expect(single.output.to).toEqual(["alice@example.test"])
    expect(single.output.subject).toBe("Re: Budget review")
    expect(stub.plannedCalls[0]?.input["messageId"]).toBe("m-1")

    const all = (await handler.run({ threadId: "thr-1", body: "Looping everyone in.", replyAll: true }, call as never)) as {
      output: { to: string[]; subject: string }
    }
    expect(all.output.to).toEqual(["alice@example.test", "bob@example.test", "carol@example.test"])
    expect(stub.plannedCalls[1]?.input["messageId"]).toBe("m-1")

    const longTo = Array.from({ length: 6 }, (_, i) => `Recipient Number ${i + 1} With Long Display Name Here <user${i + 1}@example.test>`).join(", ")
    const longCc = Array.from({ length: 10 }, (_, i) => `Copied Person ${i + 1} With Very Long Display Name Here <cc${i + 1}@example.test>`).join(", ")
    expect(longTo.length).toBeGreaterThan(320)
    expect(longCc.length).toBeGreaterThan(640)
    const longOkStub = makeStubRuntime({
      readData: () => ({
        id: "thr-long-ok",
        messages: [
          {
            id: "m-long-ok",
            internalDate: String(now),
            subject: "Many recipients",
            from: "sender@example.test",
            to: longTo,
            cc: longCc,
            labels: ["INBOX"],
          },
        ],
      }),
    })
    const longOk = await replyMail(longOkStub.runtime).plan("work", { threadId: "thr-long-ok", body: "Hi all", replyAll: true }, ctx)
    expect(longOk.output.to).toHaveLength(17)

    const tooManyTo = Array.from({ length: 12 }, (_, i) => `user${i + 1}@example.test`).join(", ")
    const tooManyCc = Array.from({ length: 10 }, (_, i) => `cc${i + 1}@example.test`).join(", ")
    const longStub = makeStubRuntime({
      readData: () => ({
        id: "thr-long",
        messages: [
          {
            id: "m-long",
            internalDate: String(now),
            subject: "Too many recipients",
            from: "sender@example.test",
            to: tooManyTo,
            cc: tooManyCc,
            labels: ["INBOX"],
          },
        ],
      }),
    })
    await expect(
      replyMail(longStub.runtime).plan("work", { threadId: "thr-long", body: "Hi all", replyAll: true }, ctx),
    ).rejects.toThrow("more recipients")

    const badHeaderStub = makeStubRuntime({
      readData: () => ({
        id: "thr-bad",
        messages: [
          {
            id: "m-bad",
            internalDate: String(now),
            subject: "Broken header",
            from: "sender@example.test",
            to: "not-an-email…",
            labels: ["INBOX"],
          },
        ],
      }),
    })
    await expect(
      replyMail(badHeaderStub.runtime).plan("work", { threadId: "thr-bad", body: "Hi all", replyAll: true }, ctx),
    ).rejects.toThrow("unreadable To header")

    const allSelfStub = makeStubRuntime({
      readData: () => ({
        id: "thr-self",
        messages: [
          {
            id: "m-self",
            internalDate: String(now),
            subject: "Note to self",
            from: "me@example.test",
            to: "me@example.test",
            labels: ["SENT"],
          },
        ],
      }),
    })
    await expect(
      replyMail(allSelfStub.runtime).plan("work", { threadId: "thr-self", body: "Ping", replyAll: true }, ctx),
    ).rejects.toThrow("no recipient to reply to")

    const allSentStub = makeStubRuntime({
      readData: () => ({
        id: "thr-2",
        messages: [
          {
            id: "m-s",
            internalDate: String(now),
            subject: "Hello",
            from: "me@example.test",
            to: "partner@example.test",
            labels: ["SENT"],
          },
        ],
      }),
    })
    const sentPreview = await replyMail(allSentStub.runtime).plan("work", { threadId: "thr-2", body: "One more note." }, ctx)
    expect(sentPreview.output.to).toEqual(["partner@example.test"])
  })
})
