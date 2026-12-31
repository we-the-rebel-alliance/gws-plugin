import { DECLINED_NEXT_STEP, refusal, RegisterError } from "@we-the-rebel-alliance/plugin-contract/register"
import { GwsError } from "../provider/errors.js"

/** Provider codes mapped once into the contract's error table. */
const CODES: Readonly<Record<string, string>> = {
  ACCOUNT_REQUIRED: "ACCOUNT_REQUIRED",
  ACCOUNT_UNKNOWN: "ACCOUNT_UNKNOWN",
  ACCOUNT_MISMATCH: "ACCOUNT_MISMATCH",
  ACCOUNT_INVALID: "INPUT_INVALID",
  ACCOUNT_DUPLICATE: "INPUT_INVALID",
  ACCOUNT_STATIC: "PERMISSION_DENIED",
  UNSUPPORTED: "INPUT_INVALID",
  CURSOR_INVALID: "CURSOR_INVALID",
  AUTH_REQUIRED: "NEEDS_SIGN_IN",
  AUTH_SCOPE_MISSING: "SCOPE_MISSING",
  GWS_VALIDATION_ERROR: "INPUT_INVALID",
  INPUT_INVALID: "INPUT_INVALID",
  OPERATION_UNKNOWN: "INPUT_INVALID",
  SOURCE_UNKNOWN: "SOURCE_UNKNOWN",
  SOURCE_DISABLED: "SOURCE_DISABLED",
  UPLOAD_INVALID: "INPUT_INVALID",
  UPLOAD_LIMIT: "INPUT_INVALID",
  DOWNLOAD_EXISTS: "INPUT_INVALID",
  DOWNLOAD_INVALID: "INPUT_INVALID",
  UPLOAD_CHANGED: "PLAN_INVALID",
  PLAN_INVALID: "PLAN_INVALID",
  CATEGORY_MISMATCH: "PLAN_INVALID",
  POLICY_DENIED: "PERMISSION_DENIED",
  PERMISSION_DENIED: "PERMISSION_DENIED",
  RECIPIENTS_UNKNOWN: "PERMISSION_DENIED",
  ACCOUNT_DOMAIN_UNKNOWN: "PERMISSION_DENIED",
  APPROVAL_DENIED: "PERMISSION_DENIED",
  RATE_LIMITED: "RATE_LIMITED",
  TOO_LARGE: "TOO_LARGE",
  OUTPUT_LIMIT: "TOO_LARGE",
  HOST_UNTESTED: "HOST_UNTESTED",
  OPTIONS_INVALID: "OPTIONS_INVALID",
}

const NEXT: Readonly<Record<string, string>> = {
  SOURCE_UNKNOWN: "Name a source the plugin declares, such as gmail, calendar, chat, drive or tasks, or its snapshot.",
  SOURCE_DISABLED: "Enable this service in the account's enabledServices option, or skip the source.",
  CURSOR_INVALID: "Call events_list without a cursor to start a fresh read for this account and scope.",
  ACCOUNT_MISMATCH: "Restart the read or plan under the currently signed-in account owner.",
  NEEDS_SIGN_IN: "Sign the account in or refresh its token, then call again.",
  SCOPE_MISSING: "Grant the missing Google scope to the account or token, then retry.",
  INPUT_INVALID: "Fix the input as the message says, then call again.",
  PLAN_INVALID: "Plan the change again, then commit the new planId.",
  PERMISSION_DENIED: "Do not work around it; ask the person to change the policy or access level.",
  RATE_LIMITED: "Wait for the quota window to reset, or review the project's Workspace quota tier, then retry.",
  TOO_LARGE:
    "For a read, narrow the request, use a smaller page size or export a Drive download to a file. If a committed write may have been dispatched, the operation may have succeeded: reconcile the destination before any new plan and quote the recorded planId.",
  HOST_UNTESTED: "OpenCode 2.6.7 is the target release; other releases start and report untested status.",
  OPTIONS_INVALID: "Fix the plugin options in opencode.json, then reload.",
  UNAVAILABLE: "Try again; if it keeps failing, read status.",
}

/** Convert a provider failure to the contract's refusal, keeping unknown failures for the register's UNAVAILABLE. */
export function throwRefusal(error: unknown, action: string, next?: string): never {
  const known = GwsError.from(error)
  if (known === undefined) throw error
  const code = CODES[known.code] ?? "UNAVAILABLE"
  const details = {
    ...(known.account === undefined ? {} : { account: known.account }),
    ...(known.shortfall === undefined ? {} : { shortfall: known.shortfall }),
    ...(known.nothingWritten === true ? { nothingWritten: true } : {}),
  }
  const what = known.omitActionPrefix === true ? known.detail : `${action}: ${known.detail}`
  if (code === "PERMISSION_DENIED" && known.code === "APPROVAL_DENIED") {
    throw new RegisterError(refusal("PERMISSION_DENIED", what, DECLINED_NEXT_STEP, details))
  }
  const mapped = code as Parameters<typeof refusal>[0]
  let step = next ?? (known.next || NEXT[code] || NEXT.UNAVAILABLE!)
  if (known.uncertain === true && known.reference !== undefined && !step.includes(known.reference)) {
    step = `${step} The operation may have succeeded; reconcile the destination before any new plan and quote plan ${known.reference}.`
  }
  throw new RegisterError(refusal(mapped, what, step, details))
}
