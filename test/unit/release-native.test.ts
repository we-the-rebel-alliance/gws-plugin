import { execFileSync } from "node:child_process"
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { releaseManifest, releaseManifestText } from "../../scripts/release-native.mjs"

const root = join(import.meta.dirname, "..", "..")
const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string }
const committed = (): any => JSON.parse(readFileSync(join(root, "manifest", "native.json"), "utf8"))

describe("the native manifest a release writes", () => {
  it("is already in release form for the package version, and --dry-run prints that committed text", () => {
    const before = committed()
    const text = readFileSync(join(root, "manifest", "native.json"), "utf8")
    const released = releaseManifest(before, { tag: `v${version}`, version })
    expect(released).toEqual(before)
    expect(releaseManifestText(released)).toBe(text)
    const script = join(root, "scripts", "release-native.mjs")
    const printed = execFileSync(process.execPath, [script, "--tag", `v${version}`, "--dry-run"], { encoding: "utf8" })
    expect(printed).toBe(text)
  })

  it("names the tag it would release, in the manifest and in every asset URL, and keeps the build record", () => {
    const before = committed()
    const released = releaseManifest(before, { tag: `v${version}`, version })
    expect(released.tag).toBe(`v${version}`)
    expect(released.built).toEqual(before.built)
    for (const [module, platforms] of Object.entries(released.modules as Record<string, Record<string, any>>)) {
      for (const [platform, entry] of Object.entries(platforms)) {
        expect(entry.name).toBe(before.modules[module][platform].name)
        expect(entry.executable).toEqual(before.modules[module][platform].executable)
        expect(entry.url).toBe(`https://github.com/${released.repository}/releases/download/v${version}/${entry.name}`)
      }
    }
    expect(releaseManifestText(released).endsWith("\n")).toBe(true)
  })

  it("refuses a tag other than v<package version>, and a manifest that is not the asset of its own tag", () => {
    const before = committed()
    expect(() => releaseManifest(before, { tag: "v9.9.9", version })).toThrow(/is not v\d+\.\d+\.\d+ from package\.json/)
    const broken = structuredClone(before)
    broken.modules.gws["linux-x64-gnu"].url = "https://github.com/we-the-rebel-alliance/gws-plugin/releases/download/v0.0.0/other.gz"
    expect(() => releaseManifest(broken, { tag: `v${version}`, version })).toThrow(/URL is not the asset of its tag/)
  })

  it("rewrites a previous tag's manifest in place, and --dry-run writes nothing", () => {
    const folder = mkdtempSync(join(tmpdir(), "gws-release-native-"))
    try {
      const path = join(folder, "native.json")
      copyFileSync(join(root, "manifest", "native.json"), path)
      const before = readFileSync(path, "utf8")
      const old = JSON.parse(before)
      old.tag = "v0.0.9"
      for (const entry of Object.values(old.modules.gws as Record<string, { url: string }>)) {
        entry.url = entry.url.replace(`/download/v${version}/`, "/download/v0.0.9/")
      }
      writeFileSync(path, `${JSON.stringify(old, null, 2)}\n`)
      const oldText = readFileSync(path, "utf8")
      const script = join(root, "scripts", "release-native.mjs")

      const printed = execFileSync(process.execPath, [script, "--manifest", path, "--tag", `v${version}`, "--dry-run"], { encoding: "utf8" })
      expect(printed).toBe(before)
      expect(readFileSync(path, "utf8")).toBe(oldText)

      execFileSync(process.execPath, [script, "--manifest", path, "--tag", `v${version}`], { encoding: "utf8" })
      expect(readFileSync(path, "utf8")).toBe(before)
    } finally {
      rmSync(folder, { recursive: true, force: true })
    }
  })
})
