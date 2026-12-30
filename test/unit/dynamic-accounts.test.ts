import type { Plugin } from "@opencode/plugin"
import { describe, expect, it, vi } from "vitest"
import { createIntegrationAccounts, integrationAuthReporter, integrationTokenProvider } from "../../src/accounts.js"
import { accountsAddHandler, accountsRemoveHandler } from "../../src/handlers/accounts-dynamic.js"
import { manifest } from "../../src/manifest.js"
import { loadConfig, resolveDynamicProfile } from "../../src/provider/domain/config.js"
import { integrationIds } from "../../src/provider/auth/google.js"

function makeStorage(initial: Record<string, unknown> = {}) {
  const data = new Map<string, unknown>(Object.entries(initial))
  return {
    data,
    storage: {
      async get(key: string) {
        return data.get(key)
      },
      async set(key: string, value: unknown) {
        data.set(key, value)
      },
    },
  }
}

function makeContext(options: Record<string, unknown>, storage?: { get(key: string): Promise<unknown>; set(key: string, value: unknown): Promise<void> }) {
  const integrations = new Map<string, { id: string; name: string }>()
  const methods: unknown[] = []
  const reloadIntegration = vi.fn(async () => undefined)
  const reloadMcp = vi.fn(async () => undefined)
  const ctx = {
    options,
    integration: {
      transform: async (cb: (editor: unknown) => void) => {
        cb({
          update(id: string, fn: (item: { id: string; name: string }) => void) {
            const item = integrations.get(id) ?? { id, name: id }
            fn(item)
            integrations.set(id, item)
          },
          remove(id: string) {
            integrations.delete(id)
          },
          method: {
            update(input: unknown) {
              methods.push(input)
            },
          },
        })
      },
      reload: reloadIntegration,
      connection: {
        active: async () => undefined,
        resolve: async () => undefined,
        status: async () => undefined,
      },
      get: async () => ({ data: { connections: [] } }),
    },
    mcp: {
      transform: async () => undefined,
      reload: reloadMcp,
    },
    ...(storage === undefined ? {} : { storage }),
  } as unknown as Plugin.Context
  return { ctx, integrations, methods, reloadIntegration, reloadMcp }
}

