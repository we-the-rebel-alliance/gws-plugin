import type { Plugin } from "@opencode/plugin"
import { describe, expect, it, vi } from "vitest"
import { createIntegrationAccounts } from "../../src/accounts.js"
import { manifest } from "../../src/manifest.js"
import { loadConfig } from "../../src/provider/domain/config.js"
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

describe("Way B dynamic accounts", () => {
  it("generates opaque aliases, refuses default, validates profiles, syncs live state, and removes only the named alias", async () => {
    const store = makeStorage()
    const options = { accounts: { work: {} }, audit: { enabled: false } }
    const config = loadConfig(options)
    const ids = integrationIds(config.accounts)
    const { ctx, integrations, reloadIntegration } = makeContext(options, store.storage)
    const removed: string[] = []
    const synced: string[][] = []

    const controller = createIntegrationAccounts(ctx, {
      manifest,
      config,
      integrations: ids,
      onSyncAccounts: (accounts) => synced.push(Object.keys(accounts).sort()),
      onAccountRemoved: (alias) => removed.push(alias),
    })

    // profiles() is safe to pass to register(..., { getAccounts }) BEFORE sync()
    expect(controller.profiles().map((entry) => entry.alias)).toEqual(["work"])
    await controller.sync()
    expect(config.accounts["work"]).toBeDefined()
    expect(ids.get("work")).toBe("gws-work")

    // Refuses reserved "default" alias
    await expect(controller.add({ alias: "default" })).rejects.toMatchObject({ code: "ACCOUNT_INVALID" })

    // Refuses invalid dynamic profile before persisting
    await expect(controller.add({ profile: { enabledServices: ["nonexistent"] } })).rejects.toMatchObject({ code: "ACCOUNT_INVALID" })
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

    // Live state sees both static and dynamic accounts immediately
    expect(config.accounts[first.alias]).toBeDefined()
    expect(ids.get(first.alias)).toBe(`gws-${first.alias}`)
    expect(integrations.has(`gws-${first.alias}`)).toBe(true)
    expect(reloadIntegration).toHaveBeenCalled()

    // Adding a second dynamic account omits optional keys when absent
    const second = await controller.add({})
    expect("label" in second).toBe(false)
    expect("ownerId" in second).toBe(false)
    expect(controller.profiles().map((entry) => entry.alias).sort()).toEqual([first.alias, second.alias, "work"].sort())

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

  it("fails gracefully when the host provides no persistent storage", async () => {
    const options = { accounts: { work: {} }, audit: { enabled: false } }
    const config = loadConfig(options)
    const ids = integrationIds(config.accounts)
    const { ctx } = makeContext(options)

    const controller = createIntegrationAccounts(ctx, { manifest, config, integrations: ids })
    await controller.sync()
    await expect(controller.add({})).rejects.toMatchObject({ code: "UNSUPPORTED" })
    await expect(controller.remove({ alias: "work" })).rejects.toMatchObject({ code: "UNSUPPORTED" })
  })
})
