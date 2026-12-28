import { hasConnectedAccount } from "@we-the-rebel-alliance/plugin-contract/accounts"
import type { AuthState } from "./provider/domain/auth-state.js"

type AccountStatusState = { readonly state: "ready" | "needs_sign_in" | "error" }

export interface SyncToken {
  /** Trigger the status refresh if this transition is still the latest for its alias. */
  commit(): void
  /** Roll back this transition's latch when the host status report was aborted before completing. */
  cancel(): void
}

export interface SkillsSync {
  /** Trigger a status refresh unconditionally (e.g. after explicit revoke). */
  sync(): void
  /**
   * Apply already-fetched account statuses directly without re-probing `runtime.status()`.
   * Preserves active surfaces when an `error` entry appears with no `ready` account, ignores steady-state duplicates
   * unless `options.force` is true, and supersedes older in-flight `sync()` calls via the generation counter.
   */
  applyStatuses(statuses: readonly AccountStatusState[], options?: { readonly force?: boolean }): Promise<void>
  /**
   * Synchronously record an auth observation for `alias`. Returns a `SyncToken` to commit after host status has been
   * updated, or `undefined` when no transition occurred (so duplicate steady-state calls do not probe or supersede an
   * in-flight transition for the same alias).
   */
  observeAuthState(alias: string, state: AuthState): SyncToken | undefined
  /**
   * Synchronously record explicit sign-in completion for `alias`. Returns a `SyncToken` to commit after host status
   * has been cleared so concurrent `observeAuthState` or `onRevoked` calls cannot be overwritten by a late sign-in.
   */
  observeSignedIn(alias: string): SyncToken
  /** Record explicit account revocation, supersede prior observations for `alias`, and refresh unless `options.skipSync` is true. */
  onRevoked(alias: string, options?: { readonly skipSync?: boolean }): void
  /** Ignore any in-flight status refreshes and tokens after plugin teardown. */
  dispose(): void
}

/**
 * Coordinates quiet-surface skill registration with account status transitions.
 *
 * - Separates synchronous per-alias transition recording (with monotonic epochs) from post-IPC status refreshes so
 *   `runtime.status()` observes updated host connection state without allowing stale callbacks to overwrite newer state.
 * - Ignores duplicate steady-state `ok` or `needs_auth` observations unless a previous refresh or `setConnected()` failed.
 * - Guards concurrent status refreshes with a monotonic generation counter so stale responses cannot overwrite newer state.
 * - Awaits `setConnected()` so rejections are caught, leaves `lastConnected` untouched on failure, and retries on the
 *   next observation.
 */
export function createSkillsSync(input: {
  readonly initialConnected: boolean
  readonly fetchStatuses: () => Promise<readonly AccountStatusState[] | undefined>
  readonly setConnected: (connected: boolean) => void | Promise<void>
}): SkillsSync {
  let generation = 0
  let disposed = false
  let lastConnected = input.initialConnected
  let targetConnected = input.initialConnected
  let pendingRetry = false
  const lastAuthStatus = new Map<string, AuthState["status"]>()
  const inFlight = new Map<string, AuthState["status"]>()
  const epochs = new Map<string, number>()

  const sync = (): void => {
    if (disposed) return
    const seq = ++generation
    void input
      .fetchStatuses()
      .then(async (statuses) => {
        if (disposed || seq !== generation) return
        if (statuses === undefined) {
          pendingRetry = true
          return
        }
        const nextConnected = hasConnectedAccount(statuses)
        targetConnected = nextConnected
        await Promise.resolve(input.setConnected(nextConnected))
        if (disposed || seq !== generation) return
        lastConnected = nextConnected
        pendingRetry = false
      })
      .catch(() => {
        if (!disposed && seq === generation) pendingRetry = true
      })
  }

  const issueToken = (alias: string, previous: AuthState["status"] | undefined, next: AuthState["status"], skipSync = false): SyncToken => {
    const epoch = (epochs.get(alias) ?? 0) + 1
    epochs.set(alias, epoch)
    lastAuthStatus.set(alias, next)
    inFlight.set(alias, next)
    let settled = false
    return {
      commit() {
        if (settled || disposed || epochs.get(alias) !== epoch) return
        settled = true
        inFlight.delete(alias)
        if (!skipSync) sync()
      },
      cancel() {
        if (settled || disposed || epochs.get(alias) !== epoch) return
        settled = true
        inFlight.delete(alias)
        // A cancelled superseding transition may have invalidated an earlier in-flight token whose IPC succeeded.
        pendingRetry = true
        if (previous === undefined) lastAuthStatus.delete(alias)
        else lastAuthStatus.set(alias, previous)
      },
    }
  }

  const applyStatuses = async (statuses: readonly AccountStatusState[], options?: { readonly force?: boolean }): Promise<void> => {
    if (disposed) return
    if (statuses.some((entry) => entry.state === "error") && !hasConnectedAccount(statuses)) {
      generation += 1
      targetConnected = lastConnected
      pendingRetry = true
      return
    }
    const nextConnected = hasConnectedAccount(statuses)
    // Only skip when both settled state and any in-flight target already agree with this observation, unless forced.
    if (options?.force !== true && nextConnected === lastConnected && nextConnected === targetConnected && !pendingRetry) return
    const seq = ++generation
    targetConnected = nextConnected
    try {
      await Promise.resolve(input.setConnected(nextConnected))
      if (disposed || seq !== generation) return
      lastConnected = nextConnected
      pendingRetry = false
    } catch {
      if (!disposed && seq === generation) pendingRetry = true
    }
  }

  return {
    sync,
    applyStatuses,
    observeAuthState(alias, state) {
      if (disposed) return undefined
      // Never let a duplicate observation supersede an unsettled token for the same alias and status (even when retrying).
      if (inFlight.get(alias) === state.status) return undefined
      const previous = lastAuthStatus.get(alias)
      const shouldSync =
        state.status === "needs_auth"
          ? previous !== "needs_auth" || pendingRetry
          : previous === "needs_auth" || !lastConnected || pendingRetry
      if (!shouldSync) return undefined
      return issueToken(alias, previous, state.status)
    },
    observeSignedIn(alias) {
      if (disposed) return { commit() {}, cancel() {} }
      const previous = lastAuthStatus.get(alias)
      return issueToken(alias, previous, "ok")
    },
    onRevoked(alias, options) {
      if (disposed) return
      const previous = lastAuthStatus.get(alias)
      issueToken(alias, previous, "needs_auth", options?.skipSync === true).commit()
    },
    dispose() {
      disposed = true
      generation += 1
    },
  }
}
