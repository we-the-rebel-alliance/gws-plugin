import type { CallContext } from "./accounts.js"
import type { Runtime } from "./index.js"
import { GwsError, markNothingWritten } from "./errors.js"
import { replyThreadFacts, threadFacts, type ReplyMessageFacts, type ThreadFacts } from "./domain/gmail.js"
import { NO_SUBJECT, REPLY_SUBJECT_MAX, replySubject, senderOf, threadUrl } from "./domain/mail.js"
import { MAX_CHANGES, MAX_REACHES, REACH_ID_MAX, changeOf, clip, parseMailboxes, reachesOf, recordOf } from "./domain/text.js"
import { assertPlanBudget } from "./operations.js"
import { readData } from "./sources/read.js"

/**
 * The two mail actions' previews and commits, `gws.mail.reply` and `gws.mail.archive`.
 *
 * A preview reads the thread and answers exactly what the person confirms: the recipients the reply reaches, the
 * subject, the body and the thread's permalink. The commit sends that same reply, or removes that same thread from the
 * inbox, and answers the same shape. Every call is a `runtime.read` or a `runtime.plan` plus `runtime.commit`, so the
 * action inherits the plugin's policy, recipient rules, audit, and Google's own human approval.
 *
 * A preview also verifies the send through `runtime.plan`, so the service, the operation, every flag and the plugin's
 * recipient rules are checked before a person is asked to confirm, and the confirm sentence and parties are the plan's
 * plus the action's own. Both answers stay inside the action's declared output: at most 20 recipients, each at most 320
 * characters, and a 200-character subject.
 */

/** What a mail reply's preview and commit answer inside `output`. */
interface ReplyOutput {
  readonly threadId: string
  readonly subject: string
  readonly to: string[]
  readonly body: string
}

/** What an archive's preview and commit answer inside `output`. */
interface ArchiveOutput {
  readonly threadId: string
  readonly subject: string
  readonly from: string
  readonly url: string
}

/** What one action's answer adds beside the person-facing output. */
interface MailAnswer<T> {
  readonly output: T
  /** The declared source ids the change nudges. */
  readonly capabilities: readonly string[]
}

/** One action's preview answer, as a plan handler answers it. */
interface MailPreview<T> {
  readonly method: string
  readonly output: T
  readonly reaches?: { id: string }[]
  readonly changes: string[]
  readonly cost: string
  readonly trust: "untrusted"
  /** The private thread a commit re-reads; kept in the plan and never shown. */
  readonly mail: { readonly threadId: string; readonly messageId?: string; readonly account: string; readonly ownerId?: string }
}

/** The plugin's own plan shape, kept private between the preview and its commit. */
interface MailPlan {
  readonly threadId: string
  readonly messageId?: string
  readonly account: string
  readonly ownerId?: string
}

/** The most recipients one answer names, and the most characters each takes: the reply output's own bounds. */
const MAX_RECIPIENTS = MAX_REACHES
const RECIPIENT_MAX = REACH_ID_MAX

/** The plan a stored answer carries, checked; a plan from another action, thread or account is refused. */
function mailPlanOf(plan: unknown, method: string): MailPlan {
  const stored = recordOf(plan)
  if (stored["method"] !== method) {
    throw new GwsError("PLAN_INVALID", `the stored plan is not the preview ${method} answered`, {
      next: "Plan the action again, then commit the new planId.",
    })
  }
  const mail = recordOf(stored["mail"])
  const threadId = typeof mail["threadId"] === "string" ? mail["threadId"] : ""
  const account = typeof mail["account"] === "string" ? mail["account"] : ""
  if (threadId === "" || account === "") {
    throw new GwsError("PLAN_INVALID", "the stored plan carries no thread", { next: "Plan the action again, then commit the new planId." })
  }
  const rawMessageId = typeof mail["messageId"] === "string" ? mail["messageId"].trim() : ""
  const ownerId = typeof mail["ownerId"] === "string" && mail["ownerId"] !== "" ? mail["ownerId"] : undefined
  return {
    threadId,
    account,
    ...(rawMessageId === "" ? {} : { messageId: rawMessageId }),
    ...(ownerId === undefined ? {} : { ownerId }),
  }
}

async function currentOwnerId(
  runtime: Pick<Runtime, "read"> & Partial<Pick<Runtime, "ownerOf">>,
  account: string,
  ctx: CallContext,
): Promise<string | undefined> {
  if (runtime.ownerOf === undefined) return undefined
  const owner = await runtime.ownerOf(account, ctx)
  return owner?.id.startsWith("mailto:") ? owner.id : undefined
}

