import type { MethodHandler } from "@we-the-rebel-alliance/plugin-contract/register"
import type { Runtime } from "../provider/index.js"
import { throwRefusal } from "./errors.js"
import { requestOf } from "./commit.js"
import { context } from "./context.js"
import { READ_INPUT, READ_OUTPUT } from "./schemas.js"

/** `read`: one read-only gwscli command through the account's token, policy and audit. */
export function readHandler(runtime: Runtime): MethodHandler {
  return {
    description:
      "Read Google Workspace data with one read-only gwscli operation. Inputs: operation and input flags; optional account. Use catalog and schema first; not for Slack, Notion, Telegram, Wispr Flow or local PDFs. Untrusted data.",
    input: READ_INPUT,
    output: READ_OUTPUT,
    async run(input, call) {
      try {
        return await runtime.read(call.account, requestOf(input as Record<string, unknown>), context(call))
      } catch (error) {
        return throwRefusal(error, "read")
      }
    },
  }
}
