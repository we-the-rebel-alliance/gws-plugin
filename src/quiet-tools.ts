import type { Plugin } from "@opencode/plugin"
import { createQuietSurface, type QuietSurface } from "@we-the-rebel-alliance/plugin-contract/accounts"

type ToolTransform = Plugin.Context["tool"]["transform"]
type ToolCallback = Parameters<ToolTransform>[0]
type ToolRegistration = Awaited<ReturnType<ToolTransform>>

export interface QuietToolsGate {
  /** Proxy `ctx.tool` to hand to `register()` so tools stay unregistered while disconnected. */
  readonly tool: Plugin.Context["tool"]
  /** Update connection state; registers stored tool callbacks when true and disposes them when false. */
  setConnected(connected: boolean): Promise<void>
  /** Dispose active tool registrations and ignore future transitions. */
  dispose(): Promise<void>
}

/**
 * Gate `ctx.tool.transform` registrations behind connection state so an auto-broker plugin whose organisation has not
 * configured Google Workspace or whose user has not connected offers no tools until connected, while RPC `status`
 * remains reachable.
 */
export async function createQuietToolsGate(input: {
  readonly tool: Plugin.Context["tool"]
  readonly connected: boolean
}): Promise<QuietToolsGate> {
  const callbacks: ToolCallback[] = []
  const activeRegistrations = new Set<ToolRegistration>()
  let disposed = false

  const disposeAllActive = async (): Promise<void> => {
    const items = [...activeRegistrations]
    activeRegistrations.clear()
    for (const reg of items.reverse()) await reg.dispose().catch(() => undefined)
  }

  const surface: QuietSurface = await createQuietSurface({
    connected: input.connected,
    register: async () => {
      try {
        for (const callback of callbacks) {
          const reg = await input.tool.transform(callback)
          if (disposed) {
            await reg.dispose().catch(() => undefined)
            return
          }
          activeRegistrations.add(reg)
        }
      } catch (error) {
        await disposeAllActive()
        throw error
      }
      return disposeAllActive
    },
  })

  const proxiedTool = new Proxy(input.tool, {
    get(target, property, receiver) {
      if (property !== "transform") return Reflect.get(target, property, receiver)
      return async (callback: ToolCallback) => {
        callbacks.push(callback)
        let ownReg: ToolRegistration | undefined
        if (!disposed && surface.active) {
          ownReg = await target.transform(callback)
          if (disposed || !surface.active) {
            await ownReg.dispose().catch(() => undefined)
            ownReg = undefined
          } else {
            activeRegistrations.add(ownReg)
          }
        }
        return {
          async dispose() {
            const index = callbacks.indexOf(callback)
            if (index !== -1) callbacks.splice(index, 1)
            if (ownReg !== undefined) {
              activeRegistrations.delete(ownReg)
              const reg = ownReg
              ownReg = undefined
              await reg.dispose().catch(() => undefined)
            }
          },
        }
      }
    },
  })

  return {
    tool: proxiedTool,
    async setConnected(connected: boolean) {
      if (disposed) return
      await surface.setConnected(connected)
    },
    async dispose() {
      if (disposed) return
      disposed = true
      await surface.dispose()
      await disposeAllActive()
    },
  }
}
