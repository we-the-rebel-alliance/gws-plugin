import { appendFileSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { type BrickCatalogue, createEvent, isTraceparent, isTracestate, startTraceparent } from "@we-the-rebel-alliance/plugin-contract/telemetry"
import { GwsError, isErrorCode } from "./errors.js"
import { commandOf } from "./catalogue.js"

/** The catalogue event type each emitted event name becomes. */
export const EVENT_MAP: Readonly<Record<string, string>> = {
  "plugin.loaded": "plugin.gws.plugin_loaded@1",
  "operation.read": "plugin.gws.operation_read@1",
  "operation.plan": "plugin.gws.operation_plan@1",
  "operation.commit": "plugin.gws.operation_commit@1",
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
    { type: "plugin.gws.operation_read@1", stage: "s1", summary: "One official gwscli read command completed or failed.", fields: [...CALL_FIELDS] },
    { type: "plugin.gws.operation_plan@1", stage: "s1", summary: "One Workspace change preview plan was prepared.", fields: [...CALL_FIELDS] },
    { type: "plugin.gws.operation_commit@1", stage: "s1", summary: "One Workspace planned commit completed or failed.", fields: [...CALL_FIELDS] },
  ],
}

/** Days the plugin keeps local audit metadata before pruning it. */
export const RETENTION_DAYS = 30

/** The default CloudEvents JSON Lines spool path. */
export function defaultTelemetryPath(env: NodeJS.ProcessEnv = process.env): string {
  const data = env["XDG_DATA_HOME"] || join(homedir(), ".local", "share")
  return join(data, "opencode", "plugin-data", "gws", "events.jsonl")
}

const CATEGORIES = new Set(["read", "write", "send", "share", "delete", "export"])
const UNKNOWN_ERROR = "UNKNOWN_ERROR"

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
  caller?: "rpc"
  traceparent?: string
  tracestate?: string
}

/** The JSONL file's size cap; one rotation keeps disk use bounded. */
export const AUDIT_MAX_BYTES = 5 * 1024 * 1024

/**
 * Bounded local audit spool with 30-day retention and per-account purge. Writes are complete lines synchronously so a
 * closed plugin or interrupted process never leaves a partial JSON line.
 */
export class Audit {
  degraded = false
  private closed = false
  private prunedAt = 0
  private readonly write: (line: string) => void

  constructor(
    private readonly config: { enabled: boolean; path: string },
    private readonly version: string,
    writer?: (line: string) => void,
  ) {
    this.write =
      writer ??
      ((line) => {
        mkdirSync(dirname(this.config.path), { recursive: true, mode: 0o700 })
        const size = statSync(this.config.path, { throwIfNoEntry: false })?.size ?? 0
        if (size > 0 && size + Buffer.byteLength(line) > AUDIT_MAX_BYTES) renameSync(this.config.path, `${this.config.path}.1`)
        appendFileSync(this.config.path, line, { mode: 0o600 })
      })
  }

  /** Remove entries older than the retention window; also called opportunistically at most once an hour. */
  async prune(days = RETENTION_DAYS, now = Date.now()): Promise<void> {
    if (!this.config.enabled) return
    this.prunedAt = now
    const cutoff = now - days * 24 * 60 * 60 * 1000
    for (const path of [this.config.path, `${this.config.path}.1`]) {
      let text: string
      try {
        text = readFileSync(path, "utf8")
      } catch {
        continue
      }
      const kept: string[] = []
      for (const line of text.split("\n")) {
        if (line.trim() === "") continue
        try {
          const record = JSON.parse(line) as { time?: unknown }
          const at = typeof record.time === "string" ? Date.parse(record.time) : Number.NaN
          if (Number.isFinite(at) && at >= cutoff) kept.push(line)
        } catch {
          // A malformed legacy line is discarded rather than kept beyond retention.
        }
      }
      const next = kept.length === 0 ? "" : `${kept.join("\n")}\n`
      if (next === text) continue
      this.rewrite(path, next)
    }
  }

  /** Delete the plugin's own audit metadata for one account alias on disconnect or revocation. */
  async purgeAccount(account: string): Promise<void> {
    for (const path of [this.config.path, `${this.config.path}.1`]) {
      let text: string
      try {
        text = readFileSync(path, "utf8")
      } catch {
        continue
      }
      const kept: string[] = []
      for (const line of text.split("\n")) {
        if (line.trim() === "") continue
        try {
          const record = JSON.parse(line) as { type?: unknown; data?: { account?: unknown } }
          // Only the plugin's own metadata events are purged; contract call telemetry stays intact.
          if (typeof record.type === "string" && record.type.startsWith("plugin.gws.") && record.data?.account === account) continue
          kept.push(line)
        } catch {
          // drop malformed
        }
      }
      const next = kept.length === 0 ? "" : `${kept.join("\n")}\n`
      if (next === text) continue
      this.rewrite(path, next)
    }
  }

  private rewrite(path: string, next: string): void {
    if (next === "") {
      rmSync(path, { force: true })
      return
    }
    const temp = `${path}.${process.pid}.tmp`
    writeFileSync(temp, next, { mode: 0o600 })
    renameSync(temp, path)
  }

  emit(event: AuditEvent): void {
    if (!this.config.enabled || this.closed) return
    if (Date.now() - this.prunedAt > 60 * 60 * 1000) void this.prune().catch(() => undefined)
    const type = EVENT_MAP[event.event]
    if (type === undefined || !["success", "error", "denied"].includes(event.outcome)) {
      this.degraded = true
      return
    }
    const account = event.account && /^[a-zA-Z0-9_-]{1,64}$/.test(event.account) ? event.account : undefined
    const category = event.category && CATEGORIES.has(event.category) ? event.category : undefined
    const operation = event.operation && commandOf(event.operation) ? event.operation : undefined
    const duration_ms = Number.isFinite(event.durationMs) && event.durationMs! >= 0 ? Math.round(event.durationMs!) : undefined
    const error_code = event.errorCode === undefined ? undefined : isErrorCode(event.errorCode) ? event.errorCode : UNKNOWN_ERROR
    const caller = event.caller === "rpc" ? event.caller : undefined
    const traceparent = event.traceparent !== undefined && isTraceparent(event.traceparent) ? event.traceparent : startTraceparent()
    const tracestate = event.tracestate !== undefined && isTracestate(event.tracestate) ? event.tracestate : undefined
    try {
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
        },
      })
      this.write(`${JSON.stringify(ce)}\n`)
    } catch {
      this.degraded = true
    }
  }

  close(): void {
    this.closed = true
  }
}