describe("dynamic accounts", () => {
  it("generates opaque aliases, refuses default, validates profiles, syncs live state, and removes only the named alias", async () => {
    const store = makeStorage()
    const options = { accounts: { work: {} }, audit: { enabled: false } }
    const config = loadConfig(options)
    const ids = integrationIds(config.accounts)
    const { ctx, integrations, methods, reloadIntegration } = makeContext(options, store.storage)
    const removed: string[] = []
    const synced: string[][] = []

    const controller = createIntegrationAccounts(ctx, {
      manifest,
      config,
      integrations: ids,
      onSyncAccounts: (accounts) => synced.push(Object.keys(accounts).sort()),
      onAccountRemoved: (alias) => {
        removed.push(alias)
      },
    })

    // profiles() is safe to pass to register(..., { getAccounts }) BEFORE sync()
    expect(controller.profiles().map((entry) => entry.alias)).toEqual(["work"])
    await controller.sync()
    expect(config.accounts["work"]).toBeDefined()
    expect(ids.get("work")).toBe("gws-work")

    // Refuses reserved "default" alias even when profile is invalid
    await expect(controller.add({ alias: "default", profile: { enabledServices: ["nonexistent"] } })).rejects.toMatchObject({ code: "ACCOUNT_INVALID" })

    // Refuses invalid dynamic profile and explicit null before persisting
    await expect(controller.add({ profile: { enabledServices: ["nonexistent"] } })).rejects.toMatchObject({ code: "ACCOUNT_INVALID" })
    await expect(controller.add({ profile: null as unknown as Record<string, unknown> })).rejects.toMatchObject({ code: "ACCOUNT_INVALID" })
    expect(() => resolveDynamicProfile("a123456789abc", null, config)).toThrow(/ACCOUNT_INVALID/)
    expect(store.data.get("accounts.dynamic.v1")).toBeUndefined()

    // Adds an account with an opaque generated alias ("a" + 12 hex chars) and strict output (no undefined keys)
    const first = await controller.add({ label: "alice@example.test", ownerId: "mailto:alice@example.test" })
    expect(first.alias).toMatch(/^a[0-9a-f]{12}$/u)
    expect(first.alias).not.toBe("default")
    expect(first.name).toBe(`gws-${first.alias}`)
    expect(first.label).toBe("alice@example.test")
    expect(first.ownerId).toBe("mailto:alice@example.test")
    expect(first.problems).toEqual([])
    for (const value of Object.values(first)) expect(value).not.toBeUndefined()

    // Live state sees both static and dynamic accounts immediately, including registered OAuth method
    expect(config.accounts[first.alias]).toBeDefined()
    expect(ids.get(first.alias)).toBe(`gws-${first.alias}`)
    expect(integrations.has(`gws-${first.alias}`)).toBe(true)
    expect(methods.some((entry) => (entry as { integrationID?: string }).integrationID === `gws-${first.alias}`)).toBe(true)
    expect(reloadIntegration).toHaveBeenCalled()

    // Adding a second dynamic account omits optional keys when absent and registers its OAuth method
    const second = await controller.add({})
    expect("label" in second).toBe(false)
    expect("ownerId" in second).toBe(false)
    expect(methods.some((entry) => (entry as { integrationID?: string }).integrationID === `gws-${second.alias}`)).toBe(true)
    expect(controller.profiles().map((entry) => entry.alias).sort()).toEqual([first.alias, second.alias, "work"].sort())

    // Simulated restart: a fresh controller registers OAuth methods for persisted profile-less dynamic accounts during sync()
    const restartConfig = loadConfig(options)
    const restartIds = integrationIds(restartConfig.accounts)
    const restartCtx = makeContext(options, store.storage)
    const restartController = createIntegrationAccounts(restartCtx.ctx, { manifest, config: restartConfig, integrations: restartIds })
    await restartController.sync()
    expect(restartCtx.methods.some((entry) => (entry as { integrationID?: string }).integrationID === `gws-${first.alias}`)).toBe(true)
    expect(restartCtx.methods.some((entry) => (entry as { integrationID?: string }).integrationID === `gws-${second.alias}`)).toBe(true)

    // Duplicate alias rejected
    await expect(controller.add({ alias: first.alias })).rejects.toMatchObject({ code: "ACCOUNT_DUPLICATE" })
    // Static alias cannot be removed dynamically
    await expect(controller.remove({ alias: "work" })).rejects.toMatchObject({ code: "ACCOUNT_STATIC" })
    // Unknown alias rejected
    await expect(controller.remove({ alias: "nobodyhere" })).rejects.toMatchObject({ code: "ACCOUNT_UNKNOWN" })

    // Removing first leaves work and second live
    const gone = await controller.remove({ alias: first.alias })
    expect(gone).toEqual({ alias: first.alias, name: `gws-${first.alias}`, removed: true, problems: [] })
    expect(removed).toEqual([first.alias])
    expect(config.accounts[first.alias]).toBeUndefined()
    expect(ids.has(first.alias)).toBe(false)
    expect(integrations.has(`gws-${first.alias}`)).toBe(false)
    expect(config.accounts["work"]).toBeDefined()
    expect(config.accounts[second.alias]).toBeDefined()
    expect(integrations.has(`gws-${second.alias}`)).toBe(true)
    expect(synced.length).toBeGreaterThanOrEqual(4)
  })

  it("adds a dynamic account when the top-level permission access is explicitly all", async () => {
    const store = makeStorage()
    const options = { access: "all", accounts: { work: {} }, audit: { enabled: false } }
    const config = loadConfig(options)
    const ids = integrationIds(config.accounts)
    const { ctx } = makeContext(options, store.storage)
    const controller = createIntegrationAccounts(ctx, { manifest, config, integrations: ids })
    await controller.sync()
    const added = await controller.add({})
    expect(added.problems).toEqual([])
    expect(config.accounts[added.alias]?.access).toBe("read")
    expect(config.accounts[added.alias]?.accessSpecified).toBe(true)
  })

  it("fails gracefully when the host provides no persistent storage and maps UNSUPPORTED cleanly", async () => {
    const options = { accounts: { work: {} }, audit: { enabled: false } }
    const config = loadConfig(options)
    const ids = integrationIds(config.accounts)
    const { ctx } = makeContext(options)

    const controller = createIntegrationAccounts(ctx, { manifest, config, integrations: ids })
    await controller.sync()
    await expect(controller.add({})).rejects.toMatchObject({ code: "UNSUPPORTED" })
    await expect(controller.remove({ alias: "work" })).rejects.toMatchObject({ code: "UNSUPPORTED" })

    const addNoop = accountsAddHandler(undefined)
    const removeNoop = accountsRemoveHandler(undefined)
    const stubCall = { account: "*", sessionID: "s1", signal: new AbortController().signal, progress: () => undefined, bus: { emit: () => undefined }, unguardedAgents: async () => [] }
    await expect(addNoop.run({}, stubCall as never)).rejects.toMatchObject({ refusal: { code: "INPUT_INVALID" } })
    await expect(removeNoop.run({ alias: "work" }, stubCall as never)).rejects.toMatchObject({ refusal: { code: "INPUT_INVALID" } })
  })

  it("serialises concurrent remove/add on the same alias, awaits onAccountRemoved, and guards dispose", async () => {
    const store = makeStorage()
    const options = { accounts: { work: {} }, audit: { enabled: false } }
    const config = loadConfig(options)
    const ids = integrationIds(config.accounts)
    const { ctx } = makeContext(options, store.storage)
    const events: string[] = []
    const problemSnapshots: number[] = []
    let releaseRemove!: () => void
    const removeGate = new Promise<void>((resolve) => {
      releaseRemove = resolve
    })

    const controller = createIntegrationAccounts(ctx, {
      manifest,
      config,
      integrations: ids,
      onProblemsChanged: (problems) => problemSnapshots.push(problems.length),
      onAccountRemoved: async (alias) => {
        events.push(`remove-start:${alias}`)
        await removeGate
        events.push(`remove-end:${alias}`)
      },
      onSyncAccounts: (accounts) => {
        events.push(`sync:${Object.keys(accounts).sort().join(",")}`)
      },
    })
    await controller.sync()
    await controller.add({ alias: "a1" })
    events.length = 0

    const removing = controller.remove({ alias: "a1" })
    const readding = controller.add({ alias: "a1" })
    await Promise.resolve()
    releaseRemove()
    await removing
    await readding

    expect(events.indexOf("remove-end:a1")).toBeGreaterThan(-1)
    expect(events.indexOf("remove-end:a1")).toBeLessThan(events.lastIndexOf("sync:a1,work"))
    expect(config.accounts["a1"]).toBeDefined()
    expect(problemSnapshots.length).toBeGreaterThanOrEqual(2)

    await controller.dispose()
    await expect(controller.add({ alias: "a2" })).rejects.toMatchObject({ code: "UNAVAILABLE" })
  })

  it("invalidates stale reportAuthState calls after forget and exposes tokenProvider.invalidate", async () => {
    const options = { accounts: { work: {} }, audit: { enabled: false } }
    const config = loadConfig(options)
    const ids = integrationIds(config.accounts)
    const statusCalls: unknown[] = []
    let releaseActive!: () => void
    const activeGate = new Promise<void>((resolve) => {
      releaseActive = resolve
    })
    const ctx = {
      options,
      integration: {
        connection: {
          active: async () => {
            await activeGate
            return { type: "credential", id: "cred-1" }
          },
          resolve: async () => undefined,
          status: async (payload: unknown) => {
            statusCalls.push(payload)
          },
        },
        get: async () => ({ data: { connections: [] } }),
      },
    } as unknown as Plugin.Context

    const reporter = integrationAuthReporter(ctx, config, ids)
    const inFlight = reporter("work", { status: "needs_auth", code: "AUTH_REQUIRED", message: "re-auth" })
    reporter.forget("work")
    releaseActive()
    await inFlight
    expect(statusCalls).toEqual([])

    const tokenProvider = integrationTokenProvider(ctx, config, ids)
    expect(typeof tokenProvider.invalidate).toBe("function")
    expect(() => tokenProvider.invalidate("work")).not.toThrow()
  })

  it("does not mutate live state when dispose races with an in-flight sync", async () => {
    const store = makeStorage({
      "accounts.dynamic.v1": [{ alias: "a0123456789ab", addedAt: "2026-12-27T00:00:00.000Z" }],
    })
    const options = { accounts: { work: {} }, audit: { enabled: false } }
    const config = loadConfig(options)
    const ids = integrationIds(config.accounts)
    let markEntered!: () => void
    const enteredGet = new Promise<void>((resolve) => {
      markEntered = resolve
    })
    let releaseGet!: () => void
    const getGate = new Promise<void>((resolve) => {
      releaseGet = resolve
    })
    const { ctx } = makeContext(options, {
      async get(key) {
        markEntered()
        await getGate
        return store.storage.get(key)
      },
      async set(key, value) {
        return store.storage.set(key, value)
      },
    })
    const controller = createIntegrationAccounts(ctx, { manifest, config, integrations: ids })
    const syncing = controller.sync()
    await enteredGet
    const disposing = controller.dispose()
    releaseGet()
    await syncing
    await disposing
    expect(config.accounts["a0123456789ab"]).toBeUndefined()
  })
})
