import { readdirSync, readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"

const root = new URL("../../", import.meta.url)
const read = (path: string): string => readFileSync(new URL(path, root), "utf8")

const pkg = JSON.parse(read("package.json")) as {
  devDependencies: Record<string, string>
  capabilities: { plugin: { host: { opencode: string; tested: string[] } } }
}

/** The plugin's tested OpenCode release, and the `@opencode` packages' pin, as package.json states them. */
const TESTED = pkg.capabilities.plugin.host.tested
const OPENCODE_VERSION = pkg.devDependencies["@opencode/plugin"]

/** Every page that may state a version in prose: the README, the contributing rules and the docs site. */
const pages = [
  "README.md",
  "CONTRIBUTING.md",
  "AGENTS.md",
  ...(readdirSync(new URL("docs/", root), { recursive: true, encoding: "utf8" }) as string[])
    .filter((name) => name.endsWith(".md"))
    .map((name) => `docs/${name}`),
]

/** Every match of `pattern` in `page`, as `[page, line, captured version]`. */
function versions(page: string, pattern: RegExp): Array<[string, string, string]> {
  const found: Array<[string, string, string]> = []
  for (const line of read(page).split("\n")) {
    for (const match of line.matchAll(pattern)) found.push([page, line.trim(), match[1]!])
  }
  return found
}

describe("the docs' OpenCode versions", () => {
  it("pins the @opencode packages the docs name to package.json's", () => {
    expect(TESTED).toEqual([OPENCODE_VERSION])
    const named = pages.flatMap((page) => versions(page, /@opencode\/(?:plugin|sdk)`?\s+(\d+\.\d+\.\d+)/gu))
    expect(named.length, "no page names an @opencode package version").toBeGreaterThan(0)
    for (const [page, line, version] of named) expect(version, `${page}: ${line}`).toBe(OPENCODE_VERSION)
  })

  it("runs the host test on the tested release, and never on an older one", () => {
    const claims = pages.flatMap((page) => [
      ...versions(page, /host test on OpenCode (\d+\.\d+\.\d+)/gu),
      ...versions(page, /built bundle[^.\n]*OpenCode (\d+\.\d+\.\d+) host/gu),
    ])
    expect(claims.length, "no page says which host the host test runs on").toBeGreaterThan(0)
    for (const [page, line, version] of claims) expect(version, `${page}: ${line}`).toBe(TESTED[0])
  })
})
