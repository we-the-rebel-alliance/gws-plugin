import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { Audit } from "../../src/provider/audit.js"

function line(type: string, time: string, account?: string): string {
  return `${JSON.stringify({ specversion: "1.0", id: "id-example", time, type, source: "plugin://gws/0.1.0", data: { outcome: "success", ...(account === undefined ? {} : { account }) } })}\n`
}

describe("local audit retention", () => {
  it("prunes entries older than 30 days and purges only plugin.gws entries for one account", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gws-audit-test-"))
    try {
      const path = join(dir, "events.jsonl")
      const now = Date.parse("2026-12-20T00:00:00.000Z")
      const recent = "2026-12-19T00:00:00.000Z"
      const old = "2026-11-01T00:00:00.000Z"
      writeFileSync(
        path,
        line("plugin.read@1", recent, "work") +
          line("plugin.gws.operation_read@1", recent, "work") +
          line("plugin.gws.operation_read@1", recent, "personal") +
          line("plugin.gws.operation_read@1", old, "work"),
      )
      const audit = new Audit({ enabled: true, path }, "0.1.0")
      await audit.prune(30, now)
      const afterPrune = readFileSync(path, "utf8")
      expect(afterPrune).not.toContain(old)
      expect(afterPrune).toContain("plugin.read@1")
      await audit.purgeAccount("work")
      const afterPurge = readFileSync(path, "utf8")
      expect(afterPurge).toContain("plugin.read@1")
      expect(afterPurge).toContain("personal")
      const pluginLines = afterPurge
        .trim()
        .split("\n")
        .map((entry) => JSON.parse(entry) as { type: string; data?: { account?: string } })
        .filter((entry) => entry.type.startsWith("plugin.gws."))
      expect(pluginLines.some((entry) => entry.data?.account === "work")).toBe(false)
      audit.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("writes validated plugin events", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gws-audit-test-"))
    try {
      const path = join(dir, "events.jsonl")
      const audit = new Audit({ enabled: true, path }, "0.1.0")
      audit.emit({ event: "plugin.loaded", outcome: "success" })
      audit.emit({ event: "operation.read", outcome: "success", account: "work", category: "read", operation: "gmail.search_threads", durationMs: 12 })
      await new Promise((resolve) => setTimeout(resolve, 100))
      const text = readFileSync(path, "utf8")
      expect(text).toContain("plugin.gws.plugin_loaded@1")
      expect(text).toContain("plugin.gws.operation_read@1")
      audit.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
