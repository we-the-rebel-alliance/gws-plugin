import { afterEach, describe, expect, it, vi } from "vitest"
import type { MethodCall } from "@we-the-rebel-alliance/plugin-contract/register"
import { archiveMailHandler, planArchiveMailHandler, planReplyMailHandler, replyMailHandler } from "../../src/handlers/mail.js"
import type { Runtime } from "../../src/provider/index.js"
import { account, testRuntime } from "../support/config.js"

/**
 * The two mail actions behind metal's action route: `mail.reply` and `mail.archive` each preview through one method
 * and commit through another, and the commit spends the plan its preview stored. Every Google answer and every commit
 * here is fake; the test proves the pair, the answer the person confirms, and the sources a commit nudges.
 */

const PREVIEW_SESSION = "preview-session"
const COMMIT_SESSION = "commit-session"

const thread = (messages: Array<{ id: string; internalDate: string; replyTo?: string; from?: string; to?: string; subject?: string }>) => ({
  id: "t1",
  messages: messages.map((message) => ({
    id: message.id,
    threadId: "t1",
    internalDate: String(Date.parse(message.internalDate)),
    payload: {
      headers: [
        ...(message.replyTo === undefined ? [] : [{ name: "Reply-To", value: message.replyTo }]),
        ...(message.from === undefined ? [] : [{ name: "From", value: message.from }]),
        ...(message.to === undefined ? [] : [{ name: "To", value: message.to }]),
        ...(message.subject === undefined ? [] : [{ name: "Subject", value: message.subject }]),
      ],
    },
  })),
})

function runtime(input: {
  threads?: Record<string, unknown>
  recipients?: string[]
  commit?: (category: string, request: { planId: string }, ctx: Record<string, unknown>) => Promise<Record<string, unknown>>
}) {
  const reads: Array<{ operation: string; params?: Record<string, unknown>; fields?: string }> = []
  const plans: Array<Record<string, unknown>> = []
  const commits: Array<{ category: string; planId: string; ctx: Record<string, unknown> }> = []
  return {
    reads,
    plans,
    commits,
    read: async (request: { operation: string; params?: Record<string, unknown>; fields?: string }) => {
      reads.push(request)
      if (request.operation === "gmail.users.threads.get") {
        const found = input.threads?.[String(request.params?.["id"])]
        if (found === undefined) throw new Error(`no thread ${String(request.params?.["id"])}`)
        return { data: found }
      }
      throw new Error(`unexpected read ${request.operation}`)
    },
    plan: async (request: Record<string, unknown>) => {
      plans.push(request)
      return {
        planId: "gws-plan-1",
        expiresAt: "2026-11-20T09:15:00.000Z",
        category: request["operation"] === "gmail.reply" ? "send" : "write",
        preview: request["operation"] === "gmail.reply" ? { recipients: input.recipients ?? ["sam@example.test"] } : {},
        dryRun: {},
      }
    },
    commit: async (category: string, request: { planId: string }, ctx: Record<string, unknown>) => {
      commits.push({ category, planId: request.planId, ctx })
      return (
        input.commit?.(category, request, ctx) ?? {
          ok: true,
          planId: request.planId,
          category,
          operation: category === "send" ? "gmail.reply" : "gmail.users.threads.modify",
          result: {},
          trust: "untrusted",
        }
      )
    },
  }
}

const call = (overrides: Partial<MethodCall> = {}): MethodCall =>
  ({
    sessionID: PREVIEW_SESSION,
    agent: "build",
    messageID: "message",
    id: "call",
    signal: new AbortController().signal,
    progress: async () => undefined,
    account: "work",
    door: "tool",
    traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
    bus: { name: "gws", emit: async () => ({ ok: true }) as const },
    unguardedAgents: async () => ({ ok: true, agents: [] }) as const,
    ...overrides,
  }) as MethodCall

