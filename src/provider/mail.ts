import type { CallContext } from "./accounts.js"
import { GwsError } from "./domain/errors.js"
import {
  type ArchiveOutput,
  MAIL_FROM_MAX,
  NO_SUBJECT,
  REPLY_SUBJECT_MAX,
  type ReplyOutput,
  type ThreadFacts,
  UNKNOWN_SENDER,
  replyAddresses,
  replySubject,
  senderOf,
  threadUrl,
} from "./domain/mail.js"
import { clip } from "./domain/text.js"
import type { Runtime } from "./index.js"

/**
 * The two mail actions behind `gws.mail.reply` and `gws.mail.archive`: one preview method and one commit method each,
 * because the contract's action has a preview that writes nothing and a commit that takes only its `planId`.
 *
 * The preview reads the thread (and, for a reply, the account's own address) and runs the plugin's own plan, so the
 * policy, the dry run and the exact commit argv are settled before the person confirms. The commit spends the gws plan
 * it stored, in the session that made it: the contract's plan reaches the commit handler as `call.plan`, with the
 * private gws plan id and the planning session beside the answer the person saw.
 *
 * These methods are the action route's: an agent's Gmail surface stays Google's Gmail MCP tools, and the manifest
 * denies these two tools to agents.
 */

/** The sources a reply changes. A reply adds a sent message to the mailbox; the thread stays in the inbox. */
export const REPLY_CHANGES = ["gws.gmail"] as const
/** The sources an archive changes: the thread leaves the inbox the attention feed reads. */
export const ARCHIVE_CHANGES = ["gws.gmail", "gws.gmail.attention"] as const

/** What a preview answer carries beside the contract's fields; the commit reads it from `call.plan`. */
export interface MailPlan {
  readonly method: "reply_mail" | "archive_mail"
  readonly output: ReplyOutput | ArchiveOutput
  readonly changes: string[]
  readonly reaches?: { id: string }[]
  readonly trust: "untrusted"
  readonly gwsPlanId: string
  readonly gwsSession: string
  readonly gwsAgent: string
  readonly gwsOperation: string
  readonly gwsCategory: "send" | "write"
}

/** What a commit answer carries: the answer the person saw, and the sources it changed. */
export interface MailCommit {
  readonly output: ReplyOutput | ArchiveOutput
  readonly capabilities: readonly string[]
}

type Data = Record<string, unknown>
const record = (value: unknown): Data => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Data) : {})
const list = (value: unknown): Data[] => (Array.isArray(value) ? value.map(record) : [])
const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "")

/** The preview fields' own limits, as the action's output schema counts them. */
const CHANGES_MAX = 500

/** The newest message of a thread, as both previews read it. `gmail.users.threads.get` with `format: "metadata"` reads headers and no body. */
async function threadFacts(runtime: Pick<Runtime, "read">, account: string, threadId: string, ctx: CallContext): Promise<ThreadFacts> {
  const data = record(
    (
      await runtime.read(
        {
          account,
          operation: "gmail.users.threads.get",
          params: { userId: "me", id: threadId, format: "metadata" },
          fields: "messages(id,internalDate,payload(headers(name,value)))",
        },
        ctx,
      )
    ).data,
  )
  const last = list(data["messages"]).at(-1)
  const messageId = text(last?.["id"])
  const at = Number(last?.["internalDate"])
  if (messageId === "" || !Number.isSafeInteger(at) || at <= 0) {
    throw new GwsError("GWS_VALIDATION_ERROR", `Gmail's answer for thread '${threadId}' names no last message`, {
      next: "Check the thread id against the attention feed, then try again.",
    })
  }
  const headers = new Map<string, string>()
  for (const header of list(record(last?.["payload"])["headers"])) {
    const name = text(header["name"]).toLowerCase()
    const value = typeof header["value"] === "string" ? header["value"] : ""
    if (name !== "" && value !== "" && !headers.has(name)) headers.set(name, value)
  }
  const header = (name: string) => headers.get(name) ?? ""
  const from = senderOf(header("reply-to") || header("from"))
  return {
    threadId,
    messageId,
    at,
    subject: header("subject"),
    ...(from === undefined ? {} : { from }),
    replyTo: header("reply-to"),
    fromHeader: header("from"),
    toHeader: header("to"),
  }
}

