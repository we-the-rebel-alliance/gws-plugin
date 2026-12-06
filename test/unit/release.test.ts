import { readdirSync, readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"

const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string }

const read = (path: string): string => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8")

/** Every markdown page that may pin an install: the README and the docs site. */
const pages = [
  "README.md",
  ...(readdirSync(new URL("../../docs/", import.meta.url), { recursive: true, encoding: "utf8" }) as string[])
    .filter((name) => name.endsWith(".md"))
    .map((name) => `docs/${name}`)
]

describe("the release line", () => {
  it("names the package's version as the newest changelog section, dated", () => {
    const newest = /^##\s+(.+)$/mu.exec(read("CHANGELOG.md"))?.[1] ?? ""
    const version = pkg.version.replaceAll(".", "\\.")
    expect(newest).toMatch(new RegExp(`^${version} \\(\\d{4}-\\d{2}-\\d{2}\\)$`, "u"))
  })

  it("pins that version wherever a person installs the plugin", () => {
    const pin = /gws-plugin#v(\d+\.\d+\.\d+)/gu
    const pins = pages.flatMap((page) => [...read(page).matchAll(pin)].map((match) => ({ page, version: match[1] })))
    expect(pins.length, "no page pins the plugin's tag").toBeGreaterThan(0)
    for (const { page, version } of pins) expect(version, page).toBe(pkg.version)
  })

  it("names no older release tag in the installation page", () => {
    const page = read("docs/getting-started/installation.md")
    const tags = [...page.matchAll(/\bv(\d+\.\d+\.\d+)\b/gu)].map((match) => match[1])
    expect(tags.length, "the installation page names no release tag").toBeGreaterThan(0)
    for (const tag of tags) expect(tag, "docs/getting-started/installation.md").toBe(pkg.version)
  })

  it("keeps package-lock.json's version equal to package.json's", () => {
    const lock = JSON.parse(read("package-lock.json")) as { version: string; packages: { "": { version: string } } }
    expect(lock.version).toBe(pkg.version)
    expect(lock.packages[""].version).toBe(pkg.version)
  })
})