describe("mail.reply", () => {
  const box = () =>
    runtime({
      threads: {
        t1: thread([
          { id: "m1", internalDate: "2026-11-20T08:00:00.000Z", from: "Ana <ana@example.test>", subject: "Old" },
          { id: "m2", internalDate: "2026-11-20T08:42:00.000Z", replyTo: "Sam Reed <sam@example.test>", from: "sam@example.test", subject: "Quarterly plan" },
        ]),
      },
    })

  it("previews the newest message's sender and subject, and plans the reply through the plugin's own pipeline", async () => {
    const gws = box()
    const handler = planReplyMailHandler(gws as never)
    const answer = (await handler.run({ threadId: "t1", body: "Thanks, I will look today." }, call())) as Record<string, unknown>
    expect(answer).toEqual({
      method: "reply_mail",
      output: {
        threadId: "t1",
        subject: "Re: Quarterly plan",
        to: ["sam@example.test"],
        body: "Thanks, I will look today.",
      },
      changes: ['Send a reply to 1 person in the thread "Re: Quarterly plan".'],
      reaches: [{ id: "sam@example.test" }],
      trust: "untrusted",
      gwsPlanId: "gws-plan-1",
      gwsSession: PREVIEW_SESSION,
      gwsAgent: "build",
      gwsOperation: "gmail.reply",
      gwsCategory: "send",
    })
    expect(gws.reads.map((entry) => entry.operation)).toEqual(["gmail.users.threads.get"])
    expect(gws.reads[0]?.params).toEqual({ userId: "me", id: "t1", format: "metadata" })
    expect(gws.reads[0]?.fields).toBe("messages(id,internalDate,payload(headers(name,value)))")
    expect(gws.plans).toEqual([{ account: "work", operation: "gmail.reply", input: { messageId: "m2", body: "Thanks, I will look today." } }])
  })

  it("does not prefix a subject that already answers", async () => {
    const gws = runtime({
      threads: { t1: thread([{ id: "m1", internalDate: "2026-11-20T08:00:00.000Z", from: "sam@example.test", subject: "Re: Quarterly plan" }]) },
    })
    const answer = (await planReplyMailHandler(gws as never).run({ threadId: "t1", body: "Yes." }, call())) as Record<string, unknown>
    expect((answer["output"] as Record<string, unknown>)["subject"]).toBe("Re: Quarterly plan")
  })

  it("takes the recipients the plan resolved, not a second rule", async () => {
    const recipients = ["me@example.test", "sam@example.test", "ana@example.test"]
    const gws = runtime({
      threads: { t1: thread([{ id: "m1", internalDate: "2026-11-20T08:00:00.000Z", from: "Me <me@example.test>", to: "Ana <ana@example.test>", subject: "Plan" }]) },
      recipients,
    })
    const answer = (await planReplyMailHandler(gws as never).run({ threadId: "t1", body: "Following up." }, call())) as Record<string, unknown>
    expect((answer["output"] as Record<string, unknown>)["to"]).toEqual(recipients)
    expect(answer["reaches"]).toEqual(recipients.map((id) => ({ id })))
  })

  it("lists fifteen recipients whole, and counts the five a twenty-recipient confirmation cannot show", async () => {
    const fifteen = Array.from({ length: 15 }, (_, index) => `person${index + 1}@example.test`)
    const whole = runtime({ threads: { t1: thread([{ id: "m1", internalDate: "2026-11-20T08:00:00.000Z", from: "sam@example.test", subject: "Plan" }]) }, recipients: fifteen })
    const answer = (await planReplyMailHandler(whole as never).run({ threadId: "t1", body: "Hi" }, call())) as Record<string, unknown>
    expect((answer["output"] as Record<string, unknown>)["to"]).toEqual(fifteen)
    expect(answer["changes"]).toEqual(['Send a reply to 15 people in the thread "Re: Plan".'])

    const twentyFive = Array.from({ length: 25 }, (_, index) => `person${index + 1}@example.test`)
    const cut = runtime({ threads: { t1: thread([{ id: "m1", internalDate: "2026-11-20T08:00:00.000Z", from: "sam@example.test", subject: "Plan" }]) }, recipients: twentyFive })
    const cutAnswer = (await planReplyMailHandler(cut as never).run({ threadId: "t1", body: "Hi" }, call())) as Record<string, unknown>
    expect((cutAnswer["output"] as Record<string, unknown>)["to"]).toEqual(twentyFive.slice(0, 20))
    expect(cutAnswer["reaches"]).toEqual(twentyFive.slice(0, 20).map((id) => ({ id })))
    expect(cutAnswer["changes"]).toEqual([
      'Send a reply to 25 people in the thread "Re: Plan".',
      "It reaches 5 more people than the confirmation lists.",
    ])
  })

  it("refuses a thread with no readable sender, and one with no messages", async () => {
    const noSender = runtime({ threads: { t1: thread([{ id: "m1", internalDate: "2026-11-20T08:00:00.000Z", subject: "Plan" }]) }, recipients: [] })
    await expect(planReplyMailHandler(noSender as never).run({ threadId: "t1", body: "Hi" }, call())).rejects.toThrow(/^PERMISSION_DENIED: plan_reply_mail: /)
    const empty = runtime({ threads: { t1: { id: "t1", messages: [] } } })
    await expect(planReplyMailHandler(empty as never).run({ threadId: "t1", body: "Hi" }, call())).rejects.toThrow(/^INPUT_INVALID: plan_reply_mail: /)
  })

  it("commits the preview's gws plan in the session that planned it, and nudges the Gmail events", async () => {
    const gws = box()
    const emit = vi.fn(async () => ({ ok: true }) as const)
    const preview = (await planReplyMailHandler(gws as never).run({ threadId: "t1", body: "Thanks." }, call())) as Record<string, unknown>
    const answer = (await replyMailHandler(gws as never).run({}, call({ sessionID: COMMIT_SESSION, plan: preview, bus: { name: "gws", emit } }))) as Record<string, unknown>
    expect(answer).toEqual({ output: preview["output"], trust: "untrusted" })
    expect(gws.commits).toHaveLength(1)
    expect(gws.commits[0]).toMatchObject({ category: "send", planId: "gws-plan-1", ctx: { sessionId: PREVIEW_SESSION, agentId: "build" } })
    expect(emit).toHaveBeenCalledExactlyOnceWith("changed", { capability: "gws.gmail", account: "work", reason: "write" })
  })

  it("refuses a plan its preview did not make, before any commit runs", async () => {
    const gws = box()
    const emit = vi.fn(async () => ({ ok: true }) as const)
    const preview = (await planReplyMailHandler(gws as never).run({ threadId: "t1", body: "Thanks." }, call())) as Record<string, unknown>
    await expect(replyMailHandler(gws as never).run({}, call({ plan: { ...preview, gwsPlanId: undefined }, bus: { name: "gws", emit } }))).rejects.toThrow(
      /^PLAN_INVALID: reply_mail: /,
    )
    await expect(replyMailHandler(gws as never).run({}, call({ plan: { ...preview, method: "archive_mail" }, bus: { name: "gws", emit } }))).rejects.toThrow(
      /^PLAN_INVALID: reply_mail: /,
    )
    expect(gws.commits).toEqual([])
    expect(emit).not.toHaveBeenCalled()
  })

  it("refuses a commit whose plan ran another operation", async () => {
    const gws = runtime({
      threads: { t1: thread([{ id: "m1", internalDate: "2026-11-20T08:00:00.000Z", from: "sam@example.test", subject: "Plan" }]) },
      commit: async (category, request) => ({ ok: true, planId: request.planId, category, operation: "gmail.send", result: {} }),
    })
    const preview = (await planReplyMailHandler(gws as never).run({ threadId: "t1", body: "Hi" }, call())) as Record<string, unknown>
    await expect(replyMailHandler(gws as never).run({}, call({ plan: preview }))).rejects.toThrow(/^PLAN_INVALID: reply_mail: /)
  })
})

