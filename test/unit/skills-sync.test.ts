import { describe, expect, it, vi } from "vitest"
import { createSkillsSync } from "../../src/skills-sync.js"

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 6; i += 1) await Promise.resolve()
}

type StatusItem = { readonly state: "ready" | "needs_sign_in" | "error" }

describe("createSkillsSync", () => {
  it("does not poll status on repeated ok or repeated needs_auth observations", async () => {
    const fetchStatuses = vi.fn<() => Promise<readonly StatusItem[] | undefined>>(async () => [{ state: "ready" }])
    const setConnected = vi.fn()
    const sync = createSkillsSync({ initialConnected: true, fetchStatuses, setConnected })

    expect(sync.observeAuthState("work", { status: "ok" })).toBeUndefined()
    expect(sync.observeAuthState("work", { status: "ok" })).toBeUndefined()
    await flush()
    expect(fetchStatuses).toHaveBeenCalledTimes(0)
    expect(setConnected).toHaveBeenCalledTimes(0)

    fetchStatuses.mockResolvedValueOnce([{ state: "needs_sign_in" }])
    const disconnect = sync.observeAuthState("work", { status: "needs_auth", code: "AUTH_REQUIRED", message: "sign in" })
    expect(disconnect).toBeDefined()
    // A duplicate observation while the first report is in flight does not supersede its token.
    expect(sync.observeAuthState("work", { status: "needs_auth", code: "AUTH_REQUIRED", message: "sign in again" })).toBeUndefined()
    // Refresh has not fired yet until commit() runs after host status finishes updating.
    expect(fetchStatuses).toHaveBeenCalledTimes(0)
    disconnect?.commit()
    await flush()
    expect(fetchStatuses).toHaveBeenCalledTimes(1)
    expect(setConnected).toHaveBeenLastCalledWith(false)

    expect(sync.observeAuthState("work", { status: "needs_auth", code: "AUTH_REQUIRED", message: "still out" })).toBeUndefined()
    await flush()
    expect(fetchStatuses).toHaveBeenCalledTimes(1)

    fetchStatuses.mockResolvedValueOnce([{ state: "ready" }])
    sync.observeAuthState("work", { status: "ok" })?.commit()
    await flush()
    expect(fetchStatuses).toHaveBeenCalledTimes(2)
    expect(setConnected).toHaveBeenLastCalledWith(true)
  })

  it("refreshes once on ok when initial status failed and the surface started disconnected", async () => {
    const fetchStatuses = vi.fn<() => Promise<readonly StatusItem[] | undefined>>(async () => [{ state: "ready" }])
    const setConnected = vi.fn()
    const sync = createSkillsSync({ initialConnected: false, fetchStatuses, setConnected })

    sync.observeAuthState("work", { status: "ok" })?.commit()
    await flush()
    expect(fetchStatuses).toHaveBeenCalledTimes(1)
    expect(setConnected).toHaveBeenLastCalledWith(true)

    expect(sync.observeAuthState("work", { status: "ok" })).toBeUndefined()
    await flush()
    expect(fetchStatuses).toHaveBeenCalledTimes(1)
  })

  it("discards stale transitions across observeAuthState, observeSignedIn, and onRevoked", async () => {
    const fetchStatuses = vi.fn<() => Promise<readonly StatusItem[] | undefined>>(async () => [{ state: "ready" }])
    const setConnected = vi.fn()
    const sync = createSkillsSync({ initialConnected: true, fetchStatuses, setConnected })

    const staleDisconnect = sync.observeAuthState("work", { status: "needs_auth", code: "AUTH_REQUIRED", message: "expired" })
    const signIn = sync.observeSignedIn("work")
    staleDisconnect?.commit()
    await flush()
    expect(fetchStatuses).toHaveBeenCalledTimes(0)

    const newerRevoke = sync.observeAuthState("work", { status: "needs_auth", code: "AUTH_REQUIRED", message: "revoked" })
    signIn.commit()
    await flush()
    expect(fetchStatuses).toHaveBeenCalledTimes(0)

    fetchStatuses.mockResolvedValueOnce([{ state: "needs_sign_in" }])
    newerRevoke?.commit()
    await flush()
    expect(fetchStatuses).toHaveBeenCalledTimes(1)
    expect(setConnected).toHaveBeenLastCalledWith(false)

    // A late sign-in token cannot overwrite an explicit revoke.
    const lateSignIn = sync.observeSignedIn("work")
    fetchStatuses.mockResolvedValueOnce([{ state: "needs_sign_in" }])
    sync.onRevoked("work")
    lateSignIn.commit()
    await flush()
    expect(fetchStatuses).toHaveBeenCalledTimes(2)
    expect(setConnected).toHaveBeenLastCalledWith(false)
  })

  it("rolls back latch and schedules retry when a superseding token is cancelled after abort", async () => {
    const fetchStatuses = vi.fn<() => Promise<readonly StatusItem[] | undefined>>(async () => [{ state: "needs_sign_in" }])
    const setConnected = vi.fn()
    const sync = createSkillsSync({ initialConnected: true, fetchStatuses, setConnected })

    const aborted = sync.observeAuthState("work", { status: "needs_auth", code: "AUTH_REQUIRED", message: "aborted" })
    aborted?.cancel()
    aborted?.commit()
    await flush()
    expect(fetchStatuses).toHaveBeenCalledTimes(0)

    sync.observeAuthState("work", { status: "needs_auth", code: "AUTH_REQUIRED", message: "real" })?.commit()
    await flush()
    expect(fetchStatuses).toHaveBeenCalledTimes(1)
    expect(setConnected).toHaveBeenLastCalledWith(false)

    // Interleaving: token1(needs_auth) superseded by token2(ok), token2 cancels, token1 commits (dropped), next needs_auth retries.
    fetchStatuses.mockResolvedValueOnce([{ state: "ready" }])
    sync.observeAuthState("work", { status: "ok" })?.commit()
    await flush()
    expect(fetchStatuses).toHaveBeenCalledTimes(2)

    const call1 = sync.observeAuthState("work", { status: "needs_auth", code: "AUTH_REQUIRED", message: "call1" })
    const call2 = sync.observeAuthState("work", { status: "ok" })
    call2?.cancel()
    call1?.commit()
    await flush()
    expect(fetchStatuses).toHaveBeenCalledTimes(2)

    fetchStatuses.mockResolvedValueOnce([{ state: "needs_sign_in" }])
    const call3 = sync.observeAuthState("work", { status: "needs_auth", code: "AUTH_REQUIRED", message: "retry" })
    expect(call3).toBeDefined()
    call3?.commit()
    await flush()
    expect(fetchStatuses).toHaveBeenCalledTimes(3)
    expect(setConnected).toHaveBeenLastCalledWith(false)
  })

  it("does not supersede an in-flight token for the same alias and status when pendingRetry is true", async () => {
    const fetchStatuses = vi
      .fn<() => Promise<readonly StatusItem[] | undefined>>()
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce([{ state: "needs_sign_in" }])
    const setConnected = vi.fn()
    const sync = createSkillsSync({ initialConnected: true, fetchStatuses, setConnected })

    // Trigger a transient failure so pendingRetry becomes true.
    sync.observeAuthState("work", { status: "needs_auth", code: "AUTH_REQUIRED", message: "first" })?.commit()
    await flush()
    expect(fetchStatuses).toHaveBeenCalledTimes(1)

    const inFlightCall = sync.observeAuthState("work", { status: "needs_auth", code: "AUTH_REQUIRED", message: "second" })
    expect(inFlightCall).toBeDefined()
    // Parallel duplicate with the same status must not supersede inFlightCall.
    expect(sync.observeAuthState("work", { status: "needs_auth", code: "AUTH_REQUIRED", message: "duplicate" })).toBeUndefined()

    inFlightCall?.commit()
    await flush()
    expect(fetchStatuses).toHaveBeenCalledTimes(2)
    expect(setConnected).toHaveBeenLastCalledWith(false)
  })

  it("discards stale out-of-order status responses and ignores transient errors", async () => {
    const first = deferred<readonly StatusItem[] | undefined>()
    const second = deferred<readonly StatusItem[] | undefined>()
    const fetchStatuses = vi
      .fn<() => Promise<readonly StatusItem[] | undefined>>()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("temporary"))
    const setConnected = vi.fn()
    const sync = createSkillsSync({ initialConnected: false, fetchStatuses, setConnected })

    sync.onRevoked("work")
    sync.observeSignedIn("work").commit()

    second.resolve([{ state: "ready" }])
    await flush()
    expect(setConnected).toHaveBeenCalledTimes(1)
    expect(setConnected).toHaveBeenLastCalledWith(true)

    first.resolve([{ state: "needs_sign_in" }])
    await flush()
    expect(setConnected).toHaveBeenCalledTimes(1)

    sync.sync()
    await flush()
    sync.sync()
    await flush()
    expect(setConnected).toHaveBeenCalledTimes(1)
  })

  it("catches rejected setConnected(true) and setConnected(false) and retries on the next observation", async () => {
    const fetchStatuses = vi.fn<() => Promise<readonly StatusItem[] | undefined>>(async () => [{ state: "ready" }])
    const setConnected = vi
      .fn<(connected: boolean) => Promise<void>>()
      .mockRejectedValueOnce(new Error("register failed"))
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("unregister failed"))
      .mockResolvedValueOnce(undefined)
    const sync = createSkillsSync({ initialConnected: false, fetchStatuses, setConnected })

    sync.observeAuthState("work", { status: "ok" })?.commit()
    await flush()
    expect(setConnected).toHaveBeenCalledTimes(1)

    sync.observeAuthState("work", { status: "ok" })?.commit()
    await flush()
    expect(fetchStatuses).toHaveBeenCalledTimes(2)
    expect(setConnected).toHaveBeenCalledTimes(2)
    expect(setConnected).toHaveBeenLastCalledWith(true)

    fetchStatuses.mockResolvedValue([{ state: "needs_sign_in" }])
    sync.observeAuthState("work", { status: "needs_auth", code: "AUTH_REQUIRED", message: "expired" })?.commit()
    await flush()
    expect(setConnected).toHaveBeenCalledTimes(3)

    sync.observeAuthState("work", { status: "needs_auth", code: "AUTH_REQUIRED", message: "expired" })?.commit()
    await flush()
    expect(fetchStatuses).toHaveBeenCalledTimes(4)
    expect(setConnected).toHaveBeenCalledTimes(4)
    expect(setConnected).toHaveBeenLastCalledWith(false)
  })

  it("keeps skills registered when one account disconnects while another remains ready", async () => {
    const fetchStatuses = vi.fn<() => Promise<readonly StatusItem[] | undefined>>(async () => [{ state: "needs_sign_in" }, { state: "ready" }])
    const setConnected = vi.fn()
    const sync = createSkillsSync({ initialConnected: true, fetchStatuses, setConnected })

    expect(sync.observeAuthState("personal", { status: "ok" })).toBeUndefined()
    expect(sync.observeAuthState("work", { status: "ok" })).toBeUndefined()
    await flush()
    expect(fetchStatuses).toHaveBeenCalledTimes(0)

    sync.observeAuthState("personal", { status: "needs_auth", code: "AUTH_REQUIRED", message: "expired" })?.commit()
    await flush()
    expect(fetchStatuses).toHaveBeenCalledTimes(1)
    expect(setConnected).toHaveBeenCalledTimes(1)
    expect(setConnected).toHaveBeenLastCalledWith(true)

    expect(sync.observeAuthState("personal", { status: "needs_auth", code: "AUTH_REQUIRED", message: "expired" })).toBeUndefined()
    expect(sync.observeAuthState("work", { status: "ok" })).toBeUndefined()
    await flush()
    expect(fetchStatuses).toHaveBeenCalledTimes(1)
  })

  it("ignores in-flight refreshes and pending tokens after dispose", async () => {
    const pending = deferred<readonly StatusItem[] | undefined>()
    const setConnected = vi.fn()
    const sync = createSkillsSync({ initialConnected: false, fetchStatuses: () => pending.promise, setConnected })

    const signIn = sync.observeSignedIn("work")
    sync.dispose()
    signIn.commit()
    pending.resolve([{ state: "ready" }])
    await flush()
    expect(setConnected).toHaveBeenCalledTimes(0)
  })
})
