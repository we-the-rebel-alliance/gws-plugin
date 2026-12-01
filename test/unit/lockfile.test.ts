import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"

type LockEntry = { version?: string }
type Lockfile = { packages?: Record<string, LockEntry> }

const lockfile = JSON.parse(readFileSync(new URL("../../package-lock.json", import.meta.url), "utf8")) as Lockfile

/**
 * GHSA-ghv9-86vm-4v8m: cross-spawn before 7.1.0 injects commands on Windows when it spawns a batch file, so every copy
 * the lockfile resolves stays at 7.1.0 or above. `@opencode/util` pins an older copy, which is why package.json carries
 * the `overrides` entry.
 */
const FLOOR = [7, 1, 0]

/** Whether a resolved version is at or above the floor, compared one numeric part at a time. */
function atLeast(version: string, floor: number[]): boolean {
  const parts = version.split(".").map(Number)
  for (const [at, bound] of floor.entries()) {
    const part = parts[at] ?? 0
    if (part !== bound) return part > bound
  }
  return true
}

describe("the lockfile", () => {
  it("resolves no cross-spawn inside GHSA-ghv9-86vm-4v8m", () => {
    const copies = Object.entries(lockfile.packages ?? {})
      .filter(([path]) => path === "node_modules/cross-spawn" || path.endsWith("/node_modules/cross-spawn"))
      .map(([path, entry]) => ({ path, version: entry.version ?? "" }))

    expect(copies.length, "the lockfile records no cross-spawn at all").toBeGreaterThan(0)
    for (const { path, version } of copies) {
      expect(atLeast(version, FLOOR), `${path} resolves ${version}, inside GHSA-ghv9-86vm-4v8m`).toBe(true)
    }
  })
})
