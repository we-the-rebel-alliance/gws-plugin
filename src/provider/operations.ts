import { createHash } from "node:crypto"
import type { Stats } from "node:fs"
import { chmod, lstat, mkdtemp, readFile, rm, stat } from "node:fs/promises"
import { dirname, isAbsolute, join, resolve } from "node:path"
import type { Accounts, CallContext, RuntimeOptions } from "./accounts.js"
import type { Audit } from "./audit.js"
import { commandOf, effectiveCategory, pathHints, type CommandEntry, type FlagSpec } from "./catalogue.js"
import { IDENTITY_SCOPES } from "./domain/scopes.js"
import { calendarUpdateDetails } from "./domain/calendar.js"
import {
  CHANGE_MAX,
  MAX_CHANGES,
  MAX_REACHES,
  REACH_ID_MAX,
  docsUpdateDetails,
  driveShareDescription,
  hasControlChar,
  hasRecipientValue,
  labeledMailReaches,
  recipientGroupLines,
  slidesUpdateDetails,
  textPreviewLines,
} from "./domain/text.js"
import type { AccountProfile, CommitCategory, PluginConfig, RequestInput } from "./domain/types.js"
import { GwsError, cancelledError, markNothingWritten, throwIfCancelled } from "./errors.js"
import { evaluatePolicy, extractRecipients, localPaths, policyError } from "./policy.js"
import { probeEnv } from "./process/env.js"
import { runProcess } from "./process/run.js"

interface Target {
  readonly account: string
  readonly operation: string
  readonly service: string
  readonly category: CommitCategory | "read"
}

interface OperationsContext {
  readonly config: PluginConfig
  readonly accounts: Accounts
  readonly audit: Audit
  readonly options: RuntimeOptions
  readonly workDir: string
  assertActive(signal?: AbortSignal): void
  requireBinary(): string
  binaryFor(ctx: Pick<CallContext, "signal" | "mayDownload">, allowDownload?: boolean): Promise<string>
  isVisible(service: string): boolean
}

interface Resolved {
  readonly account: string
  readonly profile: AccountProfile
  readonly command: CommandEntry
  readonly operation: string
  readonly input: Record<string, unknown>
  readonly category: CommitCategory | "read"
  readonly overwrite: boolean
}

interface PlannedFile {
  readonly path: string
  readonly bytes: number
  readonly sha256: string
}

interface PrivatePlan {
  readonly account: string
  readonly operation: string
  readonly service: string
  readonly category: CommitCategory
  readonly input: Record<string, unknown>
  readonly overwrite: boolean
  readonly files: readonly PlannedFile[]
  /** An export's destination, as the preview validated it. */
  readonly destinationPath?: string
  /** The verified provider owner (`mailto:<email>`) bound to this plan, when known. */
  readonly ownerId?: string
}

const SENSITIVE_FLAG = /^(?:body|htmlBody|base64Content|textContent|content|messageText|replyContent|forwardText|cards|footerCitedSources|inlineCitations|description|notes|emailMessage|summary|subject|title|location|values|requests|recurrenceData|responseComment|writeControl)$/u
const INLINE_FLAG_REDACTED = "[redacted]"

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function normalizeFlagValue(name: string, spec: FlagSpec, value: unknown): unknown {
  if (spec.type === "bool") {
    if (typeof value !== "boolean") throw new GwsError("GWS_VALIDATION_ERROR", `flag '${name}' expects a boolean`, { next: "Fix input; schema lists each flag's type." })
    return value
  }
  if (spec.type === "string" || spec.type === "duration" || spec.type === "bytesHex") {
    if (typeof value !== "string") throw new GwsError("GWS_VALIDATION_ERROR", `flag '${name}' expects a string`, { next: "Fix input; schema lists each flag's type." })
    return value
  }
  if (spec.type === "int" || spec.type === "int32" || spec.type === "int64" || spec.type === "uint" || spec.type === "uint32" || spec.type === "uint64") {
    if (typeof value !== "number" || !Number.isInteger(value)) throw new GwsError("GWS_VALIDATION_ERROR", `flag '${name}' expects an integer`, { next: "Fix input; schema lists each flag's type." })
    return value
  }
  if (spec.type === "float" || spec.type === "float32" || spec.type === "float64") {
    if (typeof value !== "number" || !Number.isFinite(value)) throw new GwsError("GWS_VALIDATION_ERROR", `flag '${name}' expects a number`, { next: "Fix input; schema lists each flag's type." })
    return value
  }
  if (spec.type === "stringArray" || spec.type === "stringSlice" || spec.type === "strings") {
    if (typeof value === "string") return [value]
    if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
      throw new GwsError("GWS_VALIDATION_ERROR", `flag '${name}' expects a list of strings`, { next: "Fix input; schema lists each flag's type." })
    }
    return [...value]
  }
  throw new GwsError("GWS_VALIDATION_ERROR", `flag '${name}' has an unsupported type in the packaged catalogue`, { next: "Report this to the plugin's maintainers." })
}

