import { accountLabel } from "@we-the-rebel-alliance/plugin-contract/accounts"
import { TRUST } from "@we-the-rebel-alliance/plugin-contract/events"
import type { MethodHandler } from "@we-the-rebel-alliance/plugin-contract/register"
import type { RuntimeStatus } from "../provider/accounts.js"
import { ACCOUNTS_LIST_OUTPUT, EMPTY_INPUT } from "./schemas.js"

/** `accounts_list`: every signed-in Google Workspace account alias with its email and granted scopes. */
export function accountsListHandler(input: { readonly title: string; readonly runtimeStatus: (sessionID?: string) => Promise<RuntimeStatus> }): MethodHandler {
  return {
    description:
      "List connected Google Workspace account aliases with email, name, granted scopes and active state. Inputs: none. Use for GWS accounts, not Slack, Notion, Telegram or Wispr Flow.",
    input: EMPTY_INPUT,
    output: ACCOUNTS_LIST_OUTPUT,
    async run(_input, call) {
      const status = await input.runtimeStatus(call.sessionID)
      const accounts = status.accounts
        .filter((account) => account.connected && account.needsAuth !== true)
        .map((account) => ({
          account: account.alias,
          ...(account.email === undefined ? {} : { email: account.email }),
          name: accountLabel(input.title, account.alias),
          scopes: [...(account.grantedScopes ?? [])],
          active: true,
        }))
      return { accounts, trust: TRUST }
    },
  }
}
