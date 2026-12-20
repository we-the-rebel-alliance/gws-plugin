import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import { refuseGmailMcp } from "../../src/handlers/mcp.js"
import { manifest } from "../../src/manifest.js"
import { catalog, commandIndex } from "../../src/provider/domain/manifest.js"
import { GMAIL_MCP_COVERAGE, gmailMcpNextStep, gmailMcpOperations, gmailMcpRemediation, type GmailMcpStatus } from "../../src/provider/domain/mcp.js"
import type { Runtime } from "../../src/provider/index.js"

const read = (path: string): string => readFileSync(new URL(path, import.meta.url), "utf8")

const withStatus = (status: GmailMcpStatus | undefined) => ({ gmailOnMcp: () => status === "connected" }) as unknown as Runtime
const interactive = withStatus("connected")
const headless = { gmailOnMcp: () => false } as unknown as Runtime

describe("Google's Gmail MCP server", () => {
  it("is recorded in the reference with its link and the date checked", () => {
    const reference = read("../../docs/reference/gmail-mcp-server.md").replace(/\s+/gu, " ")
    expect(reference).toContain("# Gmail's MCP server")
    expect(reference).toContain("https://developers.google.com/workspace/guides/configure-mcp-servers")
    expect(reference).toContain("checked on 28 November 2026")
    expect(reference).toContain("https://gmailmcp.googleapis.com/mcp/v1")
    expect(reference).toContain("Use this client for an AI-powered agent")
    expect(reference).toContain("plugin-contract/issues/109")
  })

  it("names only operations the pinned catalog has", () => {
    const index = commandIndex()
    for (const operation of gmailMcpOperations()) {
      expect(index.methods.has(operation) || index.helpers.has(operation), operation).toBe(true)
    }
  })

  it("declares every covered tool, and only tools it covers", () => {
    const declared = new Set(Object.keys(manifest.methods).filter((method) => method.startsWith("mcp:")).map((method) => method.slice(4)))
    const covered = new Set(Object.values(GMAIL_MCP_COVERAGE).flatMap((entry) => entry.tools))
    expect([...declared].sort()).toEqual([...covered].sort())
    expect(manifest.methods["mcp:*"]).toBeUndefined()
  })

  it("restores every covered operation to the register methods that run the plugin fallback", () => {
    const index = commandIndex()
    for (const operation of gmailMcpOperations()) {
      const category = index.methods.get(operation)?.category ?? index.helpers.get(operation)?.category
      if (category === "read") {
        expect(manifest.methods.read?.operations, operation).toContain(operation)
        continue
      }
      expect(["write", "send", "delete"], operation).toContain(category)
      expect(manifest.methods[`plan_${category}`]?.operations, `${operation} plan`).toContain(operation)
      expect(manifest.methods[category!]?.operations, operation).toContain(operation)
    }
    for (const method of ["read", "plan_write", "plan_send", "plan_delete", "write", "send", "delete"]) {
      const operations = manifest.methods[method]?.operations ?? []
      expect(new Set(operations).size, method).toBe(operations.length)
      expect(operations, method).toEqual([...operations].sort())
    }
    // An export to a file and an admin audit are acts Google's server does not offer, so those classes keep the reads.
    expect(manifest.methods["export"]?.operations).toContain("gmail.users.messages.get")
    expect(manifest.methods["plan_export"]?.operations).toContain("gmail.users.messages.list")
    expect(manifest.methods["admin"]?.operations).toContain("gmail.users.messages.get")
    expect(manifest.methods["plan_admin"]?.operations).toContain("gmail.users.messages.get")
    // The special mail actions keep their own operations and gain no unrelated covered operations.
    expect(manifest.methods["plan_reply_mail"]?.operations).not.toContain("gmail.users.messages.send")
    expect(manifest.methods["archive_mail"]?.operations).not.toContain("gmail.users.messages.trash")
    // The Gmail source still reads history through the plugin's own pipeline.
    const source = manifest.sources.find((entry) => entry.id === "gws.gmail")
    expect(source?.operations).toContain("gmail.users.history.list")
  })

  it("refuses a covered operation only while the Gmail MCP server is connected, and names the alias's tool", () => {
    expect(() => refuseGmailMcp(interactive, "gmail.users.messages.send", "work", "plan_send")).toThrow(
      /^MCP_HANDOFF: Gmail\.users\.messages\.send is served by Google's Gmail MCP server, and plan_send no longer runs it\. Next step: Call `gws-work_send_message` instead/,
    )
    expect(() => refuseGmailMcp(interactive, "gmail.users.messages.list", "work", "read")).toThrow(/gws-work_search_threads/)
    expect(() => refuseGmailMcp(interactive, "gmail.users.messages.modify", "work", "plan_write")).toThrow(/gws-work_update_message_labels/)
    for (const status of ["failed", "needs_auth", "pending", "disabled", "missing"] as const) {
      const runtime = withStatus(status)
      expect(() => refuseGmailMcp(runtime, "gmail.users.messages.send", "work", "plan_send"), status).not.toThrow()
      expect(() => refuseGmailMcp(runtime, "gmail.users.messages.modify", "work", "plan_write"), status).not.toThrow()
      expect(() => refuseGmailMcp(runtime, "gmail.users.messages.list", "work", "read"), status).not.toThrow()
      expect(() => refuseGmailMcp(runtime, "gmail.users.messages.trash", "work", "plan_delete"), status).not.toThrow()
    }
    expect(() => refuseGmailMcp(headless, "gmail.users.messages.send", "work", "plan_send")).not.toThrow()
    expect(() => refuseGmailMcp(interactive, "drive.files.list", "work", "read")).not.toThrow()
    expect(() => refuseGmailMcp(interactive, "gmail.users.messages.get", "work", "plan_export")).not.toThrow()
    expect(() => refuseGmailMcp(interactive, "gmail.users.messages.get", "work", "plan_admin")).not.toThrow()
  })

  it("gives actionable remediation for each non-connected state, with no raw error and no named MCP tool", () => {
    expect(gmailMcpRemediation("connected")).toBeUndefined()
    for (const status of ["failed", "needs_auth", "pending", "disabled", "missing"] as const) {
      const text = gmailMcpRemediation(status) ?? ""
      expect(text.length, status).toBeGreaterThan(0)
      expect(text.length, status).toBeLessThanOrEqual(160)
      expect(text, status).not.toMatch(/\bgws_/)
    }
    const failed = gmailMcpRemediation("failed") ?? ""
    expect(failed).toContain("AI-powered agent")
    expect(failed).toContain("Google Auth Platform")
    expect(failed).toContain("gmailmcp.googleapis.com")
    expect(failed).toContain("gmail.googleapis.com")
    expect(failed).toContain("reload")
    expect(gmailMcpRemediation("needs_auth")).toContain("/connect")
    for (const status of ["pending", "disabled", "missing"] as const) {
      const text = gmailMcpRemediation(status) ?? ""
      expect(text).toContain("status")
      expect(text).toContain("reload")
    }
  })

  it("hides a covered operation from the catalog and keeps one the server does not cover", () => {
    const hidden = new Set(gmailMcpOperations())
    const covered = catalog({ query: "gmail messages list", include: ["methods"] }, undefined, hidden)
    expect(covered.entries.some((entry) => entry.id === "gmail.users.messages.list")).toBe(false)
    const history = catalog({ query: "gmail history list", include: ["methods"] }, undefined, hidden)
    expect(history.entries.some((entry) => entry.id === "gmail.users.history.list")).toBe(true)
  })

  it("names every alternative tool for an operation several tools serve", () => {
    const next = gmailMcpNextStep("gmail.users.messages.modify", "gws")
    expect(next).toContain("`gws_update_message_labels`")
    expect(next).toContain("or `gws_unmark_message_spam`")
    expect(gmailMcpNextStep("gmail.users.settings.getVacation", "gws")).toBeUndefined()
  })
})