/** The account's own address, so a reply to the account's own newest message goes to that message's recipients. */
async function ownAddress(runtime: Pick<Runtime, "read">, account: string, ctx: CallContext): Promise<string | undefined> {
  const data = record((await runtime.read({ account, operation: "gmail.users.getProfile", params: { userId: "me", fields: "emailAddress" } }, ctx)).data)
  const address = text(data["emailAddress"]).toLowerCase()
  return address === "" ? undefined : address
}

/** A contract plan that is not the preview this commit expects. */
function planInvalid(detail: string): Error {
  return new Error(`PLAN_INVALID: ${detail}. Next step: Preview the action again, then commit the planId it answers.`)
}

/** The private gws plan a commit spends, checked: the preview's own method and operation, and the session that made it. */
function gwsPlan(plan: unknown, method: MailPlan["method"], operation: string, category: MailPlan["gwsCategory"]): { planId: string; sessionId: string; agentId: string } {
  const found = record(plan)
  if (found["method"] !== method || found["gwsOperation"] !== operation || found["gwsCategory"] !== category) {
    throw planInvalid(`the plan is not a ${method} plan`)
  }
  const planId = text(found["gwsPlanId"])
  const sessionId = text(found["gwsSession"])
  const agentId = text(found["gwsAgent"])
  if (planId === "" || sessionId === "" || agentId === "") {
    throw planInvalid(`the ${method} plan carries no gws plan`)
  }
  return { planId, sessionId, agentId }
}

/** A preview's answer, validated against the shape the action declared. */
function replyOutput(value: unknown): ReplyOutput {
  const found = record(value)
  const threadId = text(found["threadId"])
  const subject = text(found["subject"])
  const body = typeof found["body"] === "string" ? found["body"] : ""
  const to = Array.isArray(found["to"]) ? found["to"].filter((address): address is string => typeof address === "string" && address.trim() !== "") : []
  if (threadId === "" || subject === "" || body === "" || to.length === 0) {
    throw planInvalid("the reply plan carries no thread, subject, recipient or body")
  }
  return { threadId, subject, to, body }
}

/** An archive preview's answer, validated against the shape the action declared. */
function archiveOutput(value: unknown): ArchiveOutput {
  const found = record(value)
  const threadId = text(found["threadId"])
  const subject = text(found["subject"])
  const from = text(found["from"])
  const url = text(found["url"])
  if (threadId === "" || subject === "" || from === "" || url === "") {
    throw planInvalid("the archive plan carries no thread, subject, sender or link")
  }
  return { threadId, subject, from, url }
}

/** The one-change sentence a preview shows, within the contract's 500 characters. */
function change(sentence: string): string {
  return clip(sentence, CHANGES_MAX) ?? "Make the change the preview names."
}

/**
 * `plan_reply_mail` and `reply_mail`: preview a reply to one thread, then send it.
 *
 * The preview reads the thread's newest message and the account's own address, so it names the recipients truthfully,
 * then plans `gmail.reply` through the plugin's own pipeline: the policy, the dry run and the exact argv are the same
 * ones the commit spends. The answer's `output` is the person's confirmation and the commit's answer.
 */
