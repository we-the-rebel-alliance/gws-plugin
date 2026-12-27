import { describe, expect, it } from "vitest"
import { createHandlers } from "../../src/handlers/index.js"
import { manifest, packageVersion } from "../../src/manifest.js"
import { readSkills } from "../../src/skills.js"

describe("tool, namespace and skill descriptions", () => {
  it("keeps the namespace and every tool description single-line and within their limits", () => {
    expect(manifest.plugin.summary.trim()).not.toBe("")
    expect(manifest.plugin.summary.length).toBeLessThanOrEqual(400)
    expect(manifest.plugin.summary).not.toContain("\n")
    const handlers = createHandlers({
      runtime: {} as never,
      manifest,
      version: packageVersion,
      state: { hostVersion: "2.6.7", accountProblems: [] },
    })
    expect(Object.keys(handlers)).toHaveLength(Object.keys(manifest.methods).length)
    for (const [name, handler] of Object.entries(handlers)) {
      expect(handler.description.trim(), name).not.toBe("")
      expect(handler.description.length, name).toBeLessThanOrEqual(300)
      expect(handler.description, name).not.toContain("\n")
    }
  })

  it("keeps every skill description single-line and at most 300 characters", () => {
    for (const skill of readSkills()) {
      expect(skill.description.trim(), skill.name).not.toBe("")
      expect(skill.description.length, skill.name).toBeLessThanOrEqual(300)
      expect(skill.description, skill.name).not.toContain("\n")
    }
  })
})
