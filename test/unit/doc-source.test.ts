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
    const result = await docRead(runtime, () => NOW)("doc-123", ctx, "work")
    expect(calls).toEqual([{ operation: "drive.read_file_content", input: { fileId: "doc-123" } }])
    expect(result.at).toBe("2026-12-27T12:00:00.000Z")
    expect(result.data).toEqual({ markdown: "# Quarterly Plan\n\nLine one\n\n- Item A\n- Item B" })
  })

  it("rejects empty, padded, oversized, or whitespace file ids and unsupported binary files", async () => {
    const { runtime } = makeRuntime(() => ({ textFormattingNotSupported: true }))
    await expect(docRead(runtime, () => NOW)("   ", ctx, "work")).rejects.toMatchObject({ code: "INPUT_INVALID" })
    await expect(docRead(runtime, () => NOW)("  doc-123  ", ctx, "work")).rejects.toMatchObject({ code: "INPUT_INVALID" })
    await expect(docRead(runtime, () => NOW)("doc 123", ctx, "work")).rejects.toMatchObject({ code: "INPUT_INVALID" })
    await expect(docRead(runtime, () => NOW)("a".repeat(201), ctx, "work")).rejects.toMatchObject({ code: "INPUT_INVALID" })
    await expect(docRead(runtime, () => NOW)("doc-1", ctx, "work")).rejects.toMatchObject({ code: "INPUT_INVALID" })
  })

  it("withholds secrets in raw title or body before clipping and enforces UTF-8 envelope cap and surrogate safety", async () => {
    const secretToken = ["ghp", "1234567890abcdefghijklmnopqrstuvwxyz"].join("_")
    const secretRuntime = makeRuntime(() => ({
      title: "Notes",
      fileContent: `${"a".repeat(16_370)} ${secretToken}`,
    }))
    await expect(docRead(secretRuntime.runtime, () => NOW)("doc-secret", ctx, "work")).rejects.toMatchObject({ code: "PERMISSION_DENIED" })

    const titleSecretRuntime = makeRuntime(() => ({
      title: `Line one\n${secretToken}`,
      fileContent: "Safe body",
    }))
    await expect(docRead(titleSecretRuntime.runtime, () => NOW)("doc-title-secret", ctx, "work")).rejects.toMatchObject({ code: "PERMISSION_DENIED" })

    const emptyRuntime = makeRuntime(() => ({ title: "", fileContent: "" }))
    expect((await docRead(emptyRuntime.runtime, () => NOW)("doc-empty", ctx, "work")).data).toEqual({ markdown: "(empty document)" })

    const controlRuntime = makeRuntime(() => ({
      title: "Dense",
      fileContent: "\u0001".repeat(15_000),
    }))
    const denseAnswer = await docRead(controlRuntime.runtime, () => NOW)("doc-dense", ctx, "work")
    expect(Buffer.byteLength(JSON.stringify({ data: denseAnswer.data, asOf: denseAnswer.at, trust: "untrusted" }), "utf8")).toBeLessThanOrEqual(65_536)

    const emojiRuntime = makeRuntime(() => ({
      title: "",
      fileContent: "😀".repeat(10_000),
    }))
    const emojiMarkdown = ((await docRead(emojiRuntime.runtime, () => NOW)("doc-emoji", ctx, "work")).data as { markdown: string }).markdown
    expect(emojiMarkdown.length).toBeLessThanOrEqual(16 * 1024)
    expect(emojiMarkdown.endsWith("…")).toBe(true)
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(emojiMarkdown)).toBe(false)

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
