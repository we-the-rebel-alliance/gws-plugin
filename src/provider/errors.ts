import type { Shortfall } from "./domain/types.js"

/** A provider failure carrying a code, one-line detail and next step. Handlers map it to the contract's table. */
export class GwsError extends Error {
  readonly code: string
  readonly detail: string
  readonly next: string
  readonly account?: string
  readonly shortfall?: Shortfall
  /** True when the handler knows the provider made no change, so the register never marks the plan uncertain. */
  nothingWritten?: boolean
  /** True when a write was dispatched and its provider outcome is unknown. */
  uncertain?: boolean
  /** The stable plan reference for an uncertain write. */
  reference?: string
  /** Omit the handler's method prefix so a bounded post-dispatch refusal retains its plan reference and guidance. */
  omitActionPrefix?: boolean

  constructor(
    code: string,
    detail: string,
    options: { next?: string; account?: string; shortfall?: Shortfall; keepCase?: boolean; nothingWritten?: boolean; uncertain?: boolean; reference?: string; omitActionPrefix?: boolean } = {},
  ) {
    const next = options.next ?? "Try again; if it keeps failing, read status."
    const clean = detail.replace(/[\r\n]+/g, " ").trim().replace(/[.\s]+$/u, "")
    super(`${code}: ${clean}. Next step: ${next}`)
    this.name = "GwsError"
    this.code = code
    this.detail = clean
    this.next = next
    if (options.account !== undefined) this.account = options.account
    if (options.shortfall !== undefined) this.shortfall = options.shortfall
    if (options.nothingWritten === true) this.nothingWritten = true
    if (options.uncertain === true) this.uncertain = true
    if (options.reference !== undefined) this.reference = options.reference
    if (options.omitActionPrefix === true) this.omitActionPrefix = true
  }

  static from(error: unknown): GwsError | undefined {
    if (error instanceof GwsError) return error
    if (!(error instanceof Error)) return undefined
    const match = /^([A-Z][A-Z0-9_]+): ([\s\S]*)$/u.exec(error.message)
    if (!match) return undefined
    const rest = match[2]!
    const nextAt = rest.indexOf(" Next step: ")
    return new GwsError(match[1]!, nextAt === -1 ? rest : rest.slice(0, nextAt), {
      ...(nextAt === -1 ? {} : { next: rest.slice(nextAt + " Next step: ".length) }),
    })
  }
}

/** Mark a provider failure as one that confirmed nothing reached the service. */
export function markNothingWritten(error: unknown): unknown {
  const known = GwsError.from(error)
  if (known === undefined) return error
  known.nothingWritten = true
  return known
}

export function cancelledError(): GwsError {
  return new GwsError("CANCELLED", "The call was cancelled and the gwscli process stopped", {
    next: "Do not retry unless the user asks; check the state with read before planning again.",
  })
}

export function throwIfCancelled(signal?: AbortSignal): void {
  if (signal?.aborted) throw cancelledError()
}

/** True for an error code shape the telemetry catalogue can carry. */
export function isErrorCode(value: string): boolean {
  return /^[A-Z][A-Z0-9_]{1,63}$/u.test(value)
}
