import { mkdir, rename, stat, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { type BrickCatalogue, createEvent, isTraceparent, isTracestate, startTraceparent } from "@we-the-rebel-alliance/plugin-contract/telemetry"
import { GwsError, isErrorCode } from "./errors.js"
import { commandIndex } from "./manifest.js"

/** The catalogue event type each emitted event name becomes; a name absent here degrades the sink. */
export const EVENT_MAP: Readonly<Record<string, string>> = {
  "plugin.loaded": "plugin.gws.plugin_loaded@1",
  "operation.read": "plugin.gws.operation_read@1",
  "helper.read": "plugin.gws.helper_read@1",
  "operation.plan": "plugin.gws.operation_plan@1",
  "operation.commit": "plugin.gws.operation_commit@1",
  calendar_today: "plugin.gws.calendar_today@1",
  images_read: "plugin.gws.images_read@1",
}

const CALL_FIELDS = [
  { pointer: "/outcome", type: "string", class: "metadata" },
  { pointer: "/account", type: "string", class: "personal", pseudonym: "ref" },
  { pointer: "/category", type: "string", class: "metadata" },
  { pointer: "/operation", type: "string", class: "metadata" },
  { pointer: "/duration_ms", type: "number", class: "metadata" },
  { pointer: "/error_code", type: "string", class: "metadata" },
  { pointer: "/caller", type: "string", class: "metadata" },
] as const

/** The brick telemetry catalogue matching `telemetry/catalogue.json`. */
export const GWS_TELEMETRY_CATALOGUE: BrickCatalogue = {
  format: 1,
  namespace: "plugin.gws",
  events: [
    {
      type: "plugin.gws.plugin_loaded@1",
      stage: "s1",
      summary: "The plugin finished setup and registered its handlers.",
      fields: [{ pointer: "/outcome", type: "string", class: "metadata" }],
    },
    {
      type: "plugin.gws.operation_read@1",
      stage: "s1",
      summary: "One Workspace CLI read completed or failed.",
      fields: [...CALL_FIELDS],
    },
    {
      type: "plugin.gws.helper_read@1",
      stage: "s1",
      summary: "One Workspace CLI read helper completed or failed.",
      fields: [...CALL_FIELDS],
    },
    {
      type: "plugin.gws.operation_plan@1",
      stage: "s1",
      summary: "One Workspace dry-run plan was prepared.",
      fields: [...CALL_FIELDS],
    },
    {
      type: "plugin.gws.operation_commit@1",
      stage: "s1",
      summary: "One Workspace planned commit completed or failed.",
      fields: [...CALL_FIELDS],
    },
    {
      type: "plugin.gws.calendar_today@1",
      stage: "s1",
      summary: "One calendar snapshot omitted late events to fit its size cap.",
      fields: [
        { pointer: "/outcome", type: "string", class: "metadata" },
        { pointer: "/account", type: "string", class: "personal", pseudonym: "ref" },
        { pointer: "/category", type: "string", class: "metadata" },
        { pointer: "/omitted", type: "number", class: "metadata" },
      ],
    },
    {
      type: "plugin.gws.images_read@1",
      stage: "s1",
      summary: "One image snapshot fetch completed or failed.",
      fields: [
        { pointer: "/outcome", type: "string", class: "metadata" },
        { pointer: "/account", type: "string", class: "personal", pseudonym: "ref" },
        { pointer: "/category", type: "string", class: "metadata" },
        { pointer: "/duration_ms", type: "number", class: "metadata" },
        { pointer: "/error_code", type: "string", class: "metadata" },
        { pointer: "/caller", type: "string", class: "metadata" },
      ],
    },
  ],
}

/** The default CloudEvents JSON Lines spool path matching `plugin-contract` (`$XDG_DATA_HOME/opencode/plugin-data/gws/events.jsonl`). */
export function defaultTelemetryPath(): string {
  const data = process.env["XDG_DATA_HOME"] || join(homedir(), ".local", "share")
  return join(data, "opencode", "plugin-data", "gws", "events.jsonl")
}

const CATEGORIES = new Set(["read", "write", "send", "share", "delete", "export", "admin"])
/** Recorded for an error that is not a plugin error. */
const UNKNOWN_ERROR = "UNKNOWN_ERROR"

/** Only the code from the error table is retained; never an upstream message or arbitrary exception. */
export function auditErrorCode(error: unknown): string {
  return GwsError.from(error)?.code ?? UNKNOWN_ERROR
}

interface AuditEvent {
  event: string
  outcome: "success" | "error" | "denied"
  account?: string
  category?: string
  operation?: string
  durationMs?: number
  errorCode?: string
  /** `rpc` for a read, plan or commit a script made through the tools RPC; absent for a tool call. */
  caller?: "rpc"
  /** `calendar_today`: how many of today's events were left out so the answer fits the agenda snapshot's cap. */
  omitted?: number
  traceparent?: string
  tracestate?: string
}

type Writer = (line: string, signal: AbortSignal) => Promise<void>

/**
 * The JSONL file's size cap. A write that would pass it first moves the file
 * to `<path>.1`, replacing the previous one, so the log never exceeds about
 * twice this.
 */
export const AUDIT_MAX_BYTES = 5 * 1024 * 1024
const MAX_QUEUE = 64
const WRITE_TIMEOUT_MS = 100

/** Nonblocking, bounded telemetry spool writer for `plugin.gws.*@1` CloudEvents. A stalled sink is quarantined until runtime reload. */
export class Audit {
  degraded = false
  private closed = false
  private stalled = false
  private readonly queue: string[] = []
  private active?: { controller: AbortController; timer: ReturnType<typeof setTimeout> }
  private readonly write: Writer

  constructor(
    private readonly config: { enabled: boolean; path: string },
    private readonly version: string,
    writer?: Writer,
  ) {
    this.write = writer ?? (async (line, signal) => {
      await mkdir(dirname(this.config.path), { recursive: true, mode: 0o700 })
      if (signal.aborted) return
      const size = await stat(this.config.path).then((found) => found.size, () => 0)
      if (size > 0 && size + Buffer.byteLength(line) > AUDIT_MAX_BYTES) await rename(this.config.path, `${this.config.path}.1`)
      if (signal.aborted) return
      await writeFile(this.config.path, line, { flag: "a", mode: 0o600, signal })
    })
  }

  emit(event: AuditEvent): void {
    if (!this.config.enabled || this.closed || this.stalled) return
    const type = EVENT_MAP[event.event]
    if (type === undefined || !["success", "error", "denied"].includes(event.outcome)) { this.degraded = true; return }
    if (this.queue.length >= MAX_QUEUE) { this.degraded = true; return }
    const index = commandIndex()
    const account = event.account && /^[a-zA-Z0-9_-]{1,64}$/.test(event.account) ? event.account : undefined
    const category = event.category && CATEGORIES.has(event.category) ? event.category : undefined
    const operation = event.operation && (index.methods.has(event.operation) || index.helpers.has(event.operation)) ? event.operation : undefined
    const duration_ms = Number.isFinite(event.durationMs) && event.durationMs! >= 0 ? Math.round(event.durationMs!) : undefined
    const error_code = event.errorCode === undefined ? undefined : isErrorCode(event.errorCode) ? event.errorCode : UNKNOWN_ERROR
    const caller = event.caller === "rpc" ? event.caller : undefined
    const omitted = Number.isSafeInteger(event.omitted) && event.omitted! > 0 ? event.omitted : undefined
    const traceparent = event.traceparent !== undefined && isTraceparent(event.traceparent) ? event.traceparent : startTraceparent()
    const tracestate = event.tracestate !== undefined && isTracestate(event.tracestate) ? event.tracestate : undefined
    try {
      // Explicit projection + contract catalogue validation: extra properties, reasons, parameters and secrets never reach storage.
      const ce = createEvent({
        type,
        source: { component: "gws", version: this.version },
        traceparent,
        ...(tracestate === undefined ? {} : { tracestate }),
        catalogue: GWS_TELEMETRY_CATALOGUE,
        fields: {
          outcome: event.outcome,
          ...(account === undefined ? {} : { account }),
          ...(category === undefined ? {} : { category }),
          ...(operation === undefined ? {} : { operation }),
          ...(duration_ms === undefined ? {} : { duration_ms }),
          ...(error_code === undefined ? {} : { error_code }),
          ...(caller === undefined ? {} : { caller }),
          ...(omitted === undefined ? {} : { omitted }),
        },
      })
      this.queue.push(`${JSON.stringify(ce)}\n`)
      this.pump()
    } catch {
      this.degraded = true
    }
  }

  private pump(): void {
    if (this.active || this.closed || this.stalled) return
    const line = this.queue.shift()
    if (line === undefined) return
    const controller = new AbortController()
    const timer = setTimeout(() => {
      this.degraded = true
      this.stalled = true
      this.queue.length = 0
      controller.abort()
      // Never dispatch a replacement while this underlying write may still be alive.
    }, WRITE_TIMEOUT_MS)
    this.active = { controller, timer }
    void Promise.resolve().then(() => {
      if (!controller.signal.aborted) return this.write(line, controller.signal)
    }).catch(() => { this.degraded = true }).finally(() => {
      clearTimeout(timer)
      this.active = undefined
      this.pump()
    })
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    if (this.queue.length || this.active) this.degraded = true
    this.queue.length = 0
    if (this.active) {
      clearTimeout(this.active.timer)
      this.active.controller.abort()
    }
  }
}