async function assertOwnerUnchanged(
  runtime: Pick<Runtime, "read"> & Partial<Pick<Runtime, "ownerOf">>,
  account: string,
  plannedOwnerId: string | undefined,
  ctx: CallContext,
): Promise<void> {
  if (plannedOwnerId === undefined || runtime.ownerOf === undefined) return
  const current = await currentOwnerId(runtime, account, ctx)
  if (current !== plannedOwnerId) {
    throw new GwsError("ACCOUNT_MISMATCH", `the signed-in owner of account '${account}' changed since this plan was made`, {
      next: "Plan the action again for the currently signed-in account.",
    })
  }
}

function assertReplannedOwner(account: string, planned: unknown, storedOwnerId: string | undefined): void {
  if (storedOwnerId === undefined) return
  const replannedOwnerId = recordOf((planned as { private?: unknown }).private)["ownerId"]
  if (replannedOwnerId !== storedOwnerId) {
    throw new GwsError("ACCOUNT_MISMATCH", `the signed-in owner of account '${account}' changed since this plan was made`, {
      next: "Plan the action again for the currently signed-in account.",
    })
  }
}

/** The answer a stored plan carries, checked as the shape the preview built and this action's own. */
function outputOf<T>(plan: unknown, method: string): T {
  const stored = recordOf(plan)
  const output = recordOf(stored["output"])
  const mail = recordOf(stored["mail"])
  const method2 = stored["method"]
  if (method2 !== method || output["threadId"] !== mail["threadId"] || Object.keys(output).length === 0) {
    throw new GwsError("PLAN_INVALID", "the stored plan carries no answer to repeat", { next: "Plan the action again, then commit the new planId." })
  }
  return output as unknown as T
}

/** The thread a Gmail answer carries, from a `get_thread` answer or one `search_threads` entry, for the requested id. */
function threadOf(value: unknown, threadId: string): ThreadFacts {
  const found = threadFacts(value)
  if (found === undefined || found.id === "") {
    throw new GwsError("GWS_UNAVAILABLE", `Gmail answered no readable thread for ${threadId}`, {
      next: "Check the thread id with the attention feed or a Gmail search, then try again.",
    })
  }
  if (found.id !== threadId) {
    throw new GwsError("GWS_UNAVAILABLE", `Gmail answered a different thread than ${threadId}`, {
      next: "Check the thread id with the attention feed or a Gmail search, then try again.",
    })
  }
  return found
}

function isSentMessage(message: { readonly labels: readonly string[] }): boolean {
  return message.labels.some((label) => label.toUpperCase() === "SENT")
}

function strictAddresses(value: unknown, threadId: string, header: string): string[] {
  const parsed = parseMailboxes(value)
  if (parsed.unresolved) {
    throw new GwsError("INPUT_INVALID", `the thread ${threadId} carries an unreadable ${header} header`, {
      next: "Open the thread in Gmail, or reply with a Gmail tool that names its recipients.",
    })
  }
  return parsed.mailboxes.map((mailbox) => mailbox.address)
}

function dedupeAddresses(addresses: readonly string[]): string[] {
  const seen = new Set<string>()
  const kept: string[] = []
  for (const address of addresses) {
    const key = address.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    kept.push(address)
  }
  return kept
}

function replyThreadOf(value: unknown, threadId: string): { readonly id: string; readonly messages: readonly ReplyMessageFacts[]; readonly newest: ReplyMessageFacts } {
  const found = replyThreadFacts(value)
  if (found === undefined || found.id === "") {
    throw new GwsError("GWS_UNAVAILABLE", `Gmail answered no readable thread for ${threadId}`, {
      next: "Check the thread id with the attention feed or a Gmail search, then try again.",
    })
  }
  if (found.id !== threadId) {
    throw new GwsError("GWS_UNAVAILABLE", `Gmail answered a different thread than ${threadId}`, {
      next: "Check the thread id with the attention feed or a Gmail search, then try again.",
    })
  }
  return found
}