describe("mail.archive", () => {
  const box = () =>
    runtime({
      threads: {
        t1: thread([
          { id: "m1", internalDate: "2026-11-20T08:00:00.000Z", from: "Ana <ana@example.test>", subject: "Old" },
          { id: "m2", internalDate: "2026-11-20T08:42:00.000Z", from: "Sam Reed <sam@example.test>", subject: "Quarterly plan" },
        ]),
      },
    })

  it("previews the thread's newest sender, subject and permalink, and plans the inbox's removal", async () => {
    const gws = box()
    const answer = (await planArchiveMailHandler(gws as never).run({ threadId: "t1" }, call())) as Record<string, unknown>
    expect(answer).toEqual({
      method: "archive_mail",
      output: {
        threadId: "t1",
        subject: "Quarterly plan",
        from: "Sam Reed",
        url: "https://mail.google.com/mail/u/0/#all/t1",
      },
      changes: ['Archive the thread "Quarterly plan" from Sam Reed.'],
      trust: "untrusted",
      gwsPlanId: "gws-plan-1",
      gwsSession: PREVIEW_SESSION,
      gwsAgent: "build",
      gwsOperation: "gmail.users.threads.modify",
      gwsCategory: "write",
    })
    expect(gws.reads.map((entry) => entry.operation)).toEqual(["gmail.users.threads.get"])
    expect(gws.plans).toEqual([
      { account: "work", operation: "gmail.users.threads.modify", params: { userId: "me", id: "t1" }, body: { removeLabelIds: ["INBOX"] } },
    ])
  })

  it("commits the preview's plan and nudges both Gmail sources", async () => {
    const gws = box()
    const emit = vi.fn(async () => ({ ok: true }) as const)
    const preview = (await planArchiveMailHandler(gws as never).run({ threadId: "t1" }, call())) as Record<string, unknown>
    const answer = (await archiveMailHandler(gws as never).run({}, call({ sessionID: COMMIT_SESSION, plan: preview, bus: { name: "gws", emit } }))) as Record<string, unknown>
    expect(answer).toEqual({ output: preview["output"], trust: "untrusted" })
    expect(gws.commits[0]).toMatchObject({ category: "write", planId: "gws-plan-1", ctx: { sessionId: PREVIEW_SESSION, agentId: "build" } })
    expect(emit.mock.calls).toEqual([
      ["changed", { capability: "gws.gmail", account: "work", reason: "write" }],
      ["changed", { capability: "gws.gmail.attention", account: "work", reason: "write" }],
    ])
  })

  it("refuses a plan another action made", async () => {
    const gws = box()
    const preview = (await planArchiveMailHandler(gws as never).run({ threadId: "t1" }, call())) as Record<string, unknown>
    await expect(archiveMailHandler(gws as never).run({}, call({ plan: { ...preview, gwsCategory: "send" } }))).rejects.toThrow(/^PLAN_INVALID: archive_mail: /)
  })
})


