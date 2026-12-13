import type { MethodCall, MethodHandler } from "@we-the-rebel-alliance/plugin-contract/register"
import type { CallContext } from "../provider/accounts.js"
import type { Runtime } from "../provider/index.js"
import { archiveMail, replyMail } from "../provider/mail.js"
import { throwRefusal } from "./errors.js"
import { COMMIT_INPUT, MAIL_ARCHIVE_INPUT, MAIL_ARCHIVE_OUTPUT, MAIL_REPLY_INPUT, MAIL_REPLY_OUTPUT, PLAN_OUTPUT, actionCommitOutput } from "./schemas.js"

/** A handler's call as the runtime's context: the session, the agent, cancellation and the RPC audit mark. */
function context(call: MethodCall): CallContext {
  return {
    sessionId: call.sessionID,
    agentId: call.agent,
    signal: call.signal,
    progress: (update) => void call.progress(update as unknown as Record<string, unknown>),
    ...(call.door === "rpc" ? { caller: "rpc" as const } : {}),
    traceparent: call.traceparent,
    ...(call.tracestate === undefined ? {} : { tracestate: call.tracestate }),
  }
}

/** Nudge every declared source a commit changed. */
async function emitChanged(call: MethodCall, capabilities: readonly string[]): Promise<void> {
  for (const capability of capabilities) await call.bus.emit("changed", { capability, account: call.account, reason: "write" })
}

/**
 * `plan_reply_mail` and `reply_mail`: the preview and commit behind `gws.mail.reply`. The preview reads the thread,
 * plans the reply through the plugin's own pipeline and answers the recipients, the subject and the person's text;
 * the commit spends that plan and answers the same shape.
 */
export function planReplyMailHandler(runtime: Runtime): MethodHandler {
  const reply = replyMail(runtime)
  return {
    description:
      "Preview gws.mail.reply for one Gmail thread: the recipients, the subject and the person's text. It writes nothing. " +
      "The commit, reply_mail, takes only the planId. The action route calls this pair; agents reply with Google's Gmail MCP tools.",
    input: MAIL_REPLY_INPUT,
    output: PLAN_OUTPUT,
    async run(input, call) {
      try {
        return await reply.plan(call.account, { threadId: String(input["threadId"]), body: String(input["body"]) }, context(call))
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
      "Commit a gws.mail.reply plan: send the reply its preview showed to the thread it named. Pass only the planId " +
      "plan_reply_mail answered. The action route calls this pair; agents reply with Google's Gmail MCP tools.",
    input: COMMIT_INPUT,
    output: actionCommitOutput(MAIL_REPLY_OUTPUT),
    async run(_input, call) {
      try {
        const answer = await reply.commit(call.plan, context(call))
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
      "Preview gws.mail.archive for one Gmail thread: its subject, its sender and its permalink, and the inbox it leaves. " +
      "It writes nothing. The commit, archive_mail, takes only the planId. The action route calls this pair; agents archive with Google's Gmail MCP tools.",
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
      "Commit a gws.mail.archive plan: remove the thread its preview named from the inbox. Pass only the planId " +
      "plan_archive_mail answered. The action route calls this pair; agents archive with Google's Gmail MCP tools.",
    input: COMMIT_INPUT,
    output: actionCommitOutput(MAIL_ARCHIVE_OUTPUT),
    async run(_input, call) {
      try {
        const answer = await archive.commit(call.plan, context(call))
        await emitChanged(call, answer.capabilities)
        return { output: answer.output, trust: "untrusted" }
      } catch (error) {
        return throwRefusal(error, "archive_mail")
      }
    },
  }
}
