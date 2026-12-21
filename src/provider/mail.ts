import type { CallContext } from "./accounts.js"
import type { Runtime } from "./index.js"
import { GwsError } from "./errors.js"
import { threadFacts, type ThreadFacts } from "./domain/gmail.js"
import { NO_SUBJECT, addressesOf, replySubject, senderOf, threadUrl } from "./domain/mail.js"
import { clip, recordOf } from "./domain/text.js"
import { readData } from "./sources/read.js"

/**
 * The two mail actions' previews and commits, `gws.mail.reply` and `gws.mail.archive`.
 *
 * A preview reads the thread and answers exactly what the person confirms: the recipients the reply reaches, the
 * subject, the body and the thread's permalink. The commit sends that same reply, or removes that same thread from the
 * inbox, and answers the same shape. Every call is a `runtime.read` or a `runtime.plan` plus `runtime.commit`, so the
 * action inherits the plugin's policy, recipient rules, audit, and Google's own human approval.
 */

/** What a mail reply's preview and commit answer inside `output`. */
export interface ReplyOutput {
  readonly threadId: string
  readonly subject: string
  readonly to: string[]
  readonly body: string
}

/** What an archive's preview and commit answer inside `output`. */
export interface ArchiveOutput {
  readonly threadId: string
  readonly subject: string
  readonly from: string
  readonly url: string
}

/** What one action's answer adds beside the person-facing output. */
export interface MailAnswer<T> {
  readonly output: T
  /** The declared source ids the change nudges. */
  readonly capabilities: readonly string[]
}

/** One action's preview answer, as a plan handler answers it. */
export interface MailPreview<T> {
  readonly method: string
  readonly output: T
  readonly reaches?: { id: string }[]
  readonly changes: string[]
  readonly cost: string
  readonly trust: "untrusted"
  /** The private thread a commit re-reads; kept in the plan and never shown. */
  readonly mail: { readonly threadId: string; readonly messageId?: string }
}

/** The plugin's own plan shape, kept private between the preview and its commit. */
interface MailPlan {
  readonly threadId: string
  readonly messageId?: string
}

/** The plan a stored answer carries, checked; a plan from another action or thread is refused. */
export function mailPlanOf(plan: unknown, method: string): MailPlan {
  const stored = recordOf(plan)
  if (stored["method"] !== method) {
    throw new GwsError("PLAN_INVALID", `the stored plan is not the preview ${method} answered`, {
      next: "Plan the action again, then commit the new planId.",
    })
  }
  const mail = recordOf(stored["mail"])
  const threadId = typeof mail["threadId"] === "string" ? mail["threadId"] : ""
  if (threadId === "") {
    throw new GwsError("PLAN_INVALID", "the stored plan carries no thread", { next: "Plan the action again, then commit the new planId." })
  }
  return { threadId, ...(typeof mail["messageId"] === "string" ? { messageId: mail["messageId"] } : {}) }
}

/** The answer a stored plan carries, checked as the shape the preview built. */
function outputOf<T>(plan: unknown): T {
  const output = recordOf(recordOf(plan)["output"])
  if (Object.keys(output).length === 0) {
    throw new GwsError("PLAN_INVALID", "the stored plan carries no answer to repeat", { next: "Plan the action again, then commit the new planId." })
  }
  return output as unknown as T
}

/** The thread a Gmail answer carries, from a `get_thread` answer or one `search_threads` entry. */
function threadOf(value: unknown, threadId: string): ThreadFacts {
  const found = threadFacts(value)
  if (found === undefined || found.id === "") {
    throw new GwsError("GWS_UNAVAILABLE", `Gmail answered no readable thread for ${threadId}`, {
      next: "Check the thread id with the attention feed or a Gmail search, then try again.",
    })
  }
  return found
}

