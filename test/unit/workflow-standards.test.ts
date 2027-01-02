import { existsSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { parse } from "yaml"

const root = fileURLToPath(new URL("../..", import.meta.url))
const REPOSITORY_PIN = "9574e8f84a89706c8837fd6efa4919635d5bcb3a"

interface Job {
  readonly uses?: string
  readonly with?: Record<string, unknown>
  readonly needs?: string | readonly string[]
}

interface Workflow {
  readonly jobs?: Record<string, Job | undefined>
}

const needs = (job: Job | undefined): string[] =>
  typeof job?.needs === "string" ? [job.needs] : [...(job?.needs ?? [])]

describe("repository workflow standards and llms guide", () => {
  it("pins the repository check v2 workflow with the shared asset and llms checks enabled", () => {
    const workflow = parse(readFileSync(resolve(root, ".github/workflows/ci.yml"), "utf8")) as Workflow
    const job = workflow.jobs?.["repo-check"]
    expect(job?.uses).toBe(
      `we-the-rebel-alliance/.github/.github/workflows/reusable-repository-check-v2.yml@${REPOSITORY_PIN}`,
    )
    expect(job?.with).toEqual({
      runner: "boxd-public",
      kind: "plugin",
      scripts_ref: REPOSITORY_PIN,
      check_site_assets: true,
      check_llms: true,
    })
    expect(needs(workflow.jobs?.["ci"])).toContain("repo-check")
  })

  it("ships a curated llms.txt whose routes and repository links resolve", () => {
    const path = resolve(root, "docs/llms.txt")
    expect(existsSync(path)).toBe(true)
    const text = readFileSync(path, "utf8")
    expect(text.startsWith("# gws-plugin\n")).toBe(true)
    expect(text).not.toMatch(/[A-Za-z0-9]+_\*/)
    for (const match of text.matchAll(/\]\(([^)\s]+)\)/g)) {
      const target = match[1] ?? ""
      const github = /^https:\/\/github\.com\/we-the-rebel-alliance\/gws-plugin\/blob\/master\/(.+)$/.exec(target)
      if (github !== null) {
        expect(existsSync(resolve(root, github[1] ?? "")), target).toBe(true)
        continue
      }
      if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("#")) continue
      const route = (target.split("#")[0] ?? "").split("?")[0] ?? ""
      const source = route === "./" || route === "" ? "docs/index.md" : route.endsWith("/") ? `docs/${route.slice(0, -1)}.md` : `docs/${route}`
      expect(existsSync(resolve(root, source)), target).toBe(true)
    }
  })
})
