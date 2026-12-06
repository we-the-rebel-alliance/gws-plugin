import { execFileSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { NAMES, findBrands, selfTest } from "../../scripts/brand-guard.mjs"

const script = fileURLToPath(new URL("../../scripts/brand-guard.mjs", import.meta.url))

describe("the brand guard", () => {
  it("finds each product name, alone, with a name suffix, and in a file name", () => {
    for (const name of NAMES) {
      expect(findBrands(`The ${name} plugin`)).toEqual([[name, 1]])
      expect(findBrands(`${name}-ops`)).toEqual([[`${name}-ops`, 1]])
      expect(findBrands(`${name}_plugin`)).toEqual([[`${name}_plugin`, 1]])
      expect(findBrands(`${name}-notes.md`)).toEqual([[`${name}-notes.md`, 1]])
    }
  })

  it("leaves ordinary words and longer words alone", () => {
    expect(findBrands("A catalogue of runes? No: a prune, a toque and a jellyfish.")).toEqual([])
  })

  it("reports one hit per name on a line, with its number", () => {
    const line = NAMES.join(" and ")
    expect(findBrands(`first\n${line}\n`)).toEqual(NAMES.map((name) => [name, 2]))
  })

  it("passes its own self-test and the committed tree", () => {
    expect(selfTest()).toBe(NAMES.length)
    const selfTestRun = execFileSync(process.execPath, [script, "--self-test"], { encoding: "utf8" })
    expect(selfTestRun).toContain("self-test ok")
    const run = execFileSync(process.execPath, [script], { encoding: "utf8" })
    expect(run).toContain("carry no product name")
  })
})
