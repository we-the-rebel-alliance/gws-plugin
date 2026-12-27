import { describe, expect, it } from "vitest"
import type { Runtime } from "../../src/provider/index.js"
import { docRead } from "../../src/provider/sources/doc.js"

const NOW = Date.parse("2026-12-27T12:00:00.000Z")
const ctx = { sessionId: "session-doc", agentId: "agent-doc" }

function makeRuntime(answer: (operation: string, input: Record<string, unknown>) => Record<string, unknown>): {
  runtime: Pick<Runtime, "read">
  calls: { operation: string; input: Record<string, unknown> }[]
} {
  const calls: { operation: string; input: Record<string, unknown> }[] = []
  return {
    calls,
    runtime: {
      async read(account: string, input: { operation: string; input?: Record<string, unknown> }) {
        const record = input.input ?? {}
        calls.push({ operation: input.operation, input: record })
        return {
          ok: true,
          account,
          operation: input.operation,
          service: "drive",
          data: answer(input.operation, record),
          trust: "untrusted",
        }
      },
    },
  }
}

describe("gws.doc snapshot source (doc_read)", () => {
  it("reads drive.read_file_content and preserves markdown line breaks", async () => {
    const { runtime, calls } = makeRuntime(() => ({
      title: "Quarterly Plan",
      fileContent: "Line one\r\n\r\n- Item A\n- Item B",
    }))
    const result = await docRead(runtime, () => NOW)("  doc-123  ", ctx, "work")
    expect(calls).toEqual([{ operation: "drive.read_file_content", input: { fileId: "doc-123" } }])
    expect(result.at).toBe("2026-12-27T12:00:00.000Z")
    expect(result.data).toEqual({ markdown: "# Quarterly Plan\n\nLine one\n\n- Item A\n- Item B" })
  })

  it("rejects empty or whitespace file ids and unsupported binary files", async () => {
    const { runtime } = makeRuntime(() => ({ textFormattingNotSupported: true }))
    await expect(docRead(runtime, () => NOW)("   ", ctx, "work")).rejects.toMatchObject({ code: "INPUT_INVALID" })
    await expect(docRead(runtime, () => NOW)("doc-1", ctx, "work")).rejects.toMatchObject({ code: "INPUT_INVALID" })
  })

  it("withholds documents holding secrets before clipping and clips large documents to 16 KiB", async () => {
    const secretToken = ["ghp", "1234567890abcdefghijklmnopqrstuvwxyz"].join("_")
    const secretRuntime = makeRuntime(() => ({
      title: "Notes",
      fileContent: `${"a".repeat(16_370)} ${secretToken}`,
    }))
    await expect(docRead(secretRuntime.runtime, () => NOW)("doc-secret", ctx, "work")).rejects.toMatchObject({ code: "PERMISSION_DENIED" })

    const largeRuntime = makeRuntime(() => ({
      title: "Long",
      fileContent: "Paragraph line.\n".repeat(2_000),
    }))
    const answer = await docRead(largeRuntime.runtime, () => NOW)("doc-long", ctx, "work")
    const markdown = (answer.data as { markdown: string }).markdown
    expect(markdown.length).toBeLessThanOrEqual(16 * 1024)
    expect(markdown.endsWith("…")).toBe(true)
    expect(markdown.includes("\n")).toBe(true)
  })
})
