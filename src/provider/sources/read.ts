import { createHash } from "node:crypto"
import type { CallContext } from "../accounts.js"
import { GwsError } from "../errors.js"
import type { Runtime } from "../index.js"

/** One read through the runtime: the plugin's one read path, with the policy, audit and token handling every read has. */
interface SourceRead {
  readonly runtime: Pick<Runtime, "read">
  readonly account: string
  readonly operation: string
  readonly input: Readonly<Record<string, unknown>>
  readonly ctx: CallContext
}

/** A source runtime capable of reading data and optionally resolving the provider-issued account owner. */
export type SourceRuntime = Pick<Runtime, "read"> & Partial<Pick<Runtime, "ownerOf">>

/** One read's parsed JSON, or an empty object when gwscli answered text. */
export async function readData(read: SourceRead): Promise<Record<string, unknown>> {
  const answer = await read.runtime.read(read.account, { operation: read.operation, input: read.input }, read.ctx)
  const data = answer.data
  return typeof data === "object" && data !== null && !Array.isArray(data) ? (data as Record<string, unknown>) : {}
}

/**
 * Fallback owner label when no verified provider identity is available for the account (for example, an access_token
 * account or a unit-test stub without `ownerOf`).
 */
export function sourceOwner(account: string): { id: string; label: string } {
  return { id: `gws:${account}`, label: `Google Workspace ${account}` }
}

/** Resolve the signed-in account's provider-issued owner (`mailto:<email>` when available), falling back to `sourceOwner`. */
export async function resolveOwner(
  runtime: SourceRuntime,
  account: string,
  ctx: Pick<CallContext, "signal" | "sessionId" | "brokerScopes">,
): Promise<{ id: string; label: string }> {
  if (runtime.ownerOf === undefined) return sourceOwner(account)
  const resolved = await runtime.ownerOf(account, ctx)
  return resolved ?? sourceOwner(account)
}

/** Short SHA-256 digest binding an events cursor to the account owner that produced it. */
export function ownerHash(ownerId: string): string {
  return createHash("sha256").update(ownerId).digest("hex").slice(0, 16)
}

/** True when a cursor owner-hash field has the expected 16 lowercase hex digit shape. */
export function isOwnerHash(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{16}$/u.test(value)
}

/**
 * Verify that a resumed cursor belongs to the current owner of `account`.
 *
 * A cursor carrying a mismatched `h` digest is always refused. A verified provider owner (`mailto:...`) also refuses
 * legacy cursors that omit `h`, so signing in with a different account under the same alias never reuses old state.
 */
export function assertCursorOwner(cursorHash: string | undefined, owner: { id: string }, account: string): void {
  const expected = ownerHash(owner.id)
  if (cursorHash !== undefined) {
    if (cursorHash !== expected) {
      throw new GwsError("CURSOR_INVALID", `the cursor belongs to a different account owner for '${account}'`, {
        next: "Call events_list without a cursor to start a fresh read for the currently signed-in account.",
      })
    }
    return
  }
  if (owner.id.startsWith("mailto:")) {
    throw new GwsError("CURSOR_INVALID", `the cursor is not bound to the current owner of '${account}'`, {
      next: "Call events_list without a cursor to start a fresh read for the currently signed-in account.",
    })
  }
}
