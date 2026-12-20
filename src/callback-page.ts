import { readFileSync } from "node:fs"
import type { ServerResponse } from "node:http"
import { connectionPage, parsePresentation } from "@we-the-rebel-alliance/plugin-contract/presentation"
import { manifest } from "./manifest.js"

// In both src/ and dist/ these files are one level below the installed package root.
// Read only the plugin's own files. No provider text or callback parameters belong in the page.
const presentation = parsePresentation(JSON.parse(readFileSync(new URL("../presentation.v1.json", import.meta.url), "utf8")), manifest)
const providerIcon = `data:image/png;base64,${readFileSync(new URL("../assets/icon-128.png", import.meta.url), "base64")}`

/** Browser approval is a receipt. The host checks the active account and its grant. */
export function respond(
  response: ServerResponse,
  status: number,
  stage: "received" | "waiting" | "failed" | "cancelled" | "verifying",
  title?: string,
  body?: string,
): void {
  if (response.writableEnded) return
  const page = connectionPage({ presentation, providerIcon, stage, ...(title && { title }), ...(body && { body }) })
  response.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    connection: "close",
    "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
  })
  response.end(page)
}