/** Turn validated input flags into an argv array with shell-free --flag=value entries. */
function buildArgv(command: CommandEntry, input: Readonly<Record<string, unknown>>): string[] {
  const argv = [command.service, command.tool]
  for (const [name, value] of Object.entries(input)) {
    if (value === undefined) continue
    const flag = `--${name}`
    if (typeof value === "boolean") {
      if (value) argv.push(flag)
      else argv.push(`${flag}=false`)
    } else if (Array.isArray(value)) {
      for (const item of value) argv.push(`${flag}=${String(item)}`)
    } else {
      argv.push(`${flag}=${String(value)}`)
    }
  }
  return argv
}

/** A preview argv with bodies and content redacted, keeping flags and recipients reviewable. */
export function previewArgv(command: CommandEntry, input: Readonly<Record<string, unknown>>): string[] {
  const args = [`gwscli`, command.service, command.tool]
  for (const [name, value] of Object.entries(input)) {
    if (value === undefined) continue
    const flag = `--${name}`
    if (SENSITIVE_FLAG.test(name)) {
      args.push(`${flag}=${INLINE_FLAG_REDACTED}`)
      continue
    }
    if (typeof value === "boolean") {
      args.push(value ? flag : `${flag}=false`)
      continue
    }
    if (Array.isArray(value)) {
      for (const item of value) args.push(`${flag}=${String(item)}`)
    } else {
      args.push(`${flag}=${String(value)}`)
    }
  }
  return args
}