/** `gws.mail.reply`: preview one reply to a thread, then send exactly it. */
export function replyMail(runtime: Pick<Runtime, "read" | "plan" | "commit"> & Partial<Pick<Runtime, "ownerOf">>) {
  return {
    async plan(account: string, input: { threadId: string; body: string; replyAll?: boolean }, ctx: CallContext): Promise<MailPreview<ReplyOutput>> {
      const thread = replyThreadOf(await readData({ runtime, account, operation: "gmail.get_thread", input: { threadId: input.threadId, messageFormat: "metadata" }, ctx }), input.threadId)
      const byNewest = [...thread.messages].sort((left, right) => right.time - left.time)
      // Derive own addresses from every SENT message on the thread so multiple send-as aliases are excluded.
      // When a thread carries no SENT message, the account's own address is not available here.
      const ownAddresses = new Set<string>()
      if (input.replyAll === true) {
        for (const message of byNewest) {
          if (!isSentMessage(message)) continue
          if (message.secretKinds !== undefined) {
            throw new GwsError("INPUT_INVALID", `the thread ${input.threadId} cannot run reply-all because a sent message was withheld by secret screening`, {
              next: "Open the thread in Gmail, or send a single-recipient reply instead.",
            })
          }
          const parsedFrom = parseMailboxes(message.from)
          if (parsedFrom.unresolved || parsedFrom.mailboxes.length === 0) {
            throw new GwsError("INPUT_INVALID", `the thread ${input.threadId} cannot run reply-all because a sent message carries a missing or unreadable From header`, {
              next: "Open the thread in Gmail, or send a single-recipient reply instead.",
            })
          }
          for (const mailbox of parsedFrom.mailboxes) ownAddresses.add(mailbox.address.toLowerCase())
        }
      }
      const isDraftMessage = (message: { readonly labels: readonly string[] }) => message.labels.some((label) => label.toUpperCase() === "DRAFT")
      const nonDraft = byNewest.filter((msg) => !isDraftMessage(msg))
      if (nonDraft.length === 0) {
        throw new GwsError("INPUT_INVALID", `the thread ${input.threadId} contains only draft messages and cannot be replied to`, {
          next: "Open the draft in Gmail instead of replying to it.",
        })
      }
      const newest = nonDraft[0]!
      const target = isSentMessage(newest) ? (nonDraft.find((msg) => !isSentMessage(msg)) ?? newest) : newest
      if (target.secretKinds !== undefined) {
        throw new GwsError("INPUT_INVALID", `the message being answered in thread ${input.threadId} was withheld by secret screening`, {
          next: "Open the thread in Gmail and reply there without copying secrets.",
        })
      }
      const targetIsSent = isSentMessage(target)
      const toList = targetIsSent || input.replyAll === true ? strictAddresses(target.to, input.threadId, "To") : []
      const primary = dedupeAddresses(targetIsSent ? toList : strictAddresses(target.from, input.threadId, "From"))
      const to =
        input.replyAll === true
          ? dedupeAddresses([...primary, ...toList, ...strictAddresses(target.cc, input.threadId, "Cc")]).filter(
              (addr) => !ownAddresses.has(addr.toLowerCase()),
            )
          : primary
      if (to.length === 0) {
        const missing = targetIsSent || input.replyAll === true ? "recipient" : "sender"
        throw new GwsError("INPUT_INVALID", `the thread ${input.threadId} names no ${missing} to reply to`, {
          next: "Open the thread in Gmail, or reply with a Gmail tool that names its recipients.",
        })
      }
      if (to.length > MAX_RECIPIENTS || to.some((address) => address.length > RECIPIENT_MAX)) {
        throw new GwsError("INPUT_INVALID", `the thread ${input.threadId} names more recipients than one reply preview can show exactly`, {
          next: "Use a Gmail tool that names its recipients, or ask the sender to split the thread.",
        })
      }
      // A reply answers one message (`target`), and the commit sends it by that message's id and subject.
      const messageId = typeof target.id === "string" ? target.id.trim() : ""
      if (messageId === "") {
        throw new GwsError("INPUT_INVALID", `the thread ${input.threadId} carries no readable message id to reply to`, {
          next: "Open the thread in Gmail and reply there, or read it again once Gmail answers its messages' ids.",
        })
      }
      const subject = replySubject(target.subject)
      const output: ReplyOutput = { threadId: input.threadId, subject, to, body: input.body }
      const ownerId = await currentOwnerId(runtime, account, ctx)
      // The preview checks the send through a plan, so policy, recipient rules and the flags decide before a person is
      // asked to confirm; the plan is discarded, and the commit plans again from the answer it stored.
      const planned = await runtime.plan(account, "send", { operation: "gmail.reply", input: { messageId, body: input.body, to } }, ctx)
      const answer: MailPreview<ReplyOutput> = {
        method: "reply_mail",
        output,
        reaches: reachesOf(planned.reaches ?? [], to.map((id) => ({ id }))),
        changes: [
          changeOf(`Send a reply to ${to.length === 1 ? "1 person" : `${to.length} people`} in the thread "${subject}".`),
          // The reply preview returns the full unredacted `output.body`.
          ...planned.changes.map((line) => changeOf(line.replace("; full text redacted in output): ", "; full text in output): "))),
        ]
          .filter((sentence): sentence is string => sentence !== undefined)
          .slice(0, MAX_CHANGES),
        cost: planned.cost,
        trust: "untrusted",
        mail: { threadId: input.threadId, account, messageId, ...(ownerId === undefined ? {} : { ownerId }) },
      }
      // The body travels inside the plan, so a large multi-byte reply is refused here rather than crashing the
      // register's plan store after a person has already been shown a confirm.
      assertPlanBudget(answer, "plan_reply_mail")
      return answer
    },
    async commit(account: string, plan: unknown, ctx: CallContext, reference?: string): Promise<MailAnswer<ReplyOutput>> {
      let dispatched = false
      try {
        const stored = mailPlanOf(plan, "reply_mail")
        if (stored.account !== account) {
          throw new GwsError("PLAN_INVALID", `the stored plan was made for account '${stored.account}', not '${account}'`, {
            next: "Plan the reply again for this account, then commit the new planId.",
          })
        }
        await assertOwnerUnchanged(runtime, account, stored.ownerId, ctx)
        const output = outputOf<ReplyOutput>(plan, "reply_mail")
        if (typeof output.subject !== "string" || typeof output.body !== "string" || !Array.isArray(output.to) || output.to.length === 0) {
          throw new GwsError("PLAN_INVALID", "the stored plan carries no reply to send", { next: "Plan the reply again, then commit the new planId." })
        }
        const messageId = stored.messageId
        if (messageId === undefined || messageId === "") {
          throw new GwsError("PLAN_INVALID", "the stored plan names no message to reply to", { next: "Plan the reply again, then commit the new planId." })
        }
        const planned = await runtime.plan(account, "send", { operation: "gmail.reply", input: { messageId, body: output.body, to: output.to } }, ctx)
        assertReplannedOwner(account, planned, stored.ownerId)
        dispatched = true
        await runtime.commit(account, "send", planned, ctx, reference === undefined ? {} : { reference })
        return { output, capabilities: ["gws.gmail"] }
      } catch (error) {
        throw dispatched ? error : markNothingWritten(error)
      }
    },
  }
}

