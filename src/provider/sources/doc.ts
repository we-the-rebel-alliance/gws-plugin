import type { CallContext } from "../accounts.js"
import type { Runtime } from "../index.js"
import { recordOf, secretKindsOf } from "../domain/text.js"
import { GwsError } from "../errors.js"
import { type SnapshotData, snapshotEnvelope } from "./budget.js"
import { readData } from "./read.js"

/**
 * `doc_read`, the contract's `note` snapshot for Google Docs and readable Drive documents: reads one document by its
 * Drive file id through `drive.read_file_content`, screens raw title and content for secrets before clipping, and
 * returns bounded markdown for the contract's `note` output.
 */

/** The contract `note` output's markdown maximum (16 KiB). */
const DOC_MARKDOWN_MAX = 16 * 1024
/** The source's own envelope ceiling: the `gws.doc` declaration's `maxBytes`. */
const DOC_MAX_BYTES = 65_536

interface DocAnswer {
  readonly at: string
  readonly data: SnapshotData
}

function normalizeFileId(value: unknown): string {
  const fileId = typeof value === "string" ? value : ""
  if (fileId === "" || fileId.length > 200 || /\s/u.test(fileId)) {
    throw new GwsError("INPUT_INVALID", "doc_read needs one non-empty Drive file id of at most 200 characters without whitespace", {
      next: "Pass the document's exact Drive file id as fileId.",
    })
  }
  return fileId
}

function clipMarkdown(value: string, maxChars: number): string {
  const normalized = value.replace(/\r\n?/gu, "\n").trim()
  if (normalized.length <= maxChars) return normalized
  let kept = ""
  for (const char of normalized) {
    if (kept.length + char.length > maxChars - 1) break
    kept += char
  }
  return `${kept}…`
}

/** `doc_read` over `runtime`: returns `{ markdown }` inside the `note` output bounds. */
export function docRead(runtime: Pick<Runtime, "read">, now = Date.now) {
  return async (fileId: string, ctx: CallContext, account: string): Promise<DocAnswer> => {
    const id = normalizeFileId(fileId)
    const answer = recordOf(await readData({ runtime, account, operation: "drive.read_file_content", input: { fileId: id }, ctx }))
    if (answer["textFormattingNotSupported"] === true) {
      throw new GwsError("INPUT_INVALID", `the Drive file ${id} does not support text reading`, {
        next: "Choose a Google Doc, Slides, Sheets, PDF, Office or plain-text file.",
      })
    }
    const rawTitleInput = typeof answer["title"] === "string" ? answer["title"] : ""
    const rawContent = typeof answer["fileContent"] === "string" ? answer["fileContent"] : ""
    const secrets = secretKindsOf(rawTitleInput, rawContent)
    if (secrets.length > 0) {
      throw new GwsError("PERMISSION_DENIED", `the document was withheld because it holds a secret (${secrets.join(", ")})`, {
        next: "Open the document in Google Drive instead of reading it into a snapshot.",
      })
    }
    const rawTitle = rawTitleInput.replace(/[\r\n]+/gu, " ").trim()
    const combined =
      rawTitle !== "" && rawContent.trim() !== ""
        ? `# ${rawTitle}\n\n${rawContent.trim()}`
        : rawTitle !== ""
          ? `# ${rawTitle}`
          : rawContent.trim()
    const at = new Date(now()).toISOString()
    let markdown = combined === "" ? "(empty document)" : clipMarkdown(combined, DOC_MARKDOWN_MAX)
    while (Buffer.byteLength(JSON.stringify(snapshotEnvelope({ markdown }, at)), "utf8") > DOC_MAX_BYTES && markdown.length > 1) {
      const nextLen = Math.max(1, Math.floor(markdown.length * 0.8))
      markdown = clipMarkdown(markdown, nextLen)
    }
    return { at, data: { markdown } }
  }
}
