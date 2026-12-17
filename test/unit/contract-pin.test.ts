// The contract is pinned to an exact release commit, never a branch (contract §17). v0.8.0 has no release tag yet, so
// the pin names its exact v0.8.0 commit; the lockfile records the same commit, and the installed package is v0.8.0.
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
const VERSION = "0.8.0"
const COMMIT = "97fdf34a7deb0aebacf364b94174312a9ed41eff"
const PIN = `git+https://github.com/we-the-rebel-alliance/plugin-contract.git#${COMMIT}`
const RESOLVED = new RegExp(`^git\\+https://github\\.com/we-the-rebel-alliance/plugin-contract\\.git#${COMMIT}$`)

describe("the contract pin", () => {
  it("names the exact v0.8.0 commit in the manifest and the lockfile", () => {
    const pkg = read<Package>("../../package.json")
    const lock = read<Lockfile>("../../package-lock.json")
    const entry = lock.packages?.[`node_modules/${NAME}`]

    expect(pkg.devDependencies?.[NAME]).toBe(PIN)
    expect(lock.packages?.[""]?.devDependencies?.[NAME]).toBe(PIN)
    expect(entry?.version).toBe(VERSION)
    expect(entry?.resolved).toMatch(RESOLVED)
  })

  it("installs version 0.8.0", () => {
    expect(read<Installed>(`../../node_modules/${NAME}/package.json`).version).toBe(VERSION)
  })

  it("names the same version and commit in NOTICE, the README, the contract page and the testing rule", () => {
    const notice = readFileSync(new URL("../../NOTICE", import.meta.url), "utf8")
    expect(notice).toContain(`## ${NAME} ${VERSION} (MIT)`)
    for (const path of ["../../README.md", "../../docs/reference/contract.md"]) {
      const text = readFileSync(new URL(path, import.meta.url), "utf8")
      expect(text, path).toContain(VERSION)
      expect(text, path).toContain(COMMIT)
    }
    // The testing page states the pin form itself, so the form a contributor copies is held to the pin too.
    expect(readFileSync(new URL("../../docs/development/testing.md", import.meta.url), "utf8")).toContain(PIN)
  })
})