/** `gws.mail.archive`: preview one thread leaving the inbox, then remove exactly it. */
export function archiveMail(runtime: Pick<Runtime, "read" | "plan" | "commit"> & Partial<Pick<Runtime, "ownerOf">>) {
  return {
    async plan(account: string, input: { threadId: string }, ctx: CallContext): Promise<MailPreview<ArchiveOutput>> {
      const thread = threadOf(await readData({ runtime, account, operation: "gmail.get_thread", input: { threadId: input.threadId, messageFormat: "metadata" }, ctx }), input.threadId)
      const output: ArchiveOutput = {
        threadId: input.threadId,
        subject: clip(thread.newest.subject, REPLY_SUBJECT_MAX) ?? NO_SUBJECT,
        from: senderOf(thread.newest.from) ?? "(unknown sender)",
        url: threadUrl(input.threadId),
      }
      const ownerId = await currentOwnerId(runtime, account, ctx)
      // The preview checks the change through a plan, so policy and the flags decide before a person is asked to confirm.
      const planned = await runtime.plan(account, "write", { operation: "gmail.unlabel_thread", input: { threadId: input.threadId, labelIds: ["INBOX"] } }, ctx)
      const answer: MailPreview<ArchiveOutput> = {
        method: "archive_mail",
        output,
        changes: [changeOf(`Remove the thread "${output.subject}" from the inbox.`), ...planned.changes.map(changeOf)].filter((sentence): sentence is string => sentence !== undefined).slice(0, MAX_CHANGES),
        cost: planned.cost,
        trust: "untrusted",
        mail: { threadId: input.threadId, account, ...(ownerId === undefined ? {} : { ownerId }) },
      }
      assertPlanBudget(answer, "plan_archive_mail")
      return answer
    },
    async commit(account: string, plan: unknown, ctx: CallContext, reference?: string): Promise<MailAnswer<ArchiveOutput>> {
      let dispatched = false
      try {
        const stored = mailPlanOf(plan, "archive_mail")
        if (stored.account !== account) {
          throw new GwsError("PLAN_INVALID", `the stored plan was made for account '${stored.account}', not '${account}'`, {
            next: "Plan the archive again for this account, then commit the new planId.",
          })
        }
        await assertOwnerUnchanged(runtime, account, stored.ownerId, ctx)
        const output = outputOf<ArchiveOutput>(plan, "archive_mail")
        if (typeof output.subject !== "string" || typeof output.from !== "string" || typeof output.url !== "string") {
          throw new GwsError("PLAN_INVALID", "the stored plan carries no thread to archive", { next: "Plan the archive again, then commit the new planId." })
        }
        const planned = await runtime.plan(account, "write", { operation: "gmail.unlabel_thread", input: { threadId: stored.threadId, labelIds: ["INBOX"] } }, ctx)
        assertReplannedOwner(account, planned, stored.ownerId)
        dispatched = true
        await runtime.commit(account, "write", planned, ctx, reference === undefined ? {} : { reference })
        return { output, capabilities: ["gws.gmail"] }
      } catch (error) {
        throw dispatched ? error : markNothingWritten(error)
      }
    },
  }
}
