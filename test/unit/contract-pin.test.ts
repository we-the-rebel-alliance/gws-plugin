// The contract is pinned to a released tag, never a branch or a bare commit (contract §17). The lockfile records the
// commit behind that tag, and the installed package is the released version.
import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"

interface Package {
  readonly devDependencies?: Record<string, string>
}

interface LockEntry {
  readonly version?: string
  readonly resolved?: string
  readonly devDependencies?: Record<string, string>
}

interface Lockfile {
  readonly packages?: Record<string, LockEntry>
}

interface Installed {
  readonly version?: string
}

const read = <T>(path: string): T => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8")) as T

const NAME = "@we-the-rebel-alliance/plugin-contract"
const TAG = "v0.2.0"
const COMMIT = "e54279fc29ab93ccec0bf276beb7767dc7262dd5"
const PIN = `github:we-the-rebel-alliance/plugin-contract#${TAG}`

describe("the contract pin", () => {
  it("names the released tag in the manifest and the lockfile, with the commit behind it", () => {
    const pkg = read<Package>("../../package.json")
    const lock = read<Lockfile>("../../package-lock.json")
    const entry = lock.packages?.[`node_modules/${NAME}`]

    expect(pkg.devDependencies?.[NAME]).toBe(PIN)
    expect(lock.packages?.[""]?.devDependencies?.[NAME]).toBe(PIN)
    expect(entry?.version).toBe(TAG.slice(1))
    expect(entry?.resolved).toContain(`#${COMMIT}`)
  })

  it("installs the released version", () => {
    expect(read<Installed>(`../../node_modules/${NAME}/package.json`).version).toBe(TAG.slice(1))
  })
})
