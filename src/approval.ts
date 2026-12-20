import type { Plugin } from "@opencode/plugin"
import type { ApprovalHandler, ApprovalRequest } from "./provider/process/run.js"

const POLL_MS = 200

function wait(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve()
    const done = (): void => {
      clearTimeout(timer)
      signal?.removeEventListener("abort", done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal?.addEventListener("abort", done, { once: true })
  })
}

/**
 * Bridge gwscli's stderr/stdin human-in-the-loop confirmation to the trusted OpenCode session form. The model never
 * sees or answers the form; only the person can choose. Any failure or cancellation refuses with DENY_ONCE.
 */
export function sessionApproval(ctx: Plugin.Context): ApprovalHandler {
  return async (request: ApprovalRequest, options) => {
    const sessionID = options?.sessionID
    if (sessionID === undefined || sessionID === "") return "DENY_ONCE"
    let formID: string | undefined
    const signal = options?.signal
    try {
      const form = await ctx.session.form.create({
        sessionID,
        title: "Google Workspace approval required",
        metadata: { operation: request.operation, ...(request.account === undefined ? {} : { account: request.account }) },
        fields: [
          {
            key: "approval_choice",
            type: "string",
            title: "Decision",
            description: `Google's gwscli asks for confirmation before continuing.\n\n${request.prompt || `Allow this app to use ${request.operation}?`}`,
            required: true,
            options: request.choices.map((choice) => ({ value: choice.value, label: choice.label })),
          },
        ] as never,
      })
      formID = form.id
      while (!signal?.aborted) {
        const detail = await ctx.session.form.get({ sessionID, formID: form.id })
        if (detail.state.status === "answered") {
          const raw = detail.state.answer["approval_choice"]
          const selected = Array.isArray(raw) ? raw[0] : raw
          if (typeof selected === "string" && request.choices.some((choice) => choice.value === selected)) return selected
          return "DENY_ONCE"
        }
        if (detail.state.status === "cancelled") return "DENY_ONCE"
        await wait(POLL_MS, signal)
      }
      await ctx.session.form.cancel({ sessionID, formID: form.id, message: "The gwscli process stopped before the approval was answered." }).catch(() => undefined)
      return "DENY_ONCE"
    } catch {
      if (formID !== undefined) {
        await ctx.session.form.cancel({ sessionID, formID, message: "The approval form could not be completed." }).catch(() => undefined)
      }
      return "DENY_ONCE"
    }
  }
}
