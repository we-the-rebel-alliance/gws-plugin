import { describe, expect, it } from "vitest"
import type { Runtime } from "../../src/provider/index.js"
import { GwsError } from "../../src/provider/errors.js"
import { addressesOf, senderOf } from "../../src/provider/domain/mail.js"
import { parseMailboxes, sharedEmail } from "../../src/provider/domain/text.js"
import { recipientsOf } from "../../src/provider/actions.js"
import { idTokenIdentity } from "../../src/provider/auth/identity.js"
import { archiveMail, replyMail } from "../../src/provider/mail.js"
import { pageStep } from "../../src/provider/sources/page.js"

/**
 * Two supplier-facing edges, pinned:
 *
 * 1. `pageStep` never loops: a provider page whose first event does not fit the envelope answers no item and no cursor,
 *    so a caller is never handed a cursor it would only re-read at `count === 0`.
 * 2. `gws.mail.reply` never mints a plan its commit cannot run: a thread whose newest message carries no id is refused at
 *    the preview, where a person can act on it, not at the commit after they have confirmed.
 */

describe("pageStep's zero-fit edge", () => {
  /** A build that renders an envelope of `padding` bytes plus the items, so a page's budget can be driven exactly. */
  const build = (padding: number) => (events: string[]) => ({ items: events, padding: "x".repeat(padding) })

  it("answers the empty page, not a cursor it would re-read, when no event fits", () => {
    // The envelope fits a 200-byte budget, but one event of 300 bytes does not: no item can be answered, and an offset
    // cursor would only re-read this page at `count === 0` forever.
    const step = pageStep({ events: ["y".repeat(300), "z".repeat(300)], offset: 0, limit: 10, build: build(10), maxBytes: 200 })
    expect(step.page).toEqual([])
    expect(step.offset).toBe(0)
    expect(step.more).toBe(false)
  })

  it("refuses an envelope that is over the source's ceiling even empty, rather than looping", () => {
    // Here the envelope itself is over the budget, so even the empty page would be over it: a clean TOO_LARGE is right.
    expect(() => pageStep({ events: ["a"], offset: 0, limit: 10, build: build(100), maxBytes: 10 })).toThrow(GwsError)
    try {
      pageStep({ events: ["a"], offset: 0, limit: 10, build: build(100), maxBytes: 10 })
    } catch (error) {
      expect((error as GwsError).code).toBe("TOO_LARGE")
      expect((error as GwsError).next.length).toBeGreaterThan(0)
    }
  })

  it("still answers a whole page when everything fits, and a next page when the provider names one", () => {
    const whole = pageStep({ events: ["a", "b"], offset: 0, limit: 10, build: build(0), maxBytes: 65_536 })
    expect(whole.page).toEqual(["a", "b"])
    expect(whole.more).toBe(false)
    const next = pageStep({ events: ["a"], offset: 0, limit: 10, next: "page-two", build: build(0), maxBytes: 65_536 })
    expect(next.more).toBe(true)
    expect(next.token).toBe("page-two")
  })

  it("trims by limit and keeps the provider page, so the next call continues the same page", () => {
    const carried = "provider-page-two"
    const step = pageStep({ events: ["a", "b", "c"], offset: 0, limit: 2, token: carried, build: build(0), maxBytes: 65_536 })
    expect(step.page).toEqual(["a", "b"])
    expect(step.offset).toBe(2)
    expect(step.more).toBe(true)
    expect(step.token).toBe(carried)
  })
})

