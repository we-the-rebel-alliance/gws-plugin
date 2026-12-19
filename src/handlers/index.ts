import type { HandlerTable } from "@we-the-rebel-alliance/plugin-contract/register"
import { createAccountTelemetry } from "@we-the-rebel-alliance/plugin-contract/accounts"
import type { Manifest } from "@we-the-rebel-alliance/plugin-contract/manifest"
import type { CommitCategory } from "../provider/domain/types.js"
import type { Runtime } from "../provider/index.js"
import { accountsListHandler } from "./accounts-list.js"
import { calendarTodayHandler } from "./calendar-today.js"
import { catalogHandler } from "./catalog.js"
import { commitHandler } from "./commit.js"
import { eventsListHandler } from "./events-list.js"
import { gmailAttentionHandler } from "./gmail-attention.js"
import { imagesReadHandler } from "./images-read.js"
import { archiveMailHandler, planArchiveMailHandler, planReplyMailHandler, replyMailHandler } from "./mail.js"
import { planHandler } from "./plan.js"
import { probeHandler } from "./probe.js"
import { readHandler } from "./read.js"
import { planRevokeHandler, revokeHandler } from "./revoke.js"
import { schemaHandler } from "./schema.js"
import { statusHandler } from "./status.js"
import type { StatusState } from "./state.js"

export type { StatusState } from "./state.js"
export { statusHandler } from "./status.js"

/** The six classes: one planning read and one commit tool each (LD-6). */
const CATEGORIES: readonly CommitCategory[] = ["write", "send", "share", "delete", "export", "admin"]

/** The one handler table the contract's `register` wires through every door. */
export function createHandlers(input: {
  readonly runtime: Runtime
  readonly manifest: Manifest
  readonly version: string
  readonly state: StatusState
  readonly revokeAccount?: (alias: string, signal?: AbortSignal) => Promise<void>
}): HandlerTable {
  const { runtime, manifest, version, state, revokeAccount } = input
  // One recorder for the plugin's life, so a state that has not changed writes nothing (contract §19).
  const accountTelemetry = createAccountTelemetry(manifest, { version })
  return {
    status: statusHandler({ manifest, version, state, config: runtime.config, accountTelemetry, runtimeStatus: (sessionID) => runtime.status(undefined, sessionID) }),
    accounts_list: accountsListHandler({ title: manifest.plugin.title, runtimeStatus: () => runtime.status() }),
    catalog: catalogHandler(runtime),
    schema: schemaHandler(runtime),
    read: readHandler(runtime),
    ...Object.fromEntries(CATEGORIES.map((category) => [`plan_${category}`, planHandler(runtime, category)])),
    plan_reply_mail: planReplyMailHandler(runtime),
    plan_archive_mail: planArchiveMailHandler(runtime),
    plan_revoke: planRevokeHandler(),
    events_list: eventsListHandler(runtime),
    calendar_today: calendarTodayHandler(runtime),
    gmail_attention: gmailAttentionHandler(runtime),
    images_read: imagesReadHandler(runtime),
    probe: probeHandler((sessionID) => runtime.status(undefined, sessionID)),
    ...Object.fromEntries(CATEGORIES.map((category) => [category, commitHandler(runtime, category)])),
    reply_mail: replyMailHandler(runtime),
    archive_mail: archiveMailHandler(runtime),
    revoke: revokeHandler(revokeAccount),
  } as HandlerTable
}
