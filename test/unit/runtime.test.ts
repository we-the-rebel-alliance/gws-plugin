import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { CallContext } from "../../src/provider/accounts.js"
import { GWS_TARGETS, GWS_VERSION, gwsTarget } from "../../src/provider/domain/backend.js"
import { GwsError } from "../../src/provider/domain/errors.js"
import { currentPlatform } from "../../src/provider/process/binary.js"
import { testRuntime } from "../support/config.js"

const root = join(import.meta.dirname, "..", "..")
const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string }
const platform = currentPlatform()
const target = gwsTarget(platform)
const manifest = JSON.parse(readFileSync(join(root, "manifest", "native.json"), "utf8")) as {
  modules: { gws: Record<string, { name: string; url: string }> }
}
if (target === undefined) throw new Error("these tests need a supported platform")
const asset = manifest.modules.gws[target]!
const gzip = readFileSync(join(root, "native", asset.name))
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex")
const call: CallContext = { sessionId: "ses_runtime", agentId: "build" }

/** The network seam: serves the committed pinned gzip for the asset URL and records every request. */
function servingNative(calls: string[]): typeof fetch {
  return (async (input: Request | URL | string) => {
    calls.push(String(input))
    return new Response(new Uint8Array(gzip) as unknown as BodyInit, { status: 200 })
  }) as typeof fetch
}

async function refusalOf(promise: Promise<unknown>): Promise<GwsError> {
  try {
    await promise
  } catch (error) {
    if (error instanceof GwsError) return error
    throw error
  }
  throw new Error("expected a GwsError refusal")
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("the runtime download gate", () => {
  it.each(["read-only", "ask-changes"] as const)("refuses an operation at access %s without downloading and names /gws-install", async (access) => {
    const calls: string[] = []
    vi.stubGlobal("fetch", servingNative(calls))
    const runtime = await testRuntime({ access, binary: {} })
    try {
      const error = await refusalOf(runtime.read({ operation: "gmail.users.getProfile", params: { userId: "me" }, account: "personal" } as never, call))
      expect(error.code).toBe("GWS_UNAVAILABLE")
      expect(error.message).toContain(`gws is not installed yet, and automatic download is disabled at access "${access}"`)
      expect(error.next).toContain("/gws-install")
      expect(error.next).toContain("binary.path")
      expect(calls).toEqual([])
      expect(runtime.binary).toBe("")
    } finally {
      await runtime.close()
    }
  })

  it("allows the first-use download for an operation at access all", async () => {
    const calls: string[] = []
    vi.stubGlobal("fetch", servingNative(calls))
    const runtime = await testRuntime({ access: "all", binary: {} })
    try {
      await expect(runtime.read({ operation: "not.a.real.operation", account: "personal" } as never, call)).rejects.toThrow(/^OPERATION_UNKNOWN:/)
      expect(calls).toEqual([asset.url])
      const installed = join(runtime.paths.cacheDir, "native", `v${version}`, "gws", target, "gws")
      expect(existsSync(installed)).toBe(true)
      expect(sha256(readFileSync(installed))).toBe(GWS_TARGETS[target]!.sha256)
    } finally {
      await runtime.close()
    }
  })

  it("status never downloads and reports the missing binary as a problem", async () => {
    const calls: string[] = []
    vi.stubGlobal("fetch", servingNative(calls))
    const runtime = await testRuntime({ access: "all", binary: {} })
    try {
      const status = await runtime.status()
      expect(calls).toEqual([])
      expect(status.binary.path).toBe("")
      expect(status.binary.version).toBe("unknown")
      expect(status.binary.problem).toMatch(/^GWS_UNAVAILABLE: gws is not installed yet\..*\/gws-install/)
      expect(existsSync(join(runtime.paths.cacheDir, "native"))).toBe(false)
    } finally {
      await runtime.close()
    }
  })

  it.each(["ask-changes", "read-only"] as const)("runtime.install downloads and verifies the pinned gzip at access %s", async (access) => {
    const calls: string[] = []
    vi.stubGlobal("fetch", servingNative(calls))
    const runtime = await testRuntime({ access, binary: {} })
    try {
      const installed = await runtime.install()
      expect(installed.version).toBe(GWS_VERSION)
      expect(installed.path).toBe(join(runtime.paths.cacheDir, "native", `v${version}`, "gws", target, "gws"))
      expect(calls).toEqual([asset.url])
      expect(sha256(readFileSync(installed.path))).toBe(GWS_TARGETS[target]!.sha256)
      expect(runtime.binary).toBe(installed.path)
      expect(runtime.version).toBe(GWS_VERSION)
    } finally {
      await runtime.close()
    }
  })
})
