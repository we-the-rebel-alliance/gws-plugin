import { execFileSync } from "node:child_process"
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it } from "vitest"
import { FACES, checkSite } from "../../scripts/check-site.mjs"

const repo = fileURLToPath(new URL("../../", import.meta.url))
const script = join(repo, "scripts", "check-site.mjs")
const scratch: string[] = []
afterEach(() => {
  for (const directory of scratch.splice(0)) rmSync(directory, { recursive: true, force: true })
})

/** A built site with every face, both licences and the stylesheet the docs build writes. */
function site(): string {
  const root = mkdtempSync(join(tmpdir(), "gws-site-"))
  scratch.push(root)
  for (const [directory, faces] of Object.entries(FACES)) {
    mkdirSync(join(root, "fonts", directory), { recursive: true })
    for (const face of faces) copyFileSync(join(repo, "docs", "fonts", directory, face), join(root, "fonts", directory, face))
    copyFileSync(join(repo, "docs", "fonts", directory, "OFL.txt"), join(root, "fonts", directory, "OFL.txt"))
  }
  mkdirSync(join(root, "stylesheets"), { recursive: true })
  writeFileSync(join(root, "stylesheets", "extra.css"), ':root { --md-code-font: "OpenMono"; --md-text-font: "Inter"; }\n')
  writeFileSync(join(root, "index.html"), "<!doctype html><title>Docs</title>\n")
  return root
}

describe("the built site's check", () => {
  it("passes a site with every face, both licences, the stylesheet and no font host", () => {
    const root = site()
    expect(checkSite(root)).toEqual([])
    expect(() => execFileSync(process.execPath, [script, root], { stdio: "pipe" })).not.toThrow()
  })

  it("names a missing face, a missing licence and a stylesheet without OpenMono", () => {
    const root = site()
    rmSync(join(root, "fonts", "openmono", "OpenMono-Bold.woff2"))
    rmSync(join(root, "fonts", "inter", "OFL.txt"))
    writeFileSync(join(root, "stylesheets", "extra.css"), ':root { --md-text-font: "Inter"; }\n')
    const problems = checkSite(root)
    expect(problems).toContain("fonts/openmono/OpenMono-Bold.woff2: missing")
    expect(problems).toContain("fonts/inter/OFL.txt: missing")
    expect(problems).toContain('stylesheets/extra.css: no --md-code-font: "OpenMono"')
    expect(() => execFileSync(process.execPath, [script, root], { stdio: "pipe" })).toThrow()
  })

  it("names a page that asks a font host", () => {
    const root = site()
    writeFileSync(join(root, "index.html"), '<!doctype html><link href="https://fonts.googleapis.com/css2?family=Inter">\n')
    expect(checkSite(root)).toContain("index.html: names fonts.googleapis.com, a font host")
    expect(() => execFileSync(process.execPath, [script, root], { stdio: "pipe" })).toThrow()
  })
})
