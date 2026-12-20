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
const TAG = "v0.10.0"
const COMMIT = "2b82d278d07186852382fba26b51f974f3529466"
const PIN = `git+https://github.com/we-the-rebel-alliance/plugin-contract.git#${TAG}`
const RESOLVED = new RegExp(`^git\\+https://github\\.com/we-the-rebel-alliance/plugin-contract\\.git#${COMMIT}$`)

describe("the contract pin", () => {
  it("names the released tag in the manifest and the lockfile, with the commit behind it", () => {
    const pkg = read<Package>("../../package.json")
    const lock = read<Lockfile>("../../package-lock.json")
    const entry = lock.packages?.[`node_modules/${NAME}`]

    expect(pkg.devDependencies?.[NAME]).toBe(PIN)
    expect(lock.packages?.[""]?.devDependencies?.[NAME]).toBe(PIN)
    expect(entry?.version).toBe(TAG.slice(1))
    expect(entry?.resolved).toMatch(RESOLVED)
  })

  it("installs the released version", () => {
    expect(read<Installed>(`../../node_modules/${NAME}/package.json`).version).toBe(TAG.slice(1))
  })

  it("names the same tag and commit in NOTICE, the README, the contract page and the testing rule", () => {
    const notice = readFileSync(new URL("../../NOTICE", import.meta.url), "utf8")
    expect(notice).toContain(`## ${NAME} ${TAG.slice(1)} (MIT)`)
    for (const path of ["../../README.md", "../../docs/reference/contract.md"]) {
      const text = readFileSync(new URL(path, import.meta.url), "utf8")
      expect(text, path).toContain(TAG)
      expect(text, path).toContain(COMMIT)
    }
    // The testing page states the pin form itself, so the form a contributor copies is held to the release too.
    expect(readFileSync(new URL("../../docs/development/testing.md", import.meta.url), "utf8")).toContain(PIN)
  })
})
