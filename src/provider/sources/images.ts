import type { CallContext } from "../accounts.js"
import type { Runtime } from "../index.js"
import { GwsError } from "../errors.js"
import { recordOf } from "../domain/text.js"
import { readData } from "./read.js"

/**
 * `images_read`, the contract's image snapshot: one Google picture, as a data URI, for a consumer that draws it.
 *
 * - A Drive file id is read through gwscli, as the account: the file's metadata, then its bytes. The answer's media
 *   type comes from the bytes' own header, never from a name or Drive's MIME type, so a file that lies about its kind
 *   is still drawn correctly or refused.
 * - PNG, JPEG and WebP are drawn, the three the `image` output draws; every other kind, GIF included, is refused rather
 *   than guessed at, and a picture over the source's byte ceiling is refused rather than cut short.
 * - A Slides page is read through `slides.read_slide_page_thumbnail`, and the thumbnail link it answers is refused
 *   here: this source reads bytes through the account's own gwscli, never a bare https fetch without one.
 * - Nothing is kept: no bytes in memory after the call, and no address in an error, a log or the audit.
 */

/** The picture types the source draws, by the media type it answers: exactly the `image` output's own three. */
export const IMAGE_MIMES = ["image/png", "image/jpeg", "image/webp"] as const
export type ImageMime = (typeof IMAGE_MIMES)[number]

/** The most bytes one picture may take: the contract's data-URI ceiling leaves room for the rest of the answer. */
export const IMAGE_MAX_BYTES = 700 * 1024

/** One read picture: its media type and its bytes, base64 encoded. */
export interface ImageAnswer {
  readonly mime: ImageMime
  readonly base64: string
}

/** A MIME type this source draws, or undefined for a type it does not. */
export function imageMime(value: unknown): ImageMime | undefined {
  if (typeof value !== "string") return undefined
  const mime = value.trim().toLowerCase()
  return (IMAGE_MIMES as readonly string[]).includes(mime) ? (mime as ImageMime) : undefined
}

/** The media type the bytes themselves name, by their first bytes. */
export function sniffMime(bytes: Uint8Array): ImageMime | undefined {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png"
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg"
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp"
  }
  return undefined
}

/** The bytes a gwscli download answered: base64 in a named field, or a data URI. */
function bytesOf(value: unknown): Uint8Array | undefined {
  const record = recordOf(value)
  const candidate =
    typeof value === "string" ? value : typeof record["fileContent"] === "string" ? (record["fileContent"] as string) : typeof record["content"] === "string" ? (record["content"] as string) : undefined
  if (candidate === undefined || candidate === "") return undefined
  const base64 = candidate.startsWith("data:") ? candidate.slice(candidate.indexOf(",") + 1) : candidate
  try {
    const bytes = Buffer.from(base64, "base64")
    return bytes.length === 0 ? undefined : new Uint8Array(bytes)
  } catch {
    return undefined
  }
}

/**
 * The picture answer, as the `image` output draws one: exactly one of `url` and `dataUri`, an `alt`, and the
 * contract's screenshot-free data URI for the three types the output accepts.
 */
export function imageSnapshot(answer: ImageAnswer, at: string): { data: Record<string, unknown>; asOf: string; trust: "untrusted" } {
  return { data: { dataUri: `data:${answer.mime};base64,${answer.base64}`, alt: "A picture from Google Workspace" }, asOf: at, trust: "untrusted" }
}

/**
 * One picture from a Drive file, as a data URI. `runtime.read` runs each read under the plugin's read policy; `ctx`
 * cancels them.
 */
export function imagesRead(runtime: Pick<Runtime, "read">, now = Date.now) {
  return async (fileId: string, ctx: CallContext, account: string): Promise<{ answer: ImageAnswer; at: string }> => {
    const read = (operation: string, input: Record<string, unknown>): Promise<Record<string, unknown>> =>
      readData({ runtime, account, operation, input, ctx })
    const metadata = await read("drive.get_file_metadata", { fileId })
    const name = typeof metadata["name"] === "string" ? (metadata["name"] as string) : fileId
    const declared = imageMime(metadata["mimeType"])
    if (declared === undefined) {
      throw new GwsError("INPUT_INVALID", `the Drive file ${name} is not a PNG, JPEG or WebP picture`, {
        next: "Pass the id of a picture Drive stores, or export it to a file with plan_export and commit_export.",
      })
    }
    const size = typeof metadata["size"] === "string" && /^\d{1,15}$/u.test(metadata["size"] as string) ? Number(metadata["size"]) : undefined
    if (size !== undefined && size > IMAGE_MAX_BYTES) {
      throw new GwsError("TOO_LARGE", `the picture ${name} is larger than ${IMAGE_MAX_BYTES} bytes`, {
        next: "Use a smaller picture, or ask the person to resize it.",
      })
    }
    const downloaded = await read("drive.download_file_content", { fileId })
    const bytes = bytesOf(downloaded["fileContent"] ?? downloaded["content"] ?? downloaded)
    if (bytes === undefined) {
      throw new GwsError("GWS_UNAVAILABLE", `gwscli answered no bytes for the Drive picture ${name}`, {
        next: "Retry once; if it fails again, tell the person the picture could not be read.",
      })
    }
    if (bytes.length > IMAGE_MAX_BYTES) {
      throw new GwsError("TOO_LARGE", `the picture ${name} is ${bytes.length} bytes, over ${IMAGE_MAX_BYTES}`, {
        next: "Use a smaller picture, or ask the person to resize it.",
      })
    }
    const sniffed = sniffMime(bytes)
    if (sniffed === undefined) {
      throw new GwsError("INPUT_INVALID", `the Drive file ${name} holds no PNG, JPEG or WebP picture`, {
        next: "Pass the id of a picture Drive stores, or export it to a file with plan_export and commit_export.",
      })
    }
    return {
      answer: { mime: sniffed, base64: Buffer.from(bytes).toString("base64") },
      at: new Date(now()).toISOString(),
    }
  }
}
