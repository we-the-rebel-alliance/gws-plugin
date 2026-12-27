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
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

type StatusItem = { readonly state: "ready" | "needs_sign_in" | "error" }

describe("createSkillsSync", () => {
  it("does not poll status on repeated ok or repeated needs_auth observations", async () => {
    const fetchStatuses = vi.fn<() => Promise<readonly StatusItem[] | undefined>>(async () => [{ state: "ready" }])
    const setConnected = vi.fn()
    const sync = createSkillsSync({ initialConnected: true, fetchStatuses, setConnected })

    sync.onAuthState("work", { status: "ok" })
    sync.onAuthState("work", { status: "ok" })
    await flush()
    expect(fetchStatuses).toHaveBeenCalledTimes(0)
    expect(setConnected).toHaveBeenCalledTimes(0)

    fetchStatuses.mockResolvedValueOnce([{ state: "needs_sign_in" }])
    sync.onAuthState("work", { status: "needs_auth", code: "AUTH_REQUIRED", message: "sign in" })
    await flush()
    expect(fetchStatuses).toHaveBeenCalledTimes(1)
    expect(setConnected).toHaveBeenLastCalledWith(false)

    sync.onAuthState("work", { status: "needs_auth", code: "AUTH_REQUIRED", message: "sign in again" })
    await flush()
    expect(fetchStatuses).toHaveBeenCalledTimes(1)

    fetchStatuses.mockResolvedValueOnce([{ state: "ready" }])
    sync.onAuthState("work", { status: "ok" })
    await flush()
    expect(fetchStatuses).toHaveBeenCalledTimes(2)
    expect(setConnected).toHaveBeenLastCalledWith(true)
  })

  it("refreshes once on ok when initial status failed and the surface started disconnected", async () => {
    const fetchStatuses = vi.fn(async () => [{ state: "ready" as const }])
    const setConnected = vi.fn()
    const sync = createSkillsSync({ initialConnected: false, fetchStatuses, setConnected })

    sync.onAuthState("work", { status: "ok" })
    await flush()
    expect(fetchStatuses).toHaveBeenCalledTimes(1)
    expect(setConnected).toHaveBeenLastCalledWith(true)

    sync.onAuthState("work", { status: "ok" })
    await flush()
    expect(fetchStatuses).toHaveBeenCalledTimes(1)
  })

  it("discards stale out-of-order status responses and ignores transient errors", async () => {
    const first = deferred<readonly { readonly state: "ready" | "needs_sign_in" | "error" }[] | undefined>()
    const second = deferred<readonly { readonly state: "ready" | "needs_sign_in" | "error" }[] | undefined>()
    const fetchStatuses = vi
      .fn()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("temporary"))
    const setConnected = vi.fn()
    const sync = createSkillsSync({ initialConnected: false, fetchStatuses, setConnected })

    sync.onRevoked("work")
    sync.onSignedIn("work")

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

  it("catches rejected setConnected promises and retries on the next ok observation", async () => {
    const fetchStatuses = vi.fn<() => Promise<readonly StatusItem[] | undefined>>(async () => [{ state: "ready" }])
    const setConnected = vi.fn<(connected: boolean) => Promise<void>>().mockRejectedValueOnce(new Error("register failed")).mockResolvedValueOnce(undefined)
    const sync = createSkillsSync({ initialConnected: false, fetchStatuses, setConnected })

    sync.onAuthState("work", { status: "ok" })
    await flush()
    expect(setConnected).toHaveBeenCalledTimes(1)

    sync.onAuthState("work", { status: "ok" })
    await flush()
    expect(fetchStatuses).toHaveBeenCalledTimes(2)
    expect(setConnected).toHaveBeenCalledTimes(2)
    expect(setConnected).toHaveBeenLastCalledWith(true)
  })

  it("keeps skills registered when one account disconnects while another remains ready", async () => {
    const fetchStatuses = vi.fn<() => Promise<readonly StatusItem[] | undefined>>(async () => [{ state: "needs_sign_in" }, { state: "ready" }])
    const setConnected = vi.fn()
    const sync = createSkillsSync({ initialConnected: true, fetchStatuses, setConnected })

    sync.onAuthState("personal", { status: "ok" })
    sync.onAuthState("work", { status: "ok" })
    await flush()
    expect(fetchStatuses).toHaveBeenCalledTimes(0)

    sync.onAuthState("personal", { status: "needs_auth", code: "AUTH_REQUIRED", message: "expired" })
    await flush()
    expect(fetchStatuses).toHaveBeenCalledTimes(1)
    expect(setConnected).toHaveBeenLastCalledWith(true)

    sync.onAuthState("personal", { status: "needs_auth", code: "AUTH_REQUIRED", message: "expired" })
    sync.onAuthState("work", { status: "ok" })
    await flush()
    expect(fetchStatuses).toHaveBeenCalledTimes(1)
  })

  it("ignores in-flight refreshes after dispose", async () => {
    const pending = deferred<readonly { readonly state: "ready" | "needs_sign_in" | "error" }[] | undefined>()
    const setConnected = vi.fn()
    const sync = createSkillsSync({ initialConnected: false, fetchStatuses: () => pending.promise, setConnected })

    sync.onSignedIn("work")
    sync.dispose()
    pending.resolve([{ state: "ready" }])
    await flush()
    expect(setConnected).toHaveBeenCalledTimes(0)
  })
})
