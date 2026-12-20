import type { HandlerTable } from "@we-the-rebel-alliance/plugin-contract/register"
import { createAccountTelemetry } from "@we-the-rebel-alliance/plugin-contract/accounts"
import type { Manifest } from "@we-the-rebel-alliance/plugin-contract/manifest"
import { COMMIT_CATEGORIES, type CommitCategory } from "../provider/domain/types.js"
import type { Runtime } from "../provider/index.js"
import { accountsListHandler } from "./accounts-list.js"
import { catalogHandler } from "./catalog.js"
import { commitHandler } from "./commit.js"
import { planHandler } from "./plan.js"
import { probeHandler } from "./probe.js"
import { readHandler } from "./read.js"
import { planRevokeHandler, revokeHandler } from "./revoke.js"
import { schemaHandler } from "./schema.js"
import { statusHandler } from "./status.js"
import type { StatusState } from "./state.js"

export type { StatusState } from "./state.js"

const CATEGORIES: readonly CommitCategory[] = COMMIT_CATEGORIES

/** The one handler table the contract's `register` wires through every door. */
export function createHandlers(input: {
  readonly runtime: Runtime
  readonly manifest: Manifest
  readonly version: string
  readonly state: StatusState
  readonly revokeAccount?: (alias: string, signal?: AbortSignal) => Promise<void>
}): HandlerTable {
  const { runtime, manifest, version, state, revokeAccount } = input
  const accountTelemetry = createAccountTelemetry(manifest, { version })
  return {
    status: statusHandler({
      manifest,
      version,
      state,
      runtimeStatus: (sessionID) => runtime.status(undefined, sessionID),
      accountTelemetry,
    }),
    accounts_list: accountsListHandler({ title: manifest.plugin.title, runtimeStatus: () => runtime.status() }),
    catalog: catalogHandler(runtime),
    schema: schemaHandler(runtime),
    read: readHandler(runtime),
    probe: probeHandler(runtime),
    ...Object.fromEntries(CATEGORIES.map((category) => [`plan_${category}`, planHandler(runtime, category)])),
    plan_revoke: planRevokeHandler(),
    ...Object.fromEntries(CATEGORIES.map((category) => [`commit_${category}`, commitHandler(runtime, category)])),
    commit_revoke: revokeHandler(revokeAccount),
  } as HandlerTable
}
