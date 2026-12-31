import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Audit, defaultTelemetryPath } from "./audit.js"
import { GWS_VERSION } from "./domain/backend.js"
import type { CommitCategory, PluginConfig, RequestInput } from "./domain/types.js"
import { GwsError, cancelledError } from "./errors.js"
import { Lifecycle } from "./domain/lifecycle.js"
import { Accounts, type CallContext, type RuntimeOptions, type RuntimeStatus } from "./accounts.js"
import { Operations } from "./operations.js"
import { resolveBinary } from "./process/binary.js"
import { probeEnv } from "./process/env.js"
import { pluginPaths, type PluginPaths } from "./process/paths.js"
import { runProcess } from "./process/run.js"
import { createWorkDir, removeStaleWorkDirs } from "./process/workdir.js"
import { docRead } from "./sources/doc.js"
import { assertSourceEnabled, eventsRequest } from "./sources/event-sources.js"
import { clearCalendarListCache } from "./sources/calendar-events.js"
import { calendarToday } from "./sources/calendar.js"
import { gmailAttention } from "./sources/gmail-attention.js"
import { imagesRead } from "./sources/images.js"
import { peopleList } from "./sources/people.js"
import { tasksList } from "./sources/tasks.js"

/** How long the binary version probe may take. */
const PROBE_TIMEOUT_MS = 10_000

/**
 * The orchestrator: lifecycle, verified gwscli binary, work directory, audit retention, account tokens and operations.
 * It knows nothing about OpenCode; handlers adapt it to the contract.
 */
export class Runtime {
  readonly workDir: string
  readonly paths: PluginPaths
  readonly audit: Audit
  private resolved?: { readonly binary: string; readonly version: string }
  private resolving?: Promise<string>
  private visible?: ReadonlySet<string>
  private readonly lifetime = new Lifecycle()
  readonly accounts: Accounts
  private readonly operations: Operations
  private closing?: Promise<void>

  get signal(): AbortSignal {
    return this.lifetime.signal
  }

  assertActive(signal?: AbortSignal): void {
    this.lifetime.assert(signal)
  }

