import { describe, expect, it } from "vitest"
import { parseApprovalPrompt, promptKey } from "../../src/provider/process/hitl.js"

describe("gwscli approval prompt parsing", () => {
  it("parses option identifiers and puts allow first and deny last", () => {
    const parsed = parseApprovalPrompt("Allow this app to use send_message?\n\napproval_choice\n(Options: DENY_ONCE, ALLOW_ONCE, ALLOW_TOOL_ALWAYS)\n")
    expect(parsed).toBeDefined()
    expect(parsed?.choices.map((choice) => choice.value)).toEqual(["ALLOW_ONCE", "ALLOW_TOOL_ALWAYS", "DENY_ONCE"])
    expect(parsed?.choices[0]?.label).toBe("Allow once")
    expect(parsed?.choices[2]?.label).toBe("Don't allow")
    expect(parsed?.text).toContain("Allow this app to use send_message?")
    expect(promptKey(parsed!)).toContain("ALLOW_ONCE")
  })

  it("returns undefined until the options line is complete", () => {
    expect(parseApprovalPrompt("Allow this app to use send_message?\n")).toBeUndefined()
  })

  it("falls back to known labels when identifiers are absent", () => {
    const parsed = parseApprovalPrompt("(Options: Don't allow)\nAllow once\n")
    expect(parsed?.choices.some((choice) => choice.value === "DENY_ONCE")).toBe(true)
  })
})
