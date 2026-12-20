import { describe, expect, it } from "vitest"
import { sessionApproval } from "../../src/approval.js"

const request = {
  operation: "gmail.send_message",
  account: "work",
  prompt: "Allow this app to use send_message?",
  choices: [
    { value: "ALLOW_ONCE", label: "Allow once" },
    { value: "DENY_ONCE", label: "Don't allow" },
  ],
}

function contextWith(state: Record<string, unknown>): never {
  return {
    session: {
      form: {
        create: async () => ({ id: "form-example" }),
        get: async () => ({ state }),
        cancel: async () => undefined,
      },
    },
  } as never
}

describe("trusted session approval bridge", () => {
  it("returns the person's selected choice from the form", async () => {
    const approval = sessionApproval(contextWith({ status: "answered", answer: { approval_choice: "ALLOW_ONCE" } }))
    await expect(approval(request, { sessionID: "session-example" })).resolves.toBe("ALLOW_ONCE")
  })

  it("denies cancelled forms, unknown answers and missing sessions", async () => {
    const cancelled = sessionApproval(contextWith({ status: "cancelled" }))
    await expect(cancelled(request, { sessionID: "session-example" })).resolves.toBe("DENY_ONCE")
    const unknown = sessionApproval(contextWith({ status: "answered", answer: { approval_choice: "SOMETHING_ELSE" } }))
    await expect(unknown(request, { sessionID: "session-example" })).resolves.toBe("DENY_ONCE")
    const noSession = sessionApproval(contextWith({ status: "pending" }))
    await expect(noSession(request, {})).resolves.toBe("DENY_ONCE")
  })

  it("fails closed when the form cannot be created", async () => {
    const ctx = {
      session: {
        form: {
          create: async () => {
            throw new Error("form unavailable")
          },
          get: async () => ({ state: { status: "pending" } }),
          cancel: async () => undefined,
        },
      },
    } as never
    const approval = sessionApproval(ctx)
    await expect(approval(request, { sessionID: "session-example" })).resolves.toBe("DENY_ONCE")
  })
})
