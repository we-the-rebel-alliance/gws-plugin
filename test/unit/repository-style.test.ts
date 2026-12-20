import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import { parse } from "yaml"

const read = (path: string): string => readFileSync(new URL(path, import.meta.url), "utf8")

type Step = { run?: string; uses?: string; env?: Record<string, string> }
type Job = { if?: unknown; needs?: unknown; steps?: Step[]; uses?: string; with?: Record<string, unknown>; permissions?: Record<string, string> }
type Workflow = { jobs?: Record<string, Job>; on?: unknown; env?: Record<string, string> }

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

  it("fails the required check closed: ci always runs and tests every job", () => {
    const job = workflow("../../.github/workflows/ci.yml").jobs?.ci
    expect(job?.if).toBe("always()")
    expect(job?.needs).toEqual(["actionlint", "brand", "check", "docs", "repo-check"])
    const aggregate = job?.steps?.find((step) => step.env?.CHECK !== undefined)
    expect(aggregate?.env).toEqual({
      ACTIONLINT: `\${{ needs.actionlint.result }}`,
      BRAND: `\${{ needs.brand.result }}`,
      CHECK: `\${{ needs.check.result }}`,
      DOCS: `\${{ needs.docs.result }}`,
      REPO_CHECK: `\${{ needs.repo-check.result }}`,
    })
    expect(aggregate?.run).toContain('test "$ACTIONLINT" = "success"')
    expect(aggregate?.run).toContain('test "$BRAND" = "success"')
    expect(aggregate?.run).toContain('test "$CHECK" = "success"')
    expect(aggregate?.run).toContain('test "$DOCS" = "success"')
    expect(aggregate?.run).toContain('test "$REPO_CHECK" = "success"')
  })

  it("runs on the merge queue, lints its workflows and guards its brand", () => {
    const parsed = workflow("../../.github/workflows/ci.yml")
    expect(JSON.stringify(parsed.on)).toContain("merge_group")
    expect(parsed.jobs?.actionlint?.uses).toBe(
      "we-the-rebel-alliance/.github/.github/workflows/reusable-actionlint.yml@master",
    )
    expect(parsed.jobs?.brand?.steps?.some((step) => step.run === "npm run check:brand")).toBe(true)
    expect(parsed.jobs?.ci?.needs).toContain("brand")
  })

  it("proves the built site carries its faces, their licences and no font host", () => {
    const docs = workflow("../../.github/workflows/ci.yml").jobs?.docs
    expect(docs?.steps?.some((step) => step.run === "node scripts/check-site.mjs site")).toBe(true)
  })

  it("holds the Pages deploy to a push to master, on the deploy job itself", () => {
    const deploy = workflow("../../.github/workflows/docs.yml").jobs?.deploy
    expect(deploy?.if).toBe("github.event_name == 'push' && github.ref == 'refs/heads/master'")
    expect(deploy?.steps?.some((step) => step.uses?.startsWith("actions/deploy-pages@"))).toBe(true)
  })

  it("trusts the runner's TLS in the Pages workflow, for configure-pages", () => {
    expect(workflow("../../.github/workflows/docs.yml").env?.NODE_EXTRA_CA_CERTS).toBe("/etc/ssl/certs/ca-certificates.crt")
  })

  it("calls the organisation's reusable plugin release, and keeps no hand-written release job", () => {
    const parsed = workflow("../../.github/workflows/release.yml")
    const release = parsed.jobs?.release
    expect(release?.uses).toBe(
      "we-the-rebel-alliance/.github/.github/workflows/reusable-plugin-release.yml@df619fa03ec7fcd69cf0c415170edc204c6418b9",
    )
    expect(release?.with).toEqual({ runner: "boxd-public" })
    expect(release?.permissions).toEqual({ contents: "write" })
    for (const handWritten of ["npm pack", "gh release create", "> SHA256SUMS"]) {
      expect(scripts("../../.github/workflows/release.yml").join("\n")).not.toContain(handWritten)
    }
    expect(parsed.jobs?.native?.needs).toBe("release")
  })

  it("names the release it carries: the package, the contract and the host it runs on", () => {
    const pkg = JSON.parse(read("../../package.json")) as {
      version: string
      devDependencies?: Record<string, string>
      capabilities: { plugin: { host: { opencode: string; tested: string[] } } }
    }
    expect(pkg.version).toBe("0.0.11")
    expect(pkg.devDependencies?.["@we-the-rebel-alliance/plugin-contract"]).toBe(
      "git+https://github.com/we-the-rebel-alliance/plugin-contract.git#v0.10.0",
    )
    const lock = JSON.parse(read("../../package-lock.json")) as {
      packages?: Record<string, { resolved?: string }>
    }
    expect(lock.packages?.["node_modules/@we-the-rebel-alliance/plugin-contract"]?.resolved).toContain(
      "2b82d278d07186852382fba26b51f974f3529466",
    )
    expect(pkg.capabilities.plugin.host).toEqual({ opencode: ">=2.5.1 <2.7.0", tested: ["2.6.4"] })
  })

  it("calls the organisation's repository standards check, on the public runner", () => {
    const standards = workflow("../../.github/workflows/ci.yml").jobs?.["repo-check"]
    expect(standards?.uses).toBe(
      "we-the-rebel-alliance/.github/.github/workflows/reusable-repository-check.yml@master",
    )
    expect(standards?.with).toEqual({ runner: "boxd-public", kind: "plugin" })
  })

  it("checks the native files against the manifest before it attaches them", () => {
    const check = findLine("../../.github/workflows/release.yml", /^sha256sum --check --quiet/)
    expect(check, "release.yml does not check the native files against their manifest").toBeDefined()
    const attach = findLine("../../.github/workflows/release.yml", /^gh release upload /)
    expect(attach, "release.yml does not attach the native files").toBeDefined()
    expect(check!.at).toBeLessThan(attach!.at)
    expect(scripts("../../.github/workflows/release.yml").join("\n")).not.toContain("--clobber")
  })

  it("checks that the committed native manifest names the tag being released", () => {
    const text = scripts("../../.github/workflows/release.yml").join("\n")
    expect(text).toContain('const manifest = require("./manifest/native.json")')
    expect(text).toContain("if (manifest.tag !== tag)")
    expect(text).toContain('"/releases/download/" + tag + "/" + entry.name')
    const check = findLine("../../.github/workflows/release.yml", /if \(manifest\.tag !== tag\)/)
    const attach = findLine("../../.github/workflows/release.yml", /^gh release upload /)
    expect(check, "release.yml does not check the committed manifest tag").toBeDefined()
    expect(attach, "release.yml does not attach the native files").toBeDefined()
    expect(check!.at).toBeLessThan(attach!.at)
  })

  it("writes no SHA256SUMS line with a ./ prefix", () => {
    const text = scripts("../../.github/workflows/release.yml").join("\n")
    expect(text).not.toMatch(/sha256sum[^\n]*\.\//)
  })

  it("keeps the fonts it sets text in, with the checksums its attributions pin", () => {
    for (const directory of ["openmono", "inter"]) {
      const attribution = read(`../../docs/fonts/${directory}/ATTRIBUTION.md`)
      expect(attribution).toContain(directory === "openmono" ? "anomalyco/openmono" : "rsms/inter")
      for (const match of attribution.matchAll(/^\|\s*`([^`]+\.woff2)`\s*\|[^|]*\|[^|]*\|\s*`([0-9a-f]{64})`\s*\|$/gmu)) {
        const face = readFileSync(new URL(`../../docs/fonts/${directory}/${match[1]}`, import.meta.url))
        expect(createHash("sha256").update(face).digest("hex"), match[1]).toBe(match[2])
      }
    }
    expect(parse(read("../../mkdocs.yml")) as { theme?: { font?: unknown } }).toMatchObject({ theme: { font: false } })
    const css = read("../../docs/stylesheets/extra.css")
    expect(css).toContain('--md-code-font: "OpenMono"')
    expect(css).toContain('url("../fonts/openmono/OpenMono-Regular.woff2")')
  })
})
