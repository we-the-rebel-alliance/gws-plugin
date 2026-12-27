import {
  ACCOUNTS_ADD_SCHEMA,
  ACCOUNTS_REMOVE_SCHEMA,
  type DynamicAccountAddInput,
  type DynamicAccountAddOutput,
  type DynamicAccountRemoveInput,
  type DynamicAccountRemoveOutput,
} from "@we-the-rebel-alliance/plugin-contract/accounts"
import type { MethodHandler } from "@we-the-rebel-alliance/plugin-contract/register"
import { GwsError } from "../provider/errors.js"
import { throwRefusal } from "./errors.js"
import { ACCOUNTS_ADD_OUTPUT, ACCOUNTS_REMOVE_OUTPUT } from "./schemas.js"

/** `accounts_add`: add a dynamic Google Workspace account alias live with no restart. */
export function accountsAddHandler(add?: (input?: DynamicAccountAddInput) => Promise<DynamicAccountAddOutput>): MethodHandler {
  return {
    description:
      "Add a Google Workspace account alias dynamically without restarting OpenCode. Inputs: optional alias (never default), profile, label and ownerId. Always asks for confirmation. Not Slack, Notion, Telegram or Wispr Flow.",
    input: ACCOUNTS_ADD_SCHEMA,
    output: ACCOUNTS_ADD_OUTPUT,
    async run(input) {
      try {
        if (add === undefined) {
          throw new GwsError("UNSUPPORTED", "dynamic accounts are not enabled in this runtime", {
            next: "Configure accounts under options.accounts in opencode.json and reload.",
          })
        }
        return await add(input as DynamicAccountAddInput)
      } catch (error) {
        return throwRefusal(error, "accounts_add")
      }
    },
  }
}

/** `accounts_remove`: remove one dynamic Google Workspace account alias without touching siblings. */
export function accountsRemoveHandler(remove?: (input: DynamicAccountRemoveInput) => Promise<DynamicAccountRemoveOutput>): MethodHandler {
  return {
    description:
      "Remove one dynamically added Google Workspace account alias without affecting sibling accounts. Inputs: alias. Always asks for confirmation. Not Slack, Notion, Telegram or Wispr Flow.",
    input: ACCOUNTS_REMOVE_SCHEMA,
    output: ACCOUNTS_REMOVE_OUTPUT,
    async run(input) {
      try {
        if (remove === undefined) {
          throw new GwsError("UNSUPPORTED", "dynamic accounts are not enabled in this runtime", {
            next: "Remove static accounts from options.accounts in opencode.json and reload.",
          })
        }
        return await remove(input as unknown as DynamicAccountRemoveInput)
      } catch (error) {
        return throwRefusal(error, "accounts_remove")
      }
    },
  }
}
