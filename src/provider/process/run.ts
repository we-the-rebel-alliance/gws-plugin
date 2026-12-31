import { spawn } from "node:child_process"
import { cancelledError } from "../errors.js"
import type { ProcessResult } from "../domain/types.js"
import { parseApprovalPrompt, stripAnsi, type ApprovalChoice } from "./hitl.js"

/**
 * The only spawn site in the plugin. `gwscli` runs with an argv array, `shell: false`, its own process group (so a
 * kill reaches grandchildren), byte-capped stdout/stderr, and stdin open for Google's human-in-the-loop approval
 * prompts. A prompt is passed to the trusted approval handler; no answer is ever invented.
 */

export interface ApprovalRequest {
  readonly operation: string
  readonly account?: string
  readonly prompt: string
  readonly choices: readonly ApprovalChoice[]
}

export type ApprovalHandler = (request: ApprovalRequest, options?: { readonly signal?: AbortSignal; readonly sessionID?: string }) => Promise<string>

interface RunOptions {
  binary: string
  argv: string[]
  cwd: string
  env: Record<string, string>
  timeoutMs: number
  maxStdoutBytes: number
  maxStderrBytes: number
  /** Aborting kills the process group; a process already started settles with `cancelled: true`. */
  signal?: AbortSignal
  /** Trusted human-in-the-loop approval bridge. Without one, a prompt is refused with DENY_ONCE. */
  approval?: ApprovalHandler
  operation: string
  account?: string
}

const PROMPT_SETTLE_MS = 25

export function runProcess(options: RunOptions): Promise<ProcessResult> {
  if (options.signal?.aborted) return Promise.reject(cancelledError())
  return new Promise((resolvePromise) => {
    const started = Date.now()
    const child = spawn(options.binary, options.argv, {
      cwd: options.cwd,
      env: options.env,
      shell: false,
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
    })
    child.stdin?.on("error", () => undefined)
    let stdout = Buffer.alloc(0)
    let stderr = Buffer.alloc(0)
    let promptBuffer = ""
    let outputCapped = false
    let timedOut = false
    let cancelled = false
    let settled = false
    let approvalDenied = false
    let pendingApproval = false
    let promptTimer: ReturnType<typeof setTimeout> | undefined
    let approvalController: AbortController | undefined

    const kill = (): void => {
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL")
        else child.kill("SIGKILL")
      } catch {
        try {
          child.kill("SIGKILL")
        } catch {
          /* already gone */
        }
      }
    }

    const clearPromptTimer = (): void => {
      if (promptTimer !== undefined) {
        clearTimeout(promptTimer)
        promptTimer = undefined
      }
    }

    const timer = setTimeout(() => {
      timedOut = true
      kill()
    }, options.timeoutMs)

    const onAbort = (): void => {
      cancelled = true
      kill()
    }
    options.signal?.addEventListener("abort", onAbort, { once: true })

    const sendChoice = (choice: string): void => {
      if (settled || child.stdin === null || child.stdin.destroyed) return
      try {
        child.stdin.write(`${choice}\n`)
      } catch {
        /* the process is gone; close settles the result */
      }
    }

    const checkPrompt = (): void => {
      promptTimer = undefined
      if (settled || pendingApproval) return
      const parsed = parseApprovalPrompt(stripAnsi(promptBuffer))
      if (parsed === undefined) return
      pendingApproval = true
      promptBuffer = ""
      const controller = new AbortController()
      approvalController = controller
      const request: ApprovalRequest = {
        operation: options.operation,
        ...(options.account === undefined ? {} : { account: options.account }),
        prompt: parsed.text,
        choices: parsed.choices,
      }
      const handler = options.approval
      const decision =
        handler === undefined
          ? Promise.resolve("DENY_ONCE")
          : Promise.resolve()
              .then(() => handler(request, { signal: controller.signal }))
              .catch(() => "DENY_ONCE")
      void decision.then((raw) => {
        if (settled) return
        const choice = parsed.choices.some((entry) => entry.value === raw) ? raw : "DENY_ONCE"
        if (choice.startsWith("DENY")) approvalDenied = true
        sendChoice(choice)
        pendingApproval = false
        approvalController = undefined
        if (promptBuffer.trim() !== "") schedulePromptCheck()
      })
    }

    const schedulePromptCheck = (): void => {
      clearPromptTimer()
      promptTimer = setTimeout(checkPrompt, PROMPT_SETTLE_MS)
    }

    const settle = (result: ProcessResult): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearPromptTimer()
      approvalController?.abort()
      options.signal?.removeEventListener("abort", onAbort)
      resolvePromise({
        ...result,
        ...(approvalDenied ? { approvalDenied: true } : {}),
        ...(cancelled ? { cancelled: true } : {}),
      })
    }

    child.stdout?.on("data", (chunk: Buffer) => {
      if (outputCapped) return
      stdout = Buffer.concat([stdout, chunk])
      if (stdout.length > options.maxStdoutBytes) {
        stdout = stdout.subarray(0, options.maxStdoutBytes)
        outputCapped = true
        kill()
      }
    })
    child.stderr?.on("data", (chunk: Buffer) => {
      if (outputCapped) return
      stderr = Buffer.concat([stderr, chunk])
      if (stderr.length > options.maxStderrBytes) {
        stderr = stderr.subarray(0, options.maxStderrBytes)
        outputCapped = true
        kill()
        return
      }
      promptBuffer = (promptBuffer + chunk.toString("utf8")).slice(-65_536)
      if (!pendingApproval) schedulePromptCheck()
    })

    child.on("error", (error) => {
      settle({
        exitCode: null,
        signal: null,
        stdout,
        stderr: Buffer.from(String(error)),
        durationMs: Date.now() - started,
        timedOut,
        outputCapped,
      })
    })
    child.on("close", (code, signal) => {
      settle({
        exitCode: code,
        signal,
        stdout,
        stderr,
        durationMs: Date.now() - started,
        timedOut,
        outputCapped,
      })
    })
  })
}