/** `gws.mail.reply`: preview one reply to a thread, then send exactly it. */
export function replyMail(runtime: Pick<Runtime, "read" | "plan" | "commit">) {
  return {
    async plan(account: string, input: { threadId: string; body: string }, ctx: CallContext): Promise<MailPreview<ReplyOutput>> {
      const thread = threadOf(await readData({ runtime, account, operation: "gmail.get_thread", input: { threadId: input.threadId, messageFormat: "metadata" }, ctx }), input.threadId)
      const to = addressesOf(thread.newest.from)
      if (to.length === 0) {
        throw new GwsError("INPUT_INVALID", `the thread ${input.threadId} names no sender to reply to`, {
          next: "Open the thread in Gmail, or reply with a Gmail tool that names its recipients.",
        })
      }
      const subject = replySubject(thread.newest.subject)
      return {
        method: "reply_mail",
        output: { threadId: input.threadId, subject, to, body: input.body },
        reaches: to.slice(0, 20).map((id) => ({ id })),
        changes: [`Send a reply to ${to.length === 1 ? "1 person" : `${to.length} people`} in the thread "${subject}".`],
        cost: "Counts against your Google Cloud project's Gmail quota; gwscli itself has no separate tool charge.",
        trust: "untrusted",
        mail: { threadId: input.threadId, ...(thread.newest.id === undefined ? {} : { messageId: thread.newest.id }) },
      }
    },
    async commit(account: string, plan: unknown, ctx: CallContext): Promise<MailAnswer<ReplyOutput>> {
      const stored = mailPlanOf(plan, "reply_mail")
      const output = outputOf<ReplyOutput>(plan)
      if (typeof output.subject !== "string" || typeof output.body !== "string" || !Array.isArray(output.to)) {
        throw new GwsError("PLAN_INVALID", "the stored plan carries no reply to send", { next: "Plan the reply again, then commit the new planId." })
      }
      const messageId = stored.messageId
      if (messageId === undefined) {
        throw new GwsError("PLAN_INVALID", "the stored plan names no message to reply to", { next: "Plan the reply again, then commit the new planId." })
      }
      const planned = await runtime.plan(account, "send", { operation: "gmail.reply", input: { messageId, body: output.body, to: output.to } }, ctx)
      await runtime.commit(account, "send", planned, ctx)
      return { output, capabilities: ["gws.gmail"] }
    },
  }
}

/** `gws.mail.archive`: preview one thread leaving the inbox, then remove exactly it. */
export function archiveMail(runtime: Pick<Runtime, "read" | "plan" | "commit">) {
  return {
    async plan(account: string, input: { threadId: string }, ctx: CallContext): Promise<MailPreview<ArchiveOutput>> {
      const thread = threadOf(await readData({ runtime, account, operation: "gmail.get_thread", input: { threadId: input.threadId, messageFormat: "metadata" }, ctx }), input.threadId)
      const output: ArchiveOutput = {
        threadId: input.threadId,
        subject: clip(thread.newest.subject, 200) ?? NO_SUBJECT,
        from: senderOf(thread.newest.from) ?? "(unknown sender)",
        url: threadUrl(input.threadId),
      }
      return {
        method: "archive_mail",
        output,
        changes: [`Remove the thread "${output.subject}" from the inbox.`],
        cost: "Counts against your Google Cloud project's Gmail quota; gwscli itself has no separate tool charge.",
        trust: "untrusted",
        mail: { threadId: input.threadId },
      }
    },
    async commit(account: string, plan: unknown, ctx: CallContext): Promise<MailAnswer<ArchiveOutput>> {
      const stored = mailPlanOf(plan, "archive_mail")
      const output = outputOf<ArchiveOutput>(plan)
      const planned = await runtime.plan(account, "write", { operation: "gmail.unlabel_thread", input: { threadId: stored.threadId, labelIds: ["INBOX"] } }, ctx)
      await runtime.commit(account, "write", planned, ctx)
      return { output, capabilities: ["gws.gmail"] }
    },
  }
}