function parseOutput(stdout: Buffer): unknown {
  const text = stdout.toString("utf8").trim()
  if (text === "") return null
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

function serializedSize(value: unknown): number {
  try {
    return Buffer.byteLength(JSON.stringify(value) ?? "null")
  } catch {
    return 0
  }
}

/**
 * The registered plan's own ceiling is the contract's `PLAN_MAX_BYTES` (65,536). A preview checks its answer against a
 * lower bound here, so that the `planId` and `method` the register adds to the stored copy still fit: a plan over the
 * ceiling is refused as an input the person can act on, never as a crash inside `planStore.record`. 60,000 leaves more
 * than 5 KB of headroom under 65,536 for the register's own envelope.
 */
const PLAN_BUDGET_BYTES = 60_000

/**
 * Refuse a preview whose serialised plan is over `PLAN_BUDGET_BYTES`, which keeps the register's stored copy under
 * `PLAN_MAX_BYTES`. `Buffer.byteLength` counts the bytes of a multi-byte character, so a body of emoji or CJK text is
 * measured as Google would store it rather than by its character count.
 */
export function assertPlanBudget(plan: unknown, method: string): void {
  const bytes = serializedSize(plan)
  if (bytes <= PLAN_BUDGET_BYTES) return
  throw new GwsError("INPUT_INVALID", `${method}'s plan is ${bytes} bytes of JSON, over its ${PLAN_BUDGET_BYTES}-byte budget`, {
    next: "Shorten the text or the list the plan carries, plan again, and confirm the smaller preview.",
  })
}

function hashFile(path: string): Promise<{ bytes: number; sha256: string }> {
  return readFile(path).then((bytes) => ({ bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") }))
}

function samePlanFiles(files: readonly PlannedFile[], current: readonly PlannedFile[]): boolean {
  if (files.length !== current.length) return false
  return files.every((file, index) => file.path === current[index]?.path && file.sha256 === current[index]?.sha256 && file.bytes === current[index]?.bytes)
}

export class Operations {
  constructor(private readonly runtime: OperationsContext) {}

  private visible(service: string): void {
    if (!this.runtime.isVisible(service)) {
      throw new GwsError("POLICY_DENIED", `service '${service}' is not in the model-facing services list`, {
        next: "Tell the user; they can add the service to the plugin's services option.",
      })
    }
  }

  /** Resolve and validate one operation request for an account without running anything. */
  resolve(account: string, input: RequestInput): Resolved {
    this.runtime.assertActive()
    const profile = this.runtime.config.accounts[account]
    if (!profile) throw new GwsError("ACCOUNT_UNKNOWN", `'${account}' is not configured`, { next: "Pass an alias status lists." })
    const command = commandOf(input.operation)
    if (!command) {
      throw new GwsError("OPERATION_UNKNOWN", `'${input.operation}' is not in the pinned gwscli catalogue`, {
        next: "Call catalog to find a gwscli service command id.",
      })
    }
    if (!profile.enabledServices.includes(command.service)) {
      throw new GwsError("POLICY_DENIED", `service '${command.service}' is not enabled for '${account}'`, {
        next: `Use an account that enables ${command.service}, or ask the user to add it to accounts.${account}.enabledServices.`,
      })
    }
    this.visible(command.service)
    const rawInput = input.input ?? {}
    if (!isRecord(rawInput)) throw new GwsError("GWS_VALIDATION_ERROR", "input must be an object of gwscli flags", { next: "Pass input as an object; schema lists each flag." })
    const normalized: Record<string, unknown> = {}
    for (const [name, value] of Object.entries(rawInput)) {
      if (value === undefined) continue
      const spec = command.flags[name]
      if (!spec) {
        throw new GwsError("GWS_VALIDATION_ERROR", `flag '${name}' is not accepted by gwscli ${command.service} ${command.tool}`, {
          next: "Call schema for this operation to see its flags, then retry.",
        })
      }
      normalized[name] = normalizeFlagValue(name, spec, value)
    }
    for (const [name, spec] of Object.entries(command.flags)) {
      if (spec.required === true && normalized[name] === undefined) {
        throw new GwsError("GWS_VALIDATION_ERROR", `flag '${name}' is required by gwscli ${command.service} ${command.tool}`, {
          next: "Call schema for this operation and pass the required flag in input.",
        })
      }
    }
    // An empty Drive selector means the same as an absent one for classification, so omit it before preview and dispatch.
    if (command.id === "drive.download_file_content" && normalized["destinationPath"] === "") delete normalized["destinationPath"]
    if (command.id === "drive.update_file" && normalized["parentId"] === "") delete normalized["parentId"]
    if (typeof normalized["subject"] === "string" && hasControlChar(normalized["subject"])) {
      throw new GwsError("INPUT_INVALID", "subject must not contain control characters or line breaks", {
        next: "Remove line breaks and control characters from subject, then retry.",
      })
    }
    if (command.id === "gmail.reply" && !hasRecipientValue(normalized["to"])) {
      throw new GwsError("INPUT_INVALID", "gmail.reply without 'to' sends to the original message's sender, whom the preview cannot verify", {
        next: "Use plan_reply_mail to preview and send a reply to the original sender, or pass 'to' explicitly.",
      })
    }
    const category = effectiveCategory(command, normalized)
    if (input.overwrite !== undefined && category !== "export") {
      throw new GwsError("GWS_VALIDATION_ERROR", "overwrite is only valid for a persistent export", { next: "Remove overwrite from this request." })
    }
    if (input.overwrite !== undefined && typeof input.overwrite !== "boolean") {
      throw new GwsError("GWS_VALIDATION_ERROR", "overwrite must be true or false", { next: "Pass overwrite as a boolean." })
    }
    if (category === "export") {
      const destination = normalized["destinationPath"]
      if (typeof destination !== "string" || destination.trim() === "") {
        throw new GwsError("GWS_VALIDATION_ERROR", "an export needs input.destinationPath", {
          next: "Pass an absolute destinationPath inside execution.allowedWriteRoots and plan again.",
        })
      }
    }
    const decision = evaluatePolicy(this.runtime.config, {
      account,
      profile,
      service: command.service,
      category,
      operation: command.id,
      input: normalized,
    })
    if (decision.effect === "deny") throw policyError(decision)
    return {
      account,
      profile,
      command,
      operation: command.id,
      input: normalized,
      category,
      overwrite: input.overwrite === true,
    }
  }

  inspect(account: string, input: RequestInput, mode: "read" | "plan"): Target {
    const resolved = this.resolve(account, input)
    if (mode === "read" && resolved.category !== "read") {
      throw new GwsError("CATEGORY_MISMATCH", `'${resolved.operation}' is ${resolved.category}, not read`, {
        next: resolved.category === "export" ? "Use plan_export, then commit_export." : `Use plan_${resolved.category}, then commit_${resolved.category}.`,
      })
    }
    return { account, operation: resolved.operation, service: resolved.command.service, category: resolved.category }
  }

  private async runResolved(resolved: Resolved, ctx: CallContext, argv: string[], reference?: string): Promise<{ stdout: Buffer; durationMs: number; exitCode: number | null }> {
    const started = Date.now()
    const result = await this.runtime.accounts.run(argv, resolved.account, resolved.operation, ctx, {
      retryable: resolved.category === "read",
      category: resolved.category,
      ...(reference === undefined ? {} : { reference }),
    })
    return { stdout: result.stdout, durationMs: result.durationMs || Date.now() - started, exitCode: result.exitCode }
  }

  private auditCall(event: "operation.read" | "operation.plan" | "operation.commit", resolved: { account: string; operation: string; category: string }, outcome: "success" | "error" | "denied", started: number, ctx: CallContext, error?: unknown): void {
    this.runtime.audit.emit({
      event,
      outcome,
      account: resolved.account,
      category: resolved.category,
      operation: resolved.operation,
      durationMs: Date.now() - started,
      ...(ctx.caller === "rpc" ? { caller: "rpc" as const } : {}),
      ...(error === undefined ? {} : { errorCode: error instanceof GwsError ? error.code : "UNKNOWN_ERROR" }),
      ...(ctx.traceparent === undefined ? {} : { traceparent: ctx.traceparent }),
      ...(ctx.tracestate === undefined ? {} : { tracestate: ctx.tracestate }),
    })
  }

  async read(account: string, input: RequestInput, ctx: CallContext): Promise<{ ok: true; account: string; operation: string; service: string; data: unknown; trust: "untrusted" }> {
    const started = Date.now()
    let resolved: Resolved | undefined
    try {
      resolved = this.resolve(account, input)
      if (resolved.category !== "read") {
        throw new GwsError("CATEGORY_MISMATCH", `'${resolved.operation}' is ${resolved.category}, not read`, {
          next: resolved.category === "export" ? "Use plan_export, then commit_export." : `Use plan_${resolved.category}, then commit_${resolved.category}.`,
        })
      }
      const argv = buildArgv(resolved.command, resolved.input)
      throwIfCancelled(ctx.signal)
      const { stdout } = await this.runResolved(resolved, ctx, argv)
      const data = parseOutput(stdout)
      if (serializedSize(data) > this.runtime.config.execution.maxInlineBytes) {
        throw new GwsError("TOO_LARGE", `the result is larger than execution.maxInlineBytes (${this.runtime.config.execution.maxInlineBytes} bytes)`, {
          next: "Narrow the search or page size, ask for fewer fields, or save a Drive download to a file with plan_export and commit_export.",
          nothingWritten: true,
        })
      }
      this.auditCall("operation.read", resolved, "success", started, ctx)
      return { ok: true, account, operation: resolved.operation, service: resolved.command.service, data, trust: "untrusted" }
    } catch (error) {
      if (resolved) this.auditCall("operation.read", resolved, "error", started, ctx, error)
      throw error
    }
  }

  async schema(account: string, operation: string, ctx: CallContext): Promise<{ ok: true; account: string; operation: string; service: string; category: string; paths: ReturnType<typeof pathHints>; flags: CommandEntry["flags"]; scopes: readonly string[]; help: string; outputSchema: unknown; trust: "untrusted" }> {
    this.runtime.assertActive(ctx.signal)
    const profile = this.runtime.config.accounts[account]
    if (!profile) throw new GwsError("ACCOUNT_UNKNOWN", `'${account}' is not configured`, { next: "Pass an alias status lists." })
    const command = commandOf(operation)
    if (!command) throw new GwsError("OPERATION_UNKNOWN", `'${operation}' is not in the pinned gwscli catalogue`, { next: "Call catalog to find a command id." })
    if (!profile.enabledServices.includes(command.service)) {
      throw new GwsError("POLICY_DENIED", `service '${command.service}' is not enabled for '${account}'`, { next: `Use an account that enables ${command.service}, or add it to accounts.${account}.enabledServices.` })
    }
    this.visible(command.service)
    await this.runtime.binaryFor(ctx, true)
    const scratch = await mkdtempIn(this.runtime.workDir)
    try {
      const env = probeEnv(scratch, this.runtime.options.env ?? {})
      const base = {
        binary: this.runtime.requireBinary(),
        cwd: scratch,
        env,
        timeoutMs: 20_000,
        maxStdoutBytes: 128 * 1024,
        maxStderrBytes: 64 * 1024,
        ...(ctx.signal === undefined ? {} : { signal: ctx.signal }),
        operation: command.id,
        account,
      }
      const helpResult = await runProcess({ ...base, argv: [command.service, command.tool, "--help", "--show-scopes"] })
      if (helpResult.cancelled === true) throw cancelledError()
      let help = helpResult.stdout.toString("utf8")
      if (helpResult.exitCode !== 0) {
        const err = helpResult.stderr.toString("utf8").trim()
        throw new GwsError("GWS_UNAVAILABLE", err === "" ? "gwscli help failed" : `gwscli help failed: ${err.slice(0, 200)}`, { next: "Check that the pinned gwscli binary runs, then retry." })
      }
      if (help.length > 64 * 1024) help = `${help.slice(0, 64 * 1024 - 1)}…`
      const schemaResult = await runProcess({ ...base, argv: [command.service, command.tool, "--schema"] })
      if (schemaResult.cancelled === true) throw cancelledError()
      let outputSchema: unknown = null
      const schemaText = schemaResult.stdout.toString("utf8").trim()
      if (schemaResult.exitCode === 0 && schemaText !== "") {
        try {
          outputSchema = JSON.parse(schemaText)
        } catch {
          outputSchema = schemaText.slice(0, 64 * 1024)
        }
      }
      return {
        ok: true,
        account,
        operation: command.id,
        service: command.service,
        category: effectiveCategory(command, {}),
        paths: pathHints(command),
        flags: command.flags,
        scopes: command.scopes,
        help,
        outputSchema,
        trust: "untrusted",
      }
    } finally {
      await rmDir(scratch)
    }
  }

  private async validatePlanInputs(resolved: Resolved): Promise<{ files: PlannedFile[]; destinationPath?: string; overwrite: boolean }> {
    const paths = localPaths(resolved.input)
    const files: PlannedFile[] = []
    for (const path of paths.read) {
      if (!isAbsolute(path)) throw new GwsError("UPLOAD_INVALID", `local file path must be absolute: ${path}`, { next: "Use an absolute path inside execution.allowedReadRoots." })
      let info: Stats
      try {
        info = await lstat(path)
      } catch {
        throw new GwsError("UPLOAD_INVALID", `local file does not exist: ${path}`, { next: "Use the absolute path of an existing regular file." })
      }
      if (!info.isFile()) throw new GwsError("UPLOAD_INVALID", `local file is not a regular file: ${path}`, { next: "Use the absolute path of an existing regular file." })
      if (info.size > this.runtime.config.execution.maxUploadBytes) {
        throw new GwsError("UPLOAD_LIMIT", `local file is larger than execution.maxUploadBytes (${this.runtime.config.execution.maxUploadBytes} bytes): ${path}`, {
          next: "Use a smaller file, or ask the user to raise execution.maxUploadBytes.",
        })
      }
      const hashed = await hashFile(path)
      files.push({ path, ...hashed })
    }
    if (resolved.category !== "export") return { files, overwrite: resolved.overwrite }
    const destination = resolved.input["destinationPath"]
    if (typeof destination !== "string" || !isAbsolute(destination)) {
      throw new GwsError("DOWNLOAD_INVALID", "destinationPath must be an absolute path", { next: "Pass an absolute destination path inside execution.allowedWriteRoots." })
    }
    const absolute = resolve(destination)
    let parentInfo: Stats
    try {
      parentInfo = await stat(dirname(absolute))
    } catch {
      throw new GwsError("DOWNLOAD_INVALID", `destination directory does not exist: ${dirname(absolute)}`, { next: "Create the directory, or choose an existing directory inside execution.allowedWriteRoots." })
    }
    if (!parentInfo.isDirectory()) throw new GwsError("DOWNLOAD_INVALID", `destination parent is not a directory: ${dirname(absolute)}`, { next: "Choose an existing directory for destinationPath." })
    let exists = false
    try {
      const target = await lstat(absolute)
      if (target.isDirectory()) throw new GwsError("DOWNLOAD_INVALID", `destination is a directory: ${absolute}`, { next: "Choose a file path, not a directory." })
      exists = true
    } catch (error) {
      if (error instanceof GwsError) throw error
    }
    if (exists && !resolved.overwrite) {
      throw new GwsError("DOWNLOAD_EXISTS", `destination exists: ${absolute}`, { next: "Choose another path, or plan again with overwrite: true after the person agrees." })
    }
    return { files, destinationPath: absolute, overwrite: resolved.overwrite }
  }

  async plan(account: string, category: CommitCategory, input: RequestInput, ctx: CallContext): Promise<{ method: string; output: unknown; reaches?: { id: string; label?: string }[]; changes: string[]; cost: string; trust: "untrusted"; private: PrivatePlan }> {
    const started = Date.now()
    let resolved: Resolved | undefined
    try {
      resolved = this.resolve(account, input)
      if (resolved.category !== category) {
        throw new GwsError("CATEGORY_MISMATCH", `plan_${category} plans only ${category} operations, and ${resolved.operation} is ${resolved.category}`, {
          next: resolved.category === "read" ? "Use read for a read operation." : `Use plan_${resolved.category} for this operation.`,
        })
      }
      const prepared = await this.validatePlanInputs(resolved)
      const preview = previewArgv(resolved.command, resolved.input)
      const recipients = extractRecipients(resolved.operation, resolved.input)
      // The contract bounds a preview's parties and sentences: at most 20 each, an id of at most 320 characters and a
      // sentence of at most 500. A preview that cannot show every party or change exactly is refused, never cut short.
      const shareInfo = resolved.operation === "drive.share_file" ? driveShareDescription(resolved.input) : undefined
      const isMailOp = resolved.operation === "gmail.send_message" || resolved.operation === "gmail.forward" || resolved.operation === "gmail.reply"
      const rawReaches: { id: string; label?: string }[] = shareInfo
        ? shareInfo.reaches
        : isMailOp
          ? labeledMailReaches(resolved.input)
          : recipients.known.map((email) => ({ id: email }))
      const seenReaches = new Set<string>()
      const reaches: { id: string; label?: string }[] = []
      for (const entry of rawReaches) {
        if (entry.id.trim() === "" || seenReaches.has(entry.id)) continue
        seenReaches.add(entry.id)
        reaches.push(entry)
      }
      if (reaches.length > MAX_REACHES || reaches.some((entry) => entry.id.length > REACH_ID_MAX)) {
        throw new GwsError("INPUT_INVALID", `the preview cannot list every recipient exactly (at most ${MAX_REACHES} recipients of ${REACH_ID_MAX} characters each)`, {
          next: "Send to fewer recipients or split the change, then plan again.",
        })
      }
      const notificationLevel = typeof resolved.input["notificationLevel"] === "string" ? resolved.input["notificationLevel"] : "ALL"
      const extraDetails: string[] = []
      if (shareInfo !== undefined) extraDetails.push(shareInfo.summary)
      if (resolved.operation === "calendar.update_event") {
        extraDetails.push(...calendarUpdateDetails(resolved.input))
        if (notificationLevel.toUpperCase() === "NONE") extraDetails.push("No guests will be mailed (notificationLevel NONE).")
        else extraDetails.push(resolved.input["notificationLevel"] === undefined ? "Google's default mails all event guests (notificationLevel ALL)." : `Google mails guests by notificationLevel ${notificationLevel}.`)
      }
      if (resolved.operation === "calendar.delete_event") {
        if (notificationLevel.toUpperCase() === "NONE") extraDetails.push("No guests will be mailed (notificationLevel NONE).")
        else extraDetails.push(resolved.input["notificationLevel"] === undefined ? "Google's default mails all event guests (notificationLevel ALL)." : `Google mails guests by notificationLevel ${notificationLevel}.`)
      }
      if (isMailOp) extraDetails.push(...recipientGroupLines(resolved.input))
      if (isMailOp) {
        extraDetails.push(...textPreviewLines("Body", resolved.input["body"], "full text redacted in output"))
        extraDetails.push(...textPreviewLines("Forward note", resolved.input["forwardText"], "full text redacted in output"))
        extraDetails.push(...textPreviewLines("HTML body", resolved.input["htmlBody"], "full text redacted in output"))
      }
      if (resolved.operation === "drive.update_file" && category === "share") {
        const { fileId, parentId, writersCanShare, inheritedPermissionsDisabled } = resolved.input
        if (parentId !== undefined) extraDetails.push(`Move the Drive file ${String(fileId)} to the folder ${String(parentId)}; people with access to that folder can get access to it.`)
        if (writersCanShare !== undefined) extraDetails.push(`Editors ${writersCanShare === true ? "can" : "cannot"} share the Drive file ${String(fileId)} and change who has access.`)
        if (inheritedPermissionsDisabled !== undefined) extraDetails.push(`Turn inherited access ${inheritedPermissionsDisabled === true ? "off" : "on"} for the Drive folder ${String(fileId)}.`)
      }
      if (resolved.operation === "chat.create_conversation") {
        extraDetails.push(`Create a Chat conversation with ${recipients.known.length} other member(s)${resolved.input["externalUserAllowed"] === true ? "; people outside the organisation can join" : ""}.`)
      }
      if (resolved.operation === "gmail.apply_sensitive_message_label" || resolved.operation === "gmail.apply_sensitive_thread_label") {
        extraDetails.push(`Move the Gmail ${resolved.input["threadId"] === undefined ? "message" : "thread"} ${String(resolved.input["threadId"] ?? resolved.input["messageId"])} to ${String(resolved.input["labelOption"])}.`)
      }
      if (resolved.operation === "drive.add_comment_reply") {
        extraDetails.push(...textPreviewLines("Comment", resolved.input["replyContent"], "full text redacted in output"))
      }
      if (resolved.operation === "docs.update_doc") {
        extraDetails.push(...docsUpdateDetails(resolved.input["requests"]))
      }
      if (resolved.operation === "slides.update_presentation") {
        extraDetails.push(...slidesUpdateDetails(resolved.input["requests"]))
      }
      if (resolved.operation === "tasks.delete_task" && resolved.input["deleteSeries"] === true) {
        extraDetails.push("Google cannot restore a deleted recurring series.")
      }
      const headline = shareInfo !== undefined ? shareInfo.summary : `${category} ${resolved.operation} on ${account}`
      const changeCandidates = [
        headline,
        ...extraDetails.filter((line) => line !== headline),
        ...(prepared.destinationPath === undefined ? [] : [`Write ${prepared.destinationPath}`]),
        ...(prepared.files.length === 0 ? [] : [`Read ${prepared.files.length} local file${prepared.files.length === 1 ? "" : "s"}`]),
        ...(recipients.unknown === undefined ? [] : [`Recipients unknown: ${recipients.unknown}`]),
      ]
      if (changeCandidates.length > MAX_CHANGES || changeCandidates.some((sentence) => sentence.length > CHANGE_MAX)) {
        throw new GwsError("INPUT_INVALID", `the preview cannot show every change exactly (at most ${MAX_CHANGES} sentences of ${CHANGE_MAX} characters each)`, {
          next: "Shorten the destination path or request, then plan again.",
        })
      }
      const owner = await this.runtime.accounts.ownerOf(account, ctx)
      const ownerId = owner?.id.startsWith("mailto:") ? owner.id : undefined
      const changes = changeCandidates
      const answer = {
        method: `commit_${category}`,
        output: {
          operation: resolved.operation,
          service: resolved.command.service,
          category,
          preview: {
            command: `gwscli ${resolved.command.service} ${resolved.command.tool}`,
            args: preview,
            ...(prepared.destinationPath === undefined ? {} : { destinationPath: prepared.destinationPath }),
            ...(reaches.length === 0 ? {} : { reaches: reaches.map((entry) => entry.id) }),
            ...(recipients.unknown === undefined ? {} : { recipientsUnknown: recipients.unknown }),
          },
        },
        ...(reaches.length === 0 ? {} : { reaches }),
        changes,
        cost: "Counts against your Google Cloud project's Google Workspace quotas; gwscli itself has no separate tool charge.",
        trust: "untrusted" as const,
        private: {
          account,
          operation: resolved.operation,
          service: resolved.command.service,
          category,
          input: resolved.input,
          overwrite: prepared.overwrite,
          files: prepared.files,
          // The commit re-validates the destination it planned, so it never writes where the preview did not name.
          ...(prepared.destinationPath === undefined ? {} : { destinationPath: prepared.destinationPath }),
          ...(ownerId === undefined ? {} : { ownerId }),
        } satisfies PrivatePlan,
      }
      this.auditCall("operation.plan", resolved, "success", started, ctx)
      assertPlanBudget(answer, `plan_${category}`)
      return answer
    } catch (error) {
      if (resolved) this.auditCall("operation.plan", resolved, "error", started, ctx, error)
      throw error
    }
  }

  async commit(account: string, category: CommitCategory, planAnswer: unknown, ctx: CallContext, options: { reference?: string } = {}): Promise<{ ok: true; category: CommitCategory; operation: string; service: string; result: unknown; trust: "untrusted"; file?: { path: string; bytes: number; sha256: string } }> {
    const started = Date.now()
    let resolved: Resolved | undefined
    let dispatched = false
    try {
      const plan = isRecord(planAnswer) ? planAnswer : {}
      const privatePlan = plan["private"]
      if (!isRecord(privatePlan)) throw new GwsError("PLAN_INVALID", "the stored plan carries no private provider data", { next: "Plan the change again, then commit the new planId." })
      const operation = typeof privatePlan["operation"] === "string" ? privatePlan["operation"] : ""
      const input = isRecord(privatePlan["input"]) ? (privatePlan["input"] as Record<string, unknown>) : {}
      const overwrite = privatePlan["overwrite"] === true
      const plannedFiles = Array.isArray(privatePlan["files"]) ? (privatePlan["files"] as PlannedFile[]) : []
      if (privatePlan["category"] !== category || privatePlan["account"] !== account) {
        throw new GwsError("PLAN_INVALID", "the stored plan does not match this commit method or account", { next: "Plan the change again, then commit the new planId." })
      }
      const plannedOwnerId = typeof privatePlan["ownerId"] === "string" && privatePlan["ownerId"] !== "" ? privatePlan["ownerId"] : undefined
      if (plannedOwnerId !== undefined) {
        const currentOwner = await this.runtime.accounts.ownerOf(account, ctx)
        if (currentOwner?.id !== plannedOwnerId) {
          throw new GwsError("ACCOUNT_MISMATCH", `the signed-in owner of account '${account}' changed since this plan was made`, {
            next: "Plan the change again for the currently signed-in account.",
          })
        }
      }
      resolved = this.resolve(account, { operation, input, ...(category === "export" ? { overwrite } : {}) } as RequestInput)
      if (resolved.category !== category) {
        throw new GwsError("PLAN_INVALID", `the stored plan's operation is now ${resolved.category}, not ${category}`, { next: "Plan the change again." })
      }
      const current = await this.validatePlanInputs(resolved)
      if (!samePlanFiles(plannedFiles, current.files)) {
        throw new GwsError("UPLOAD_CHANGED", "a local input file changed between the plan and the commit", { next: "Plan the change again and show the new preview." })
      }
      if (category === "export" && privatePlan["destinationPath"] !== undefined && current.destinationPath !== privatePlan["destinationPath"]) {
        throw new GwsError("PLAN_INVALID", "the stored export destination does not match the plan", { next: "Plan the export again." })
      }
      const argv = buildArgv(resolved.command, resolved.input)
      throwIfCancelled(ctx.signal)
      dispatched = true
      const { stdout } = await this.runResolved(resolved, ctx, argv, options.reference)
      const result = parseOutput(stdout)
      let file: { path: string; bytes: number; sha256: string } | undefined
      if (category === "export" && current.destinationPath !== undefined) {
        let info: Stats
        try {
          info = await stat(current.destinationPath)
        } catch {
          throw new GwsError("DOWNLOAD_INVALID", "gwscli did not write the destination file", { next: "Check the destination directory and retry the export." })
        }
        if (!info.isFile()) throw new GwsError("DOWNLOAD_INVALID", "the export destination is not a regular file", { next: "Choose a file path inside execution.allowedWriteRoots." })
        if (info.size > this.runtime.config.execution.maxDownloadBytes) {
          await rm(current.destinationPath, { force: true }).catch(() => undefined)
          throw new GwsError("TOO_LARGE", `the exported file exceeds execution.maxDownloadBytes (${this.runtime.config.execution.maxDownloadBytes} bytes) and was removed`, {
            next: "Raise execution.maxDownloadBytes if the person agrees, or choose a smaller export.",
          })
        }
        const hashed = await hashFile(current.destinationPath)
        file = { path: current.destinationPath, bytes: hashed.bytes, sha256: hashed.sha256 }
      }
      this.auditCall("operation.commit", resolved, "success", started, ctx)
      return {
        ok: true,
        category,
        operation: resolved.operation,
        service: resolved.command.service,
        result,
        trust: "untrusted",
        ...(file === undefined ? {} : { file }),
      }
    } catch (error) {
      // Every check before runResolved proves the provider was never invoked, so do not let the register mark it uncertain.
      const failure = dispatched ? error : markNothingWritten(error)
      if (resolved) this.auditCall("operation.commit", resolved, "error", started, ctx, failure)
      throw failure
    }
  }

  async probe(account: string, ctx: CallContext): Promise<{ account: string; owner: { id: string; label: string }; scopes?: string[]; trust: "untrusted" }> {
    this.runtime.assertActive(ctx.signal)
    const profile = this.runtime.config.accounts[account]
    if (!profile) throw new GwsError("ACCOUNT_UNKNOWN", `'${account}' is not configured`, { next: "Pass an alias status lists." })
    const status = await this.runtime.accounts.status(ctx.signal, ctx.sessionId)
    const view = status.accounts.find((entry) => entry.alias === account)
    if (view?.email !== undefined) {
      return { account, owner: { id: `mailto:${view.email}`, label: view.email }, ...(view.grantedScopes === undefined ? {} : { scopes: [...view.grantedScopes] }), trust: "untrusted" }
    }
    const command = commandOf("people.get_user_profile")!
    const argv = buildArgv(command, {})
    const { stdout } = await this.runResolved(
      { account, profile, command, operation: command.id, input: {}, category: "read", overwrite: false },
      { ...ctx, brokerScopes: IDENTITY_SCOPES },
      argv,
    )
    const email = findEmail(parseOutput(stdout))
    if (email === undefined) {
      throw new GwsError("AUTH_REQUIRED", `probe could not read an email address for '${account}'`, {
        next: "Sign in again with the profile scope, or pass people.get_user_profile's scope in the token, then retry.",
      })
    }
    return { account, owner: { id: `mailto:${email}`, label: email }, trust: "untrusted" }
  }
}

function findEmail(value: unknown, depth = 0): string | undefined {
  if (depth > 6 || value === null || value === undefined) return undefined
  if (typeof value === "string") {
    const match = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u.exec(value.trim())
    return match ? match[0].toLowerCase() : undefined
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findEmail(item, depth + 1)
      if (found !== undefined) return found
    }
    return undefined
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>
    for (const key of ["emailAddress", "email", "value"]) {
      if (key in record) {
        const found = findEmail(record[key], depth + 1)
        if (found !== undefined) return found
      }
    }
    for (const item of Object.values(record)) {
      const found = findEmail(item, depth + 1)
      if (found !== undefined) return found
    }
  }
  return undefined
}

async function mkdtempIn(parent: string): Promise<string> {
  const dir = await mkdtemp(join(parent, "schema-"))
  await chmod(dir, 0o700)
  return dir
}

async function rmDir(path: string): Promise<void> {
  await rm(path, { recursive: true, force: true }).catch(() => undefined)
}
