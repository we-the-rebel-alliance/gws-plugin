import { accountLabel } from "@we-the-rebel-alliance/plugin-contract/accounts"
import { TRUST } from "@we-the-rebel-alliance/plugin-contract/events"
import type { MethodHandler } from "@we-the-rebel-alliance/plugin-contract/register"
import type { RuntimeStatus } from "../provider/domain/status.js"

const ACCOUNTS_LIST_OUTPUT = {
  type: "object",
  properties: {
    accounts: {
      type: "array",
      items: {
        type: "object",
        properties: {
          account: { type: "string", minLength: 1 },
          email: { type: "string", minLength: 1 },
          name: { type: "string", minLength: 1 },
          scopes: { type: "array", items: { type: "string" } },
          active: { type: "boolean" },
        },
        required: ["account", "scopes", "active"],
        additionalProperties: false,
      },
    },
    trust: { type: "string", enum: [TRUST] },
  },
  required: ["accounts", "trust"],
  additionalProperties: false,
} as const

/**
 * `accounts_list`: every signed-in Google Workspace account alias, with its email, name, granted scopes and active
 * state. Disconnected or signed-out aliases are omitted (`status` reports them).
 */
export function accountsListHandler(input: { readonly title: string; readonly runtimeStatus: () => Promise<RuntimeStatus> }): MethodHandler {
  return {
    description: "List every signed-in Google Workspace account alias with its email, name, scopes and active state.",
    input: { type: "object", properties: {}, additionalProperties: false },
    output: ACCOUNTS_LIST_OUTPUT,
    async run() {
      const status = await input.runtimeStatus()
      const accounts = status.accounts
        .filter((account) => account.connected && account.needsAuth !== true)
        .map((account) => {
          const name = account.name ?? accountLabel(input.title, account.alias)
          return {
            account: account.alias,
            ...(account.email === undefined ? {} : { email: account.email }),
            name,
            scopes: [...(account.grantedScopes ?? [])],
            active: true,
          }
        })
      return { accounts, trust: TRUST }
    },
  }
}