describe("the reply pair on the real runtime and the fake gws", () => {
  const runtimes: Runtime[] = []
  afterEach(async () => {
    delete process.env["FAKE_GWS_RESPONSES"]
    for (const runtime of runtimes.splice(0)) await runtime.close()
  })

  it("plans in the preview's session and spends that plan in the commit's own session", async () => {
    process.env["FAKE_GWS_RESPONSES"] = JSON.stringify({
      "gmail.users.threads.get": thread([
        { id: "m1", internalDate: "2026-11-20T08:00:00.000Z", from: "Ana <ana@example.test>", subject: "Old" },
        { id: "m2", internalDate: "2026-11-20T08:42:00.000Z", replyTo: "Sam Reed <sam@example.test>", from: "sam@example.test", subject: "Quarterly plan" },
      ]),
      "gmail.users.getProfile": { emailAddress: "me@example.test" },
      "gmail.users.messages.get": { payload: { headers: [{ name: "Reply-To", value: "Sam Reed <sam@example.test>" }] } },
    })
    const runtime = await testRuntime({ accounts: { personal: account({ services: ["gmail"] }) } })
    runtimes.push(runtime)
    const emit = vi.fn(async () => ({ ok: true }) as const)
    const bus = { name: "gws", emit }

    const preview = (await planReplyMailHandler(runtime).run(
      { threadId: "t1", body: "Thanks, I will look today." },
      call({ sessionID: "preview-session", account: "personal" }),
    )) as Record<string, unknown>
    expect(preview).toMatchObject({
      method: "reply_mail",
      output: { threadId: "t1", subject: "Re: Quarterly plan", to: ["sam@example.test"], body: "Thanks, I will look today." },
      trust: "untrusted",
      gwsSession: "preview-session",
    })
    expect(typeof preview["gwsPlanId"]).toBe("string")

    const answer = (await replyMailHandler(runtime).run(
      {},
      call({ sessionID: "commit-session", account: "personal", plan: preview, bus }),
    )) as Record<string, unknown>
    expect(answer).toEqual({ output: preview["output"], trust: "untrusted" })
    expect(emit).toHaveBeenCalledExactlyOnceWith("changed", { capability: "gws.gmail", account: "personal", reason: "write" })
  })

  it("names the policy's recipients when the newest message's Reply-To includes the account and another person", async () => {
    const headers = [
      { name: "From", value: "Me <me@example.test>" },
      { name: "Reply-To", value: "Me <me@example.test>, Sam <sam@example.test>" },
      { name: "To", value: "Ana <ana@example.test>" },
      { name: "Subject", value: "Plan" },
    ]
    process.env["FAKE_GWS_RESPONSES"] = JSON.stringify({
      "gmail.users.threads.get": { id: "t1", messages: [{ id: "m2", threadId: "t1", internalDate: String(Date.parse("2026-11-20T08:42:00.000Z")), payload: { headers } }] },
      "gmail.users.getProfile": { emailAddress: "me@example.test" },
      "gmail.users.messages.get": { payload: { headers } },
    })
    const runtime = await testRuntime({ accounts: { personal: account({ services: ["gmail"] }) } })
    runtimes.push(runtime)
    const preview = (await planReplyMailHandler(runtime).run(
      { threadId: "t1", body: "Thanks." },
      call({ sessionID: "preview-session", account: "personal" }),
    )) as Record<string, unknown>
    // replySpec replies to the sender and, because the account is among the senders, the message's recipients too.
    expect((preview["output"] as Record<string, unknown>)["to"]).toEqual(["me@example.test", "sam@example.test", "ana@example.test"])
    expect(preview["changes"]).toEqual(['Send a reply to 3 people in the thread "Re: Plan".'])
  })

  it("lists every recipient of a reply to the account's own message when there are more than ten", async () => {
    const to = Array.from({ length: 15 }, (_, index) => `person${index + 1}@example.test`)
    const headers = [
      { name: "From", value: "Me <me@example.test>" },
      { name: "To", value: to.map((address, index) => `Person ${index + 1} <${address}>`).join(", ") },
      { name: "Subject", value: "Plan" },
    ]
    process.env["FAKE_GWS_RESPONSES"] = JSON.stringify({
      "gmail.users.threads.get": { id: "t1", messages: [{ id: "m2", threadId: "t1", internalDate: String(Date.parse("2026-11-20T08:42:00.000Z")), payload: { headers } }] },
      "gmail.users.getProfile": { emailAddress: "me@example.test" },
      "gmail.users.messages.get": { payload: { headers } },
    })
    const runtime = await testRuntime({ accounts: { personal: account({ services: ["gmail"] }) } })
    runtimes.push(runtime)
    const preview = (await planReplyMailHandler(runtime).run(
      { threadId: "t1", body: "Following up." },
      call({ sessionID: "preview-session", account: "personal" }),
    )) as Record<string, unknown>
    // The policy replies to the sender and the message's recipients: the account itself and the fifteen To addresses.
    expect((preview["output"] as Record<string, unknown>)["to"]).toEqual(["me@example.test", ...to])
    expect(preview["changes"]).toEqual(['Send a reply to 16 people in the thread "Re: Plan".'])
  })
})
