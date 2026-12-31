import type { MethodCall, MethodHandler } from "@we-the-rebel-alliance/plugin-contract/register"
import type { Runtime } from "../provider/index.js"
import { archiveMail, replyMail } from "../provider/mail.js"
import { context } from "./context.js"
import { throwRefusal } from "./errors.js"
import { COMMIT_INPUT, MAIL_ARCHIVE_INPUT, MAIL_ARCHIVE_OUTPUT, MAIL_REPLY_INPUT, MAIL_REPLY_OUTPUT, PLAN_OUTPUT, actionCommitOutput } from "./schemas.js"

/** Nudge every declared source a commit changed. */
async function emitChanged(call: MethodCall, capabilities: readonly string[]): Promise<void> {
  for (const capability of capabilities) await call.bus.emit("changed", { capability, account: call.account, reason: "write" })
}

/**
 * `plan_reply_mail` and `reply_mail`: the preview and commit behind `gws.mail.reply`. The preview reads the thread and
 * answers the recipients, the subject and the person's text; the commit sends that plan and answers the same shape.
 */
export function planReplyMailHandler(runtime: Runtime): MethodHandler {
  const reply = replyMail(runtime)
  return {
    description:
      "Preview one Gmail reply to a thread: recipients, subject and reply text; reads the thread and writes nothing. Inputs: threadId, body; optional replyAll and account. Show preview, then reply_mail with planId. Not Slack, Notion, Telegram or Wispr Flow.",
    input: MAIL_REPLY_INPUT,
    output: PLAN_OUTPUT,
    async run(input, call) {
      try {
        return await reply.plan(
          call.account,
          {
            threadId: String(input["threadId"]),
            body: String(input["body"]),
            ...(input["replyAll"] === undefined ? {} : { replyAll: input["replyAll"] === true }),
          },
          context(call),
        )
      } catch (error) {
        return throwRefusal(error, "plan_reply_mail")
      }
    },
  }
}

export function replyMailHandler(runtime: Runtime): MethodHandler {
  const reply = replyMail(runtime)
  return {
    description:
      "Commit a reply_mail plan: send the Gmail reply exactly as previewed to the thread it named. Inputs: planId only; account comes from the plan. Use for Gmail replies, not Slack, Notion, Telegram or Wispr Flow.",
    input: COMMIT_INPUT,
    output: actionCommitOutput(MAIL_REPLY_OUTPUT),
    async run(input, call) {
      try {
        const reference = typeof input["planId"] === "string" ? input["planId"] : undefined
        const answer = await reply.commit(call.account, call.plan, context(call), reference)
        await emitChanged(call, answer.capabilities)
        return { output: answer.output, trust: "untrusted" }
      } catch (error) {
        return throwRefusal(error, "reply_mail")
      }
    },
  }
}

/**
 * `plan_archive_mail` and `archive_mail`: the preview and commit behind `gws.mail.archive`. The preview names the
 * thread, its subject, its sender and its permalink; the commit removes it from the inbox and answers the same shape.
 */
export function planArchiveMailHandler(runtime: Runtime): MethodHandler {
  const archive = archiveMail(runtime)
  return {
    description:
      "Preview removing one Gmail thread from the inbox: subject, sender, permalink and inbox change; writes nothing. Inputs: threadId; optional account. Show preview, then archive_mail with planId. Not Slack, Notion, Telegram or Wispr Flow.",
    input: MAIL_ARCHIVE_INPUT,
    output: PLAN_OUTPUT,
    async run(input, call) {
      try {
        return await archive.plan(call.account, { threadId: String(input["threadId"]) }, context(call))
      } catch (error) {
        return throwRefusal(error, "plan_archive_mail")
      }
    },
  }
}

export function archiveMailHandler(runtime: Runtime): MethodHandler {
  const archive = archiveMail(runtime)
  return {
    description:
      "Commit an archive_mail plan: remove the Gmail thread its preview named from the inbox. Inputs: planId only; account comes from the plan. Use for Gmail inbox changes, not Slack, Notion, Telegram or Wispr Flow.",
    input: COMMIT_INPUT,
    output: actionCommitOutput(MAIL_ARCHIVE_OUTPUT),
    async run(input, call) {
      try {
        const reference = typeof input["planId"] === "string" ? input["planId"] : undefined
        const answer = await archive.commit(call.account, call.plan, context(call), reference)
        await emitChanged(call, answer.capabilities)
        return { output: answer.output, trust: "untrusted" }
      } catch (error) {
        return throwRefusal(error, "archive_mail")
      }
    },
  }
}
