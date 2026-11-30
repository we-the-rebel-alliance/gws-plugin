import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import { parse } from "yaml"

const read = (path: string): string => readFileSync(new URL(path, import.meta.url), "utf8")

type Step = { run?: string; uses?: string }
type Job = { if?: unknown; needs?: unknown; steps?: Step[] }
type Workflow = { jobs?: Record<string, Job> }

const workflow = (path: string): Workflow => parse(read(path)) as Workflow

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
})