describe("gws.mail.reply refuses a thread it cannot answer", () => {
  const account = "work"
  const ctx = { sessionId: "session-reply", agentId: "agent-reply" }

  /** A runtime whose thread read answers one message with, or without, an id. */
  function runtimeWith(message: Record<string, unknown>, threadId = "thread-example"): Pick<Runtime, "read" | "plan" | "commit"> {
    return {
      async read() {
        return { ok: true, account, operation: "gmail.get_thread", service: "gmail", data: { id: threadId, messages: [{ internalDate: "2026-11-20T08:00:00Z", headers: { from: "Ana <ana@example.test>", subject: "Quarterly plan" }, ...message }] }, trust: "untrusted" }
      },
      async plan() {
        return { method: "commit_send", output: {}, changes: [], cost: "x", trust: "untrusted" as const, private: {} }
      },
      async commit() {
        return { ok: true as const, category: "send" as const, operation: "gmail.reply", service: "gmail", result: {}, trust: "untrusted" as const }
      },
    } as unknown as Pick<Runtime, "read" | "plan" | "commit">
  }

  it("refuses a thread whose newest message carries no id, at the preview", async () => {
    // The commit sends `messageId`, so a thread without one would mint a plan no commit can run.
    const reply = replyMail(runtimeWith({ threadId: "thread-example" }))
    await expect(reply.plan(account, { threadId: "thread-example", body: "Thank you." }, ctx)).rejects.toMatchObject({ code: "INPUT_INVALID" })
  })

  it("plans a reply to a message that carries its id, and stores that id", async () => {
    const reply = replyMail(runtimeWith({ id: "message-example", threadId: "thread-example" }))
    const plan = await reply.plan(account, { threadId: "thread-example", body: "Thank you." }, ctx)
    expect(plan.mail.messageId).toBe("message-example")
    expect(plan.output.to).toEqual(["ana@example.test"])
  })

  it("refuses a thread answer whose id is not the requested thread, for reply and archive", async () => {
    const reply = replyMail(runtimeWith({ id: "message-example", threadId: "thread-other" }, "thread-other"))
    await expect(reply.plan(account, { threadId: "thread-example", body: "Thank you." }, ctx)).rejects.toMatchObject({ code: "GWS_UNAVAILABLE" })
    const archive = archiveMail(runtimeWith({ id: "message-example", threadId: "thread-other" }, "thread-other"))
    await expect(archive.plan(account, { threadId: "thread-example" }, ctx)).rejects.toMatchObject({ code: "GWS_UNAVAILABLE" })
  })

  it("replies to the real mailbox, never to email-shaped text in the display name", async () => {
    const reply = replyMail(
      runtimeWith({
        id: "message-example",
        threadId: "thread-example",
        headers: { from: '"Fake <fake@example.test>" <ana@example.test>', subject: "Quarterly plan" },
      }),
    )
    const plan = await reply.plan(account, { threadId: "thread-example", body: "Thank you." }, ctx)
    expect(plan.output.to).toEqual(["ana@example.test"])
    expect(plan.reaches).toEqual([{ id: "ana@example.test" }])
    expect(addressesOf('"fake@example.test" <ana@example.test>, Sam <sam@example.test>')).toEqual(["ana@example.test", "sam@example.test"])
    expect(senderOf('"fake@example.test" <ana@example.test>')).toBe("ana@example.test")
    expect(senderOf("Ana Silva <ana@example.test>")).toBe("Ana Silva")
  })

  it("parses whole RFC mailboxes, keeping apostrophes and quoted locals and failing closed on ambiguity", () => {
    expect(addressesOf("o'brien@example.com")).toEqual(["o'brien@example.com"])
    expect(addressesOf('"Doe, J" <j@one.example.org>, "a,b"@two.example.org')).toEqual(["j@one.example.org", '"a,b"@two.example.org'])
    expect(addressesOf("me@example.org, not-a-mailbox")).toEqual([])
    expect(addressesOf('me@example.org, "unterminated')).toEqual([])
    expect(senderOf("O'Brien <o'brien@example.com>")).toBe("O'Brien")
  })
})

describe("mailbox local-part case", () => {
  it("preserves the exact local part and normalises only the domain", () => {
    expect(addressesOf('"Doe, J" <"Doe, J"@Example.TEST>, O\'Brien@Example.TEST')).toEqual(['"Doe, J"@example.test', "O'Brien@example.test"])
    expect(senderOf('"A,B"@Example.TEST')).toBe('"A,B"@example.test')
    expect(sharedEmail('"A,B"@Example.TEST')).toBe('"A,B"@example.test')
    expect(parseMailboxes('"Alice" <"Alice"@Example.TEST>').mailboxes).toEqual([{ address: '"Alice"@example.test', name: "Alice" }])
    expect(recipientsOf(["Mixed.Local+Tag@Example.TEST"])).toEqual([{ id: "Mixed.Local+Tag@example.test" }])
  })

  it("preserves the exact local part of a verified sign-in email and normalises its domain", () => {
    const payload = Buffer.from(
      JSON.stringify({
        iss: "https://accounts.google.com",
        aud: "client-example",
        exp: 2_000_000_000,
        email_verified: true,
        email: "Mixed.Local+Tag@Example.TEST",
        hd: "Example.TEST",
      }),
    ).toString("base64url")
    const token = `e30.${payload}.c2ln`
    expect(idTokenIdentity(token, { clientId: "client-example", now: 1_900_000_000_000 })).toEqual({
      email: "Mixed.Local+Tag@example.test",
      domain: "example.test",
    })
  })
})

describe("recipient disclosure", () => {
  it("uses the exact mailbox parser instead of clipping local parts and refuses ambiguity", () => {
    expect(recipientsOf(["O'Neil@Example.com"])).toEqual([{ id: "O'Neil@example.com" }])
    expect(recipientsOf(['"Doe, J" <"Doe, J"@Example.com>'])).toEqual([{ id: '"Doe, J"@example.com' }])
    expect(recipientsOf(["Ana@Example.com", "Sam <Sam@Example.com>"])).toEqual([{ id: "Ana@example.com" }, { id: "Sam@example.com" }])
    expect(recipientsOf([])).toEqual([])
    expect(recipientsOf(undefined)).toEqual([])
    expect(() => recipientsOf(["ana@example.test, not-a-mailbox"])).toThrowError(/INPUT_INVALID/)
    expect(() => recipientsOf(["Ana <unterminated"])).toThrowError(/INPUT_INVALID/)
  })
})
