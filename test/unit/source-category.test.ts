import { checkManifest, manifestHash, sourceCategoryOf } from "@we-the-rebel-alliance/plugin-contract/manifest"
import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"

const read = <T>(path: string): T => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8")) as T

interface PackageJson {
  readonly capabilities: unknown
}

interface SourceShape {
  id: string
  category?: string
}

interface CapabilitiesShape {
  sources: SourceShape[]
}

describe("the v0.8.0 source categories", () => {
  const pkg = read<PackageJson>("../../package.json")
  const checked = checkManifest(pkg.capabilities)

  it("is accepted by the v0.8.0 checkManifest and declares categories on every source", () => {
    expect(checked.ok).toBe(true)
    if (!checked.ok) return
    expect(checked.value.sources.map((source) => [source.id, source.category])).toEqual([
      ["gws.gmail", "email"],
      ["gws.gmail.attention", "email"],
      ["gws.calendar", "calendar"],
      ["gws.calendar.today", "calendar"],
      ["gws.image", "file"],
    ])
    expect((checked.value as unknown as Record<string, unknown>)["x-memory2"]).toBeUndefined()
  })

  it("resolves sourceCategoryOf for email, calendar and file, including Calendar without a capture mapping", () => {
    if (!checked.ok) throw new Error("package.json capabilities do not validate")
    const byId = Object.fromEntries(checked.value.sources.map((source) => [source.id, sourceCategoryOf(source)]))
    expect(byId).toEqual({
      "gws.gmail": "email",
      "gws.gmail.attention": "email",
      "gws.calendar": "calendar",
      "gws.calendar.today": "calendar",
      "gws.image": "file",
    })
    expect(sourceCategoryOf(checked.value.sources.find((source) => source.id === "gws.gmail")!)).toBe("email")
    expect(sourceCategoryOf(checked.value.sources.find((source) => source.id === "gws.calendar")!)).toBe("calendar")
    expect(sourceCategoryOf(checked.value.sources.find((source) => source.id === "gws.image")!)).toBe("file")
  })

  it("includes each source category in the manifest hash", () => {
    if (!checked.ok) throw new Error("package.json capabilities do not validate")
    const original = manifestHash(checked.value)
    const withoutCategories = structuredClone(pkg.capabilities) as CapabilitiesShape
    for (const source of withoutCategories.sources) delete source.category
    expect(checkManifest(withoutCategories).ok).toBe(true)
    expect(manifestHash(withoutCategories)).not.toBe(original)

    const changed = structuredClone(pkg.capabilities) as CapabilitiesShape
    changed.sources[0]!.category = "chat"
    const changedCheck = checkManifest(changed)
    expect(changedCheck.ok).toBe(true)
    expect(manifestHash(changed)).not.toBe(original)
    expect(manifestHash(changed)).not.toBe(manifestHash(withoutCategories))
  })
})
