import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import { parse } from "yaml"

const read = (path: string): string => readFileSync(new URL(path, import.meta.url), "utf8")

type Step = { run?: string; uses?: string }
type Job = { if?: unknown; needs?: unknown; steps?: Step[] }
type Workflow = { jobs?: Record<string, Job> }

const workflow = (path: string): Workflow => parse(read(path)) as Workflow

const SECTIONS = ["What it does", "Highlights", "30-second start", "Documentation", "Development", "Release", "Licence"]

describe("the repository's style", () => {
  it("has the standard's README sections, in the standard's order", () => {
    const heads = [...read("../../README.md").matchAll(/^##\s+(.+)$/gmu)].map((match) => match[1].trim().toLowerCase())
    const found = heads.flatMap((head) => {
      const section = SECTIONS.find((name) => head.startsWith(name.toLowerCase()))
      return section === undefined ? [] : [section]
    })
    expect(found).toEqual(SECTIONS)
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
