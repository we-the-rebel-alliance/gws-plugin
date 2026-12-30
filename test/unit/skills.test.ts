import { describe, expect, it } from "vitest"
import { manifest } from "../../src/manifest.js"
import { readSkills } from "../../src/skills.js"

describe("packaged skills", () => {
  it("reads both synthetic skills with valid, current frontmatter and declared tool names", () => {
    const skills = readSkills()
    expect(skills.map((skill) => skill.name)).toEqual(["gws", "gws-recipes"])
    const methods = manifest.methods as Record<string, unknown>
    for (const skill of skills) {
      expect(skill.description.length).toBeGreaterThan(0)
      expect(skill.description.length).toBeLessThanOrEqual(300)
      expect(skill.content).not.toContain("tools.gws.gws_")
      expect(skill.content).toContain("tools.gws.")
      for (const match of skill.content.matchAll(/tools\.gws\.([a-z][a-z0-9_]*)/gu)) {
        expect(methods[match[1] ?? ""], `${skill.name} names ${match[1]}`).toBeDefined()
      }
      for (const match of skill.content.matchAll(/`((?:plan|commit)_[a-z][a-z0-9_]*)`/gu)) {
        expect(methods[match[1] ?? ""], `${skill.name} names ${match[1]}`).toBeDefined()
      }
    }
  })

  it("teaches the v2 access, confirmation, untrusted-data, error and $me contracts", () => {
    const byName = Object.fromEntries(readSkills().map((skill) => [skill.name, skill]))
    const main = byName["gws"]!
    expect(main.content).toMatch(/account/i)
    expect(main.content).toMatch(/ask-changes/)
    expect(main.content).toMatch(/read-only/)
    expect(main.content).toMatch(/planId/)
    expect(main.content).toMatch(/PERMISSION_DENIED/)
    expect(main.content).toMatch(/untrusted/i)
    expect(main.content).toMatch(/\$me/)
    expect(main.content).toMatch(/approval/i)
    expect(main.content).not.toContain('effect: "ask"')
    const recipes = byName["gws-recipes"]!
    expect(recipes.content).toMatch(/untrusted/i)
    expect(recipes.content).toMatch(/planId/)
    expect(recipes.content).toMatch(/NEEDS_SIGN_IN/)
    expect(recipes.content).toMatch(/SCOPE_MISSING/)
    expect(recipes.content).toMatch(/PERMISSION_DENIED/)
  })

  it("covers every declared source and action across the skills", () => {
    const content = readSkills().map((skill) => skill.content).join("\n")
    for (const source of manifest.sources) expect(content, `skills omit source ${source.id}`).toContain(source.id)
    for (const action of manifest.actions) expect(content, `skills omit action ${action.id}`).toContain(action.id)
  })
})
