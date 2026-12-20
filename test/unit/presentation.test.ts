import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import { ACCESS_SCOPES, IDENTITY_SCOPES, ON_DEMAND_SCOPES } from "../../src/provider/domain/scopes.js"

const presentation = JSON.parse(readFileSync(new URL("../../presentation.v1.json", import.meta.url), "utf8"))
const { plugin } = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).capabilities

describe("connection presentation", () => {
  it("only describes the provider, its artwork and the connection review", () => {
    expect(presentation).toStrictEqual({
      schemaVersion: 1,
      provider: { id: plugin.name, label: plugin.title },
      artwork: [
        { iconIndex: 0, purpose: "provider", background: "light" },
        { iconIndex: 1, purpose: "provider", background: "light", size: 128 },
        { iconIndex: 2, purpose: "provider", background: "light", size: 256 },
      ],
      connection: {
        accountLabel: "Google account",
        instructions: expect.stringMatching(/review.*permissions/i),
        setup: { kind: "provider_registration", audience: "admin" },
        scopeDescriptions: expect.any(Object),
      },
    })
    expect(JSON.stringify(presentation)).not.toMatch(/OpenCode|clientSecret|clientId|redirectUri|access_token|refresh_token|<[^>]+>/i)
  })

  it("describes every identity, service and on-demand scope without suggesting a default grant", () => {
    const scopes = new Set([
      ...IDENTITY_SCOPES,
      ...Object.values(ACCESS_SCOPES).flatMap(({ read, write }) => [...read, ...write]),
      ...Object.keys(ON_DEMAND_SCOPES),
    ])
    const descriptions = presentation.connection.scopeDescriptions
    expect(Object.keys(descriptions).sort()).toEqual([...scopes].sort())
    for (const scope of scopes) {
      expect(descriptions[scope], scope).toMatch(/^[A-Z][^\n<>]{1,238}\.$/)
      expect(descriptions[scope], scope).not.toContain("https://")
    }
    expect(descriptions["https://mail.google.com/"]).toContain("permanently delete")
  })
})
