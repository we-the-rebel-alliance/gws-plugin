import { execFileSync } from "node:child_process"
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { parse } from "yaml"

const read = (path: string): string => readFileSync(new URL(path, import.meta.url), "utf8")

type Step = { run?: string; uses?: string }
type Job = { if?: unknown; needs?: unknown; steps?: Step[] }
type Workflow = { jobs?: Record<string, Job> }

const workflow = (path: string): Workflow => parse(read(path)) as Workflow

/** A workflow's `run` scripts, in step order across its jobs. */
const scripts = (path: string): string[] =>
  Object.values(workflow(path).jobs ?? {}).flatMap((job) => (job.steps ?? []).flatMap((step) => (step.run === undefined ? [] : [step.run])))

/** The first trimmed line in a workflow that matches the pattern, with the place of its script. */
function findLine(path: string, pattern: RegExp): { at: number; line: string } | undefined {
  for (const [at, script] of scripts(path).entries()) {
    for (const line of script.split("\n")) {
      if (pattern.test(line.trim())) return { at, line: line.trim() }
    }
  }
  return undefined
}

const SECTIONS = ["What it does", "Contract", "Highlights", "30-second start", "Documentation", "Development", "Release", "Licence"]
const CONTRACT = ["For", "Not for", "Publishes", "Consumes", "Run by"]

type NavEntry = Record<string, unknown>

/** The five contract lines in a README, keyed by their label. */
function contractLines(text: string): Map<string, string> {
  const section = /^##\s+Contract\s*$([\s\S]*?)(?=^##\s)/mu.exec(text)?.[1] ?? ""
  return new Map([...section.matchAll(/^[-*]\s+\*\*(.+?):\*\*(.*)$/gmu)].map((match) => [match[1].trim(), match[2].trim()]))
}

describe("the repository's style", () => {
  it("has the standard's README sections, in the standard's order", () => {
    const heads = [...read("../../README.md").matchAll(/^##\s+(.+)$/gmu)].map((match) => match[1].trim().toLowerCase())
    const found = heads.flatMap((head) => {
      const section = SECTIONS.find((name) => head.startsWith(name.toLowerCase()))
      return section === undefined ? [] : [section]
    })
    expect(found).toEqual(SECTIONS)
  })

  it("states its contract in the README, with the full page under Reference", () => {
    const lines = contractLines(read("../../README.md"))
    expect([...lines.keys()]).toEqual(CONTRACT)
    for (const [label, text] of lines) expect(text, label).not.toBe("")

    const page = read("../../docs/reference/contract.md")
    for (const label of CONTRACT) expect(page).toMatch(new RegExp(`^##\\s+${label}\\s*$`, "mu"))

    const nav = (parse(read("../../mkdocs.yml")) as { nav?: unknown[] }).nav ?? []
    const reference = nav.find((entry): entry is NavEntry => typeof entry === "object" && entry !== null && "Reference" in entry)?.Reference
    expect(JSON.stringify(reference)).toContain("reference/contract.md")
  })

  it("fails the required check closed: ci always runs and tests the gate and the site", () => {
    const job = workflow("../../.github/workflows/ci.yml").jobs?.ci
    expect(job?.if).toBe("always()")
    expect(job?.needs).toEqual(["check", "docs"])
    const aggregate = job?.steps?.find((step) => step.run?.includes("needs.check.result"))
    expect(aggregate?.run).toMatch(/test "\$\{\{ needs\.check\.result \}\}" = "success"/u)
    expect(aggregate?.run).toMatch(/test "\$\{\{ needs\.docs\.result \}\}" = "success"/u)
  })

  it("holds the Pages deploy to a push to master, on the deploy job itself", () => {
    const deploy = workflow("../../.github/workflows/docs.yml").jobs?.deploy
    expect(deploy?.if).toBe("github.event_name == 'push' && github.ref == 'refs/heads/master'")
    expect(deploy?.steps?.some((step) => step.uses?.startsWith("actions/deploy-pages@"))).toBe(true)
  })

  it("writes native.json for the tag being released before it packs the tarball", () => {
    const path = "../../.github/workflows/release.yml"
    const gate = findLine(path, /^npm run check$/)
    expect(gate, "release.yml does not run the gate").toBeDefined()
    const retag = findLine(path, /^node scripts\/release-native\.mjs --tag/)
    expect(retag, "release.yml does not write native.json for its tag").toBeDefined()
    expect(retag!.line).toBe('node scripts/release-native.mjs --tag "$TAG"')
    const check = findLine(path, /^test "\$\(node -p "require\('\.\/manifest\/native\.json'\)\.tag"\)" = "\$TAG"$/)
    expect(check, "release.yml does not check native.json's tag").toBeDefined()
    const pack = findLine(path, /^npm pack /)
    expect(pack, "release.yml does not pack the tarball").toBeDefined()
    expect(gate!.at).toBeLessThan(retag!.at)
    expect(retag!.at).toBeLessThan(check!.at)
    expect(check!.at).toBeLessThan(pack!.at)
  })

  it("names bare files in the Release's SHA256SUMS, so sha256sum -c passes on a download", () => {
    const path = "../../.github/workflows/release.yml"
    const write = findLine(path, /sha256sum\b.*> .*SHA256SUMS\)?$/)
    expect(write, "release.yml writes no SHA256SUMS").toBeDefined()
    const check = findLine(path, /sha256sum -c SHA256SUMS\)?$/)
    expect(check, "release.yml does not check SHA256SUMS").toBeDefined()
    expect(check!.line, "release.yml checks SHA256SUMS outside the release folder").toBe("(cd release && sha256sum -c SHA256SUMS)")
    expect(check!.at).toBeGreaterThan(write!.at)

    // The Release carries the tarball, the conformance report and the native files; the write runs over one of each.
    const files = ["example-0.0.0.tgz", "conformance.json", "native-provenance.json", "native.json", "gws-linux-x64-gnu.gz"]
    const directory = mkdtempSync(join(tmpdir(), "gws-release-sums-"))
    const download = mkdtempSync(join(tmpdir(), "gws-release-download-"))
    try {
      mkdirSync(join(directory, "release"))
      for (const file of files) writeFileSync(join(directory, "release", file), `the ${file}\n`)
      const assets = files.map((file) => `release/${file}`).join(" ")
      execFileSync("bash", ["-c", `set -euo pipefail\nassets=(${assets})\n${write!.line}\n${check!.line}`], { cwd: directory, stdio: "pipe" })

      const sums = readFileSync(join(directory, "release", "SHA256SUMS"), "utf8").trim().split("\n")
      const names = sums.map((line) => line.split(/\s+/).slice(1).join(" "))
      for (const name of names) expect(name, `SHA256SUMS names ${name}, not a file beside it`).toMatch(/^\.\/[^/]+$/)
      expect(names.sort()).toEqual(files.map((file) => `./${file}`).sort())

      for (const file of [...files, "SHA256SUMS"]) copyFileSync(join(directory, "release", file), join(download, file))
      execFileSync("sha256sum", ["-c", "SHA256SUMS"], { cwd: download, stdio: "pipe" })
    } finally {
      rmSync(directory, { recursive: true, force: true })
      rmSync(download, { recursive: true, force: true })
    }
  })
})