  wait<T>(start: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T> {
    return this.lifetime.wait(start, signal)
  }

  requireBinary(): string {
    if (this.resolved === undefined) {
      throw new GwsError("GWS_UNAVAILABLE", "gwscli has not been resolved for this call", {
        next: 'Run /gws-install, or set "binary.path" to an absolute path to the official gwscli 1.0.24.1047115588 executable.',
      })
    }
    return this.resolved.binary
  }

  get binary(): string {
    return this.resolved?.binary ?? ""
  }

  get version(): string {
    return this.resolved?.version ?? "unknown"
  }

  private downloadGate(): () => Promise<void> {
    if (this.config.access === "all") return async () => undefined
    const access = this.config.access
    return async () => {
      throw new GwsError("GWS_UNAVAILABLE", `gwscli is not installed yet, and automatic download is disabled at access "${access}"`, {
        next: 'Run /gws-install, which downloads and verifies it, or set "binary.path" to an absolute path to the official gwscli 1.0.24.1047115588 executable.',
      })
    }
  }

  /** Resolve and verify the binary for a call. Without `allowDownload`, status never downloads. */
  binaryFor(ctx: Pick<CallContext, "signal" | "mayDownload">, allowDownload = false): Promise<string> {
    if (this.resolved !== undefined) return Promise.resolve(this.resolved.binary)
    const mayDownload = allowDownload ? (ctx.mayDownload ?? this.downloadGate()) : ctx.mayDownload
    this.resolving ??= this.loadBinary({ signal: ctx.signal, ...(mayDownload === undefined ? {} : { mayDownload }) }).finally(() => {
      this.resolving = undefined
    })
    return this.resolving
  }

  /** Resolve and verify the binary for the person-typed /gws-install command with an explicit allow gate. */
  async install(signal?: AbortSignal): Promise<{ readonly path: string; readonly version: string }> {
    const composed = this.lifetime.compose(signal)
    return this.lifetime.track(async () => {
      this.assertActive(composed)
      const path = await this.binaryFor({ signal: composed, mayDownload: async () => undefined }, true)
      this.assertActive(composed)
      return { path, version: this.version }
    })
  }

  private async loadBinary(ctx: { signal?: AbortSignal; mayDownload?: () => Promise<void> }): Promise<string> {
    const binary = await resolveBinary(this.config, this.options.projectDirectory, {
      cacheRoot: this.paths.cacheDir,
      ...(ctx.mayDownload === undefined ? {} : { mayDownload: ctx.mayDownload }),
      ...(ctx.signal === undefined ? {} : { signal: ctx.signal }),
      ...(this.options.fetchImpl === undefined ? {} : { fetchImpl: this.options.fetchImpl }),
    })
    removeStaleWorkDirs()
    const probeDir = mkdtempSync(join(tmpdir(), "gwscli-probe-"))
    try {
      const probe = await runProcess({
        binary,
        argv: ["version"],
        cwd: probeDir,
        env: probeEnv(probeDir),
        timeoutMs: PROBE_TIMEOUT_MS,
        maxStdoutBytes: 64 * 1024,
        maxStderrBytes: 64 * 1024,
        ...(ctx.signal === undefined ? {} : { signal: ctx.signal }),
        operation: "version",
      })
      if (probe.cancelled === true) throw cancelledError()
      const version = probe.stdout.toString("utf8").trim().split("\n")[0]?.trim() ?? "unknown"
      if (probe.exitCode !== 0 || probe.timedOut || probe.outputCapped || version !== GWS_VERSION) {
        throw new GwsError("GWS_VERSION_MISMATCH", `the plugin requires ${GWS_VERSION}, but the binary reported ${version === "" ? "nothing" : version}`, {
          next: 'Set "binary.path" to the official gwscli 1.0.24.1047115588 executable, or run /gws-install to download and verify it.',
        })
      }
      this.resolved = { binary, version }
      return binary
    } finally {
      rmSync(probeDir, { recursive: true, force: true })
    }
  }

  private invocation<T>(ctx: Pick<CallContext, "signal" | "progress">, start: (control: Pick<CallContext, "signal" | "progress">) => Promise<T>): Promise<T> {
    const signal = this.lifetime.compose(ctx.signal)
    return this.lifetime.track(async () => {
      this.assertActive(signal)
      return start({ ...ctx, signal, progress: (update) => { if (!signal.aborted) ctx.progress?.(update) } })
    })
  }

  private constructor(
    readonly config: PluginConfig,
    readonly options: RuntimeOptions,
  ) {
    this.paths = options.paths ?? pluginPaths()
    this.workDir = createWorkDir()
    this.audit = new Audit(
      { enabled: config.audit.enabled, path: config.audit.path ?? defaultTelemetryPath(options.env ?? process.env) },
      options.pluginVersion,
    )
    this.accounts = new Accounts(this)
    this.operations = new Operations(this)
  }

  /** Build the runtime. Setup makes no network call and runs no binary; the first call or /gws-install resolves it. */
  static async create(config: PluginConfig, options: RuntimeOptions): Promise<Runtime> {
    const runtime = new Runtime(config, options)
    await runtime.audit.prune().catch(() => undefined)
    return runtime
  }

  visibleServices(): ReadonlySet<string> {
    this.assertActive()
    if (this.visible) return this.visible
    const configured = this.config.services ?? Object.values(this.config.accounts).flatMap((profile) => profile.enabledServices)
    this.visible = new Set(configured)
    return this.visible
  }

  isVisible(service: string): boolean {
    return this.visibleServices().has(service)
  }

  status(signal?: AbortSignal, sessionID?: string): Promise<RuntimeStatus> {
    return this.accounts.status(signal, sessionID)
  }

  inspect(account: string, input: RequestInput, mode: "read" | "plan") {
    return this.operations.inspect(account, input, mode)
  }

  async schema(account: string, operation: string, ctx: Pick<CallContext, "signal" | "progress">) {
    return this.invocation(ctx, (control) =>
      this.operations.schema(account, operation, {
        sessionId: "",
        agentId: "",
        ...control,
      }),
    )
  }

  async read(account: string, input: RequestInput, ctx: CallContext) {
    return this.invocation(ctx, (control) => this.operations.read(account, input, { ...ctx, ...control }))
  }

  async plan(account: string, category: CommitCategory, input: RequestInput, ctx: CallContext) {
    return this.invocation(ctx, (control) => this.operations.plan(account, category, input, { ...ctx, ...control }))
  }

  async commit(account: string, category: CommitCategory, plan: unknown, ctx: CallContext, options: { reference?: string } = {}) {
    return this.invocation(ctx, (control) => this.operations.commit(account, category, plan, { ...ctx, ...control }, options))
  }

  async probe(account: string, ctx: Pick<CallContext, "signal" | "progress" | "sessionId" | "agentId">) {
    return this.invocation(ctx, (control) =>
      this.operations.probe(account, {
        sessionId: ctx.sessionId,
        agentId: ctx.agentId,
        ...control,
      }),
    )
  }

  /** Read one events source as the contract's page, through the runtime's one read path. */
  async eventsList(account: string, input: Record<string, unknown>, ctx: CallContext) {
    return this.invocation(ctx, (control) => {
      const { source, request } = eventsRequest(input)
      assertSourceEnabled(this, account, source.id)
      return source.run(this, account, request, { ...ctx, ...control })
    })
  }

  /** Read the attention inbox snapshot. */
  async gmailAttention(account: string, ctx: CallContext) {
    return this.invocation(ctx, (control) => gmailAttention(this)(account, { ...ctx, ...control }))
  }

  /** Read today's agenda snapshot on one named calendar, primary by default. */
  async calendarToday(account: string, ctx: CallContext, calendarId?: string) {
    return this.invocation(ctx, (control) => calendarToday(this)(account, { ...ctx, ...control }, calendarId))
  }

  /** Resolve one account's provider-issued owner (`mailto:<email>`) when known. */
  ownerOf(account: string, ctx: Pick<CallContext, "signal" | "sessionId" | "brokerScopes">): Promise<{ id: string; label: string } | undefined> {
    return this.accounts.ownerOf(account, ctx)
  }

  /** Replace active account profiles and integration IDs after dynamic account add/remove without restarting. */
  syncAccounts(accounts: Record<string, PluginConfig["accounts"][string]>, integrationIdsMap: ReadonlyMap<string, string>): void {
    this.config.accounts = accounts
    this.visible = undefined
    clearCalendarListCache(this)
    this.accounts.syncAccounts(accounts, integrationIdsMap)
  }

  /** Read one picture snapshot. */
  async imagesRead(account: string, fileId: string, ctx: CallContext) {
    return this.invocation(ctx, (control) => imagesRead(this)(fileId, { ...ctx, ...control }, account))
  }

  /** Read one Google Doc or readable Drive document as a markdown `note` snapshot. */
  async docRead(account: string, fileId: string, ctx: CallContext) {
    return this.invocation(ctx, (control) => docRead(this)(fileId, { ...ctx, ...control }, account))
  }

  /** Read the task list snapshot. */
  async tasksList(account: string, ctx: CallContext) {
    return this.invocation(ctx, (control) => tasksList(this)(account, { ...ctx, ...control }))
  }

  /** Read the account's Google contacts as a table snapshot. */
  async peopleList(account: string, ctx: CallContext) {
    return this.invocation(ctx, (control) => peopleList(this)(account, { ...ctx, ...control }))
  }

  /** Forget in-memory tokens and delete audit metadata for one alias after revocation. */
  async purgeAccount(account: string): Promise<void> {
    clearCalendarListCache(this, account)
    this.accounts.forget(account)
    await this.audit.purgeAccount(account).catch(() => undefined)
  }

  close(): Promise<void> {
    this.closing ??= (async () => {
      this.audit.close()
      await this.lifetime.close()
      rmSync(this.workDir, { recursive: true, force: true })
    })()
    return this.closing
  }
}
