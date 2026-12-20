import { describe, expect, it } from "vitest"
import { readFileSync } from "node:fs"
import { catalogue, commandOf, effectiveCategory, operationsFor } from "../../src/provider/catalogue.js"
import { GWS_VERSION } from "../../src/provider/domain/backend.js"
import { requestedScopes, serviceScopes } from "../../src/provider/domain/scopes.js"

const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as {
  capabilities: { methods: Record<string, { operations?: string[] }> }
}

describe("official gwscli catalogue", () => {
  it("pins the official version and covers all nine services and 101 commands", () => {
    const cat = catalogue()
    expect(cat.gwscliVersion).toBe(GWS_VERSION)
    expect(cat.services).toEqual(["calendar", "chat", "docs", "drive", "gmail", "people", "sheets", "slides", "tasks"])
    expect(cat.commands).toHaveLength(101)
    expect(new Set(cat.commands.map((command) => command.id)).size).toBe(101)
  })

  it("classifies download_file_content as export only when it has a destination path", () => {
    const download = commandOf("drive.download_file_content")!
    expect(effectiveCategory(download, {})).toBe("read")
    expect(effectiveCategory(download, { destinationPath: "/tmp/example" })).toBe("export")
  })

  it("matches the manifest's operation lists for every read and commit method", () => {
    for (const category of ["write", "send", "share", "delete", "export"] as const) {
      expect(pkg.capabilities.methods[`plan_${category}`]?.operations).toEqual(operationsFor(category))
      expect(pkg.capabilities.methods[`commit_${category}`]?.operations).toEqual(operationsFor(category))
    }
    expect(pkg.capabilities.methods["read"]?.operations).toEqual(operationsFor("read"))
  })

  it("derives read and write scopes from recommended command scopes", () => {
    expect(serviceScopes("gmail").read).toContain("https://www.googleapis.com/auth/gmail.readonly")
    expect(serviceScopes("gmail").write).toContain("https://www.googleapis.com/auth/gmail.send")
    const scopes = requestedScopes(["gmail"], "read")
    expect(scopes).toContain("https://www.googleapis.com/auth/gmail.readonly")
    expect(scopes).not.toContain("https://www.googleapis.com/auth/gmail.send")
    expect(scopes).toContain("openid")
  })
})
