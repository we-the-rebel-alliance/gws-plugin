import type { HandlerTable } from "@we-the-rebel-alliance/plugin-contract/register"
import { createAccountTelemetry } from "@we-the-rebel-alliance/plugin-contract/accounts"
import type { Manifest } from "@we-the-rebel-alliance/plugin-contract/manifest"
import { COMMIT_CATEGORIES, type CommitCategory } from "../provider/domain/types.js"
import type { Runtime } from "../provider/index.js"
import { accountsListHandler } from "./accounts-list.js"
import { typedActionHandlers } from "./actions.js"
import { catalogHandler } from "./catalog.js"
import { commitHandler, planHandler } from "./commit.js"
import { eventsListHandler } from "./events-list.js"
import { archiveMailHandler, planArchiveMailHandler, planReplyMailHandler, replyMailHandler } from "./mail.js"
import { probeHandler } from "./probe.js"
import { readHandler } from "./read.js"
import { planRevokeHandler, revokeHandler } from "./revoke.js"
import { schemaHandler } from "./schema.js"
import { calendarTodayHandler, gmailAttentionHandler, imagesReadHandler, tasksListHandler } from "./snapshots.js"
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
    accounts_list: accountsListHandler({ title: manifest.plugin.title, runtimeStatus: (sessionID) => runtime.status(undefined, sessionID) }),
    catalog: catalogHandler(runtime),
    schema: schemaHandler(runtime),
    read: readHandler(runtime),
    probe: probeHandler(runtime),
    events_list: eventsListHandler(runtime),
    gmail_attention: gmailAttentionHandler(runtime),
    calendar_today: calendarTodayHandler(runtime),
    images_read: imagesReadHandler(runtime),
    tasks_list: tasksListHandler(runtime),
    ...Object.fromEntries(CATEGORIES.map((category) => [`plan_${category}`, planHandler(runtime, category)])),
    ...Object.fromEntries(CATEGORIES.map((category) => [`commit_${category}`, commitHandler(runtime, category)])),
    plan_reply_mail: planReplyMailHandler(runtime),
    reply_mail: replyMailHandler(runtime),
    plan_archive_mail: planArchiveMailHandler(runtime),
    archive_mail: archiveMailHandler(runtime),
    ...typedActionHandlers(runtime),
    plan_revoke: planRevokeHandler(),
    commit_revoke: revokeHandler(revokeAccount),
  } as HandlerTable
}
