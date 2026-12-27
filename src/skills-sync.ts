import { hasConnectedAccount } from "@we-the-rebel-alliance/plugin-contract/accounts"
import type { AuthState } from "./provider/domain/auth-state.js"

type AccountStatusState = { readonly state: "ready" | "needs_sign_in" | "error" }

export interface SkillsSync {
  /** Trigger a status refresh unconditionally (e.g. after explicit sign-in or revoke). */
  sync(): void
  /** Trigger a status refresh only when an account's auth state transitions across connected/disconnected. */
  onAuthState(alias: string, state: AuthState): void
  /** Record explicit sign-in completion and refresh registered skills. */
  onSignedIn(alias: string): void
  /** Record explicit account revocation and refresh registered skills. */
  onRevoked(alias: string): void
  /** Ignore any in-flight status refreshes after plugin teardown. */
  dispose(): void
}

/**
 * Coordinates quiet-surface skill registration with account status transitions.
 *
 * - Ignores repeated steady-state `ok` or `needs_auth` observations so normal calls do not probe `runtime.status()`.
 * - Guards concurrent status refreshes with a monotonic generation counter so stale responses cannot overwrite newer state.
 * - Preserves the current skill-surface state when a refresh returns `undefined` (transient error) instead of tearing down skills.
 */
export function createSkillsSync(input: {
  readonly initialConnected: boolean
  readonly fetchStatuses: () => Promise<readonly AccountStatusState[] | undefined>
  readonly setConnected: (connected: boolean) => void | Promise<void>
}): SkillsSync {
  let generation = 0
  let disposed = false
  let lastConnected = input.initialConnected
  const lastAuthStatus = new Map<string, AuthState["status"]>()

  const sync = (): void => {
    if (disposed) return
    const seq = ++generation
    void input
      .fetchStatuses()
      .then(async (statuses) => {
        if (disposed || seq !== generation || statuses === undefined) return
        const nextConnected = hasConnectedAccount(statuses)
        await Promise.resolve(input.setConnected(nextConnected))
        if (disposed || seq !== generation) return
        lastConnected = nextConnected
      })
      .catch(() => undefined)
  }

  return {
    sync,
    onAuthState(alias, state) {
      if (disposed) return
      const previous = lastAuthStatus.get(alias)
      lastAuthStatus.set(alias, state.status)
      if (state.status === "needs_auth") {
        if (previous !== "needs_auth") sync()
        return
      }
      if (previous === "needs_auth" || !lastConnected) sync()
    },
    onSignedIn(alias) {
      if (disposed) return
      lastAuthStatus.set(alias, "ok")
      sync()
    },
    onRevoked(alias) {
      if (disposed) return
      lastAuthStatus.set(alias, "needs_auth")
      sync()
    },
    dispose() {
      disposed = true
      generation += 1
    },
  }
}
