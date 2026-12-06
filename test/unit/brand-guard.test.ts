import { describe, expect, it } from "vitest"
import { NAMES, findBrands } from "../../scripts/brand-guard.mjs"

describe("the brand guard", () => {
  it("finds each product name, alone or with a name suffix", () => {
    for (const name of NAMES) {
      expect(findBrands(`The ${name} plugin`)).toEqual([[name, 1]])
      expect(findBrands(`${name}-ops`)).toEqual([[`${name}-ops`, 1]])
      expect(findBrands(`${name}_plugin`)).toEqual([[`${name}_plugin`, 1]])
    }
  })

  it("leaves ordinary words and longer words alone", () => {
    expect(findBrands("A catalogue of runes? No: a prune, a toque and a jellyfish.")).toEqual([])
  })

  it("reports one hit per name on a line, with its number", () => {
    const line = NAMES.join(" and ")
    expect(findBrands(`first\n${line}\n`)).toEqual(NAMES.map((name) => [name, 2]))
  })
})
