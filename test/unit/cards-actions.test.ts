import { describe, expect, it } from "vitest"
import { CALENDAR_PROPOSE_TIME, CALENDAR_RSVP, TypedRunner } from "../../src/provider/actions.js"
import { replyMail } from "../../src/provider/mail.js"
import { manifest } from "../../src/manifest.js"
import { messageFacts } from "../../src/provider/domain/gmail.js"
import type { CallContext } from "../../src/provider/accounts.js"

const ctx: CallContext = { sessionId: "s-cards", agentId: "test-agent" }

function makeStubRuntime(opts: {
  readData?: (operation: string, input: Readonly<Record<string, unknown>>) => unknown
  readThrows?: boolean
}) {
  const plannedCalls: { operation: string; input: Readonly<Record<string, unknown>> }[] = []
  return {
    plannedCalls,
    runtime: {
      async read(account: string, req: { operation: string; input: Record<string, unknown> }) {
        if (opts.readThrows) throw new Error("read failed")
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
          changes: ["Google will run the operation."],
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

describe("Order 3 card actions", () => {
  it("exposes responseComment in preview changes/output and resolves organiser email in gws.calendar.rsvp", async () => {
    const stub = makeStubRuntime({
      readData: (op) => (op === "calendar.get_event" ? { id: "evt-1", organizer: { email: "organiser@example.test" } } : {}),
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
    expect(preview.reaches).toEqual([{ id: "organiser@example.test", label: "organiser" }])

    const fallbackStub = makeStubRuntime({ readThrows: true })
    const fallbackRunner = new TypedRunner(fallbackStub.runtime)
    const fallbackPreview = await fallbackRunner.preview(
      CALENDAR_RSVP,
      "plan_calendar_rsvp",
      { eventId: "evt-1", responseStatus: "declined" },
      "work",
      ctx,
    )
    expect(fallbackPreview.reaches).toEqual([{ id: "the organiser" }])
  })

  it("composes proposed-time comments, defaults to tentative, resolves organiser, and refuses >1000 chars", async () => {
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

    await expect(
      runner.preview(
        CALENDAR_PROPOSE_TIME,
        "plan_calendar_propose_time",
        {
          eventId: "evt-2",
          startTime: "2026-12-29T10:00:00Z",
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

  it("avoids replying to self on SENT messages, supports replyAll, and screens cc for secrets", async () => {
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

    const now = Date.now()
    const stub = makeStubRuntime({
      readData: () => ({
        id: "thr-1",
        messages: [
          {
            id: "m-1",
            internalDate: String(now - 60_000),
            subject: "Budget review",
            from: "alice@example.test",
            to: "me@example.test, bob@example.test",
            cc: "carol@example.test",
            labels: ["INBOX"],
          },
          {
            id: "m-2",
            internalDate: String(now),
            subject: "Re: Budget review",
            from: "me@example.test",
            to: "alice@example.test",
            labels: ["SENT"],
          },
        ],
      }),
    })
    const mail = replyMail(stub.runtime)
    const single = await mail.plan("work", { threadId: "thr-1", body: "Following up." }, ctx)
    expect(single.output.to).toEqual(["alice@example.test"])

    const all = await mail.plan("work", { threadId: "thr-1", body: "Looping everyone in.", replyAll: true }, ctx)
    expect(all.output.to).toEqual(["alice@example.test", "bob@example.test", "carol@example.test"])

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
    const sentMail = replyMail(allSentStub.runtime)
    const sentPreview = await sentMail.plan("work", { threadId: "thr-2", body: "One more note." }, ctx)
    expect(sentPreview.output.to).toEqual(["partner@example.test"])
  })
})
