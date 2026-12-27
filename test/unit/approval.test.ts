import { describe, expect, it } from "vitest"
import { sessionApproval } from "../../src/approval.js"

const request = {
  operation: "gmail.send_message",
  account: "work",
  prompt: "Allow this app to use send_message?",
  choices: [
    { value: "ALLOW_ONCE", label: "Allow once" },
    { value: "DENY_ONCE", label: "Do not allow" },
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

  it("creates one form with the operation, account, prompt and exact choices", async () => {
    const created: unknown[] = []
    const ctx = {
      session: {
        form: {
          create: async (input: unknown) => {
            created.push(input)
            return { id: "form-example" }
          },
          get: async () => ({ state: { status: "answered", answer: { approval_choice: "ALLOW_TOOL_ALWAYS" } } }),
          cancel: async () => undefined,
        },
      },
    } as never
    const approval = sessionApproval(ctx)
    await expect(approval({ ...request, choices: [...request.choices, { value: "ALLOW_TOOL_ALWAYS", label: "Always allow this tool" }] }, { sessionID: "session-example" })).resolves.toBe("ALLOW_TOOL_ALWAYS")
    expect(created).toHaveLength(1)
    expect(created[0]).toMatchObject({
      sessionID: "session-example",
      title: "Google Workspace approval required",
      metadata: { operation: "gmail.send_message", account: "work" },
      fields: [
        {
          key: "approval_choice",
          type: "string",
          title: "Decision",
          required: true,
          options: [
            { value: "ALLOW_ONCE", label: "Allow once" },
            { value: "DENY_ONCE", label: "Do not allow" },
            { value: "ALLOW_TOOL_ALWAYS", label: "Always allow this tool" },
          ],
        },
      ],
    })
  })

  it("denies cancelled forms, unknown answers, non-text answers and missing sessions", async () => {
    const cancelled = sessionApproval(contextWith({ status: "cancelled" }))
    await expect(cancelled(request, { sessionID: "session-example" })).resolves.toBe("DENY_ONCE")
    const unknown = sessionApproval(contextWith({ status: "answered", answer: { approval_choice: "SOMETHING_ELSE" } }))
    await expect(unknown(request, { sessionID: "session-example" })).resolves.toBe("DENY_ONCE")
    const array = sessionApproval(contextWith({ status: "answered", answer: { approval_choice: ["ALLOW_ONCE", "DENY_ONCE"] } }))
    await expect(array(request, { sessionID: "session-example" })).resolves.toBe("ALLOW_ONCE")
    const boolean = sessionApproval(contextWith({ status: "answered", answer: { approval_choice: true } }))
    await expect(boolean(request, { sessionID: "session-example" })).resolves.toBe("DENY_ONCE")
    const noSession = sessionApproval(contextWith({ status: "pending" }))
    await expect(noSession(request, {})).resolves.toBe("DENY_ONCE")
    await expect(noSession(request, { sessionID: "" })).resolves.toBe("DENY_ONCE")
  })

  it("fails closed when the form cannot be created or read", async () => {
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

    const cancelled: unknown[] = []
    const unreadable = {
      session: {
        form: {
          create: async () => ({ id: "form-unreadable" }),
          get: async () => {
            throw new Error("form read failed")
          },
          cancel: async (input: unknown) => {
            cancelled.push(input)
          },
        },
      },
    } as never
    const unreadableApproval = sessionApproval(unreadable)
    await expect(unreadableApproval(request, { sessionID: "session-example" })).resolves.toBe("DENY_ONCE")
    expect(cancelled).toHaveLength(1)
    expect(cancelled[0]).toMatchObject({ sessionID: "session-example", formID: "form-unreadable" })
  })

  it("cancels the form and denies when the process stops before an answer", async () => {
    const cancelled: unknown[] = []
    const ctx = {
      session: {
        form: {
          create: async () => ({ id: "form-aborted" }),
          get: async () => ({ state: { status: "pending" } }),
          cancel: async (input: unknown) => {
            cancelled.push(input)
          },
        },
      },
    } as never
    const controller = new AbortController()
    controller.abort()
    const approval = sessionApproval(ctx)
    await expect(approval(request, { sessionID: "session-example", signal: controller.signal })).resolves.toBe("DENY_ONCE")
    expect(cancelled).toHaveLength(1)
    expect(cancelled[0]).toMatchObject({ formID: "form-aborted" })
  })
})