export function replyMail(runtime: Pick<Runtime, "read" | "plan" | "commit">) {
  return {
    async plan(account: string, input: { threadId: string; body: string }, ctx: CallContext): Promise<MailPlan> {
      const facts = await threadFacts(runtime, account, input.threadId, ctx)
      const self = await ownAddress(runtime, account, ctx)
      const to = replyAddresses(facts.replyTo, facts.fromHeader, facts.toHeader, self)
      if (to.length === 0) {
        throw new GwsError("RECIPIENTS_UNKNOWN", `the newest message in thread '${input.threadId}' names no sender a reply could reach`, {
          next: "Open the thread in Gmail, or reply with the Gmail MCP tools.",
        })
      }
      const output: ReplyOutput = { threadId: facts.threadId, subject: replySubject(facts.subject), to, body: input.body }
      const plan = await runtime.plan({ account, operation: "gmail.reply", input: { messageId: facts.messageId, body: input.body } }, ctx)
      return {
        method: "reply_mail",
        output,
        changes: [change(`Send a reply to ${to.join(", ")} in the thread "${output.subject}".`)],
        reaches: to.map((id) => ({ id })),
        trust: "untrusted",
        gwsPlanId: plan.planId,
        gwsSession: ctx.sessionId,
        gwsAgent: ctx.agentId,
        gwsOperation: "gmail.reply",
        gwsCategory: "send",
      }
    },
    async commit(plan: unknown, ctx: CallContext): Promise<MailCommit> {
      const found = record(plan)
      const output = replyOutput(found["output"])
      const gws = gwsPlan(found, "reply_mail", "gmail.reply", "send")
      const answer = await runtime.commit("send", { planId: gws.planId }, { ...ctx, sessionId: gws.sessionId, agentId: gws.agentId })
      if (answer.category !== "send" || answer.operation !== "gmail.reply") {
        throw planInvalid(`the plan commits ${answer.operation}, not the reply it previewed`)
      }
      return { output, capabilities: REPLY_CHANGES }
    },
  }
}

/**
 * `plan_archive_mail` and `archive_mail`: preview removing one thread from the inbox, then do it.
 *
 * Archiving is Gmail's `threads.modify` with the inbox label removed, planned through the plugin's own pipeline like any
 * write. The preview names the thread, its subject, its sender and its permalink, and writes nothing.
 */
export function archiveMail(runtime: Pick<Runtime, "read" | "plan" | "commit">) {
  return {
    async plan(account: string, input: { threadId: string }, ctx: CallContext): Promise<MailPlan> {
      const facts = await threadFacts(runtime, account, input.threadId, ctx)
      const output: ArchiveOutput = {
        threadId: facts.threadId,
        subject: clip(facts.subject, REPLY_SUBJECT_MAX) ?? NO_SUBJECT,
        from: clip(facts.from, MAIL_FROM_MAX) ?? UNKNOWN_SENDER,
        url: threadUrl(facts.threadId),
      }
      const plan = await runtime.plan(
        { account, operation: "gmail.users.threads.modify", params: { userId: "me", id: facts.threadId }, body: { removeLabelIds: ["INBOX"] } },
        ctx,
      )
      return {
        method: "archive_mail",
        output,
        changes: [change(`Archive the thread "${output.subject}" from ${output.from}.`)],
        trust: "untrusted",
        gwsPlanId: plan.planId,
        gwsSession: ctx.sessionId,
        gwsAgent: ctx.agentId,
        gwsOperation: "gmail.users.threads.modify",
        gwsCategory: "write",
      }
    },
    async commit(plan: unknown, ctx: CallContext): Promise<MailCommit> {
      const found = record(plan)
      const output = archiveOutput(found["output"])
      const gws = gwsPlan(found, "archive_mail", "gmail.users.threads.modify", "write")
      const answer = await runtime.commit("write", { planId: gws.planId }, { ...ctx, sessionId: gws.sessionId, agentId: gws.agentId })
      if (answer.category !== "write" || answer.operation !== "gmail.users.threads.modify") {
        throw planInvalid(`the plan commits ${answer.operation}, not the archive it previewed`)
      }
      return { output, capabilities: ARCHIVE_CHANGES }
    },
  }
}
