import { describe, expect, it } from "vitest"
import { readSkills } from "../../src/skills.js"

describe("packaged skills", () => {
  it("reads both synthetic skills with valid frontmatter", () => {
    const skills = readSkills()
    expect(skills.map((skill) => skill.name)).toEqual(["gws", "gws-recipes"])
    for (const skill of skills) {
      expect(skill.description.length).toBeGreaterThan(0)
      expect(skill.content).not.toContain("tools.gws.gws_")
      expect(skill.content).toContain("tools.gws.")
    }
  })
})
