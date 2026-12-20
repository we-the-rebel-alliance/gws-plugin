import { createHash } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { resolvePackagedBinary } from "../../src/provider/process/binary.js"
import { readNativeManifest } from "../../src/provider/process/install.js"

const root = join(import.meta.dirname, "..", "..")
const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string }
const provenance = JSON.parse(readFileSync(join(root, "native", "provenance.json"), "utf8")) as {
  targets: Record<string, { binary: { sha256: string; bytes: number } }>
}
const tag = `v${version}`
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex")
const TARGETS = ["darwin-arm64", "darwin-x64", "linux-arm64-gnu", "linux-x64-gnu"]

describe("packaged native release manifest", () => {
  it("pins the package version's tag and every target's gzip and executable against the committed files and provenance", async () => {
    const manifest = await readNativeManifest(root)
    expect(manifest?.tag).toBe(tag)
    expect(manifest?.repository).toBe("we-the-rebel-alliance/gws-plugin")
    expect(Object.keys(manifest?.modules.gws ?? {}).sort()).toEqual([...TARGETS].sort())
    expect(Object.keys(provenance.targets).sort()).toEqual([...TARGETS].sort())
    for (const target of TARGETS) {
      const entry = manifest?.modules.gws?.[target]
      expect(entry, target).toBeDefined()
      expect(entry!.url).toBe(`https://github.com/${manifest!.repository}/releases/download/${tag}/${entry!.name}`)
      expect(entry!.url).toContain(`/${tag}/`)
      const gz = readFileSync(join(root, "native", entry!.name))
      expect(gz.byteLength, `${target} bytes`).toBe(entry!.bytes)
      expect(sha256(gz), `${target} sha256`).toBe(entry!.sha256)
      expect(entry!.executable.name).toBe("gws")
      expect(entry!.executable.sha256, `${target} executable sha256`).toBe(provenance.targets[target]!.binary.sha256)
      expect(entry!.executable.bytes, `${target} executable bytes`).toBe(provenance.targets[target]!.binary.bytes)
    }
  })

  it("still rejects a missing binary with the /gws-install next step without downloading", async () => {
    const cache = mkdtempSync(join(tmpdir(), "gws-native-manifest-"))
    try {
      await expect(resolvePackagedBinary({ cacheRoot: cache }, { os: "linux", cpu: "x64", glibc: true })).rejects.toThrow(
        /^GWS_UNAVAILABLE: gws is not installed yet\..*\/gws-install/,
      )
    } finally {
      rmSync(cache, { recursive: true, force: true })
    }
  })
})
