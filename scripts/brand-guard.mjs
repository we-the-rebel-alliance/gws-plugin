#!/usr/bin/env node
/**
 * The brand guard (principle 4.5, decision 0040's neighbour): a plugin names no product of ours in its code, manifest,
 * docs, skills, tests, scripts or changelog. The three names are assembled from their halves so this file does not
 * carry them either, and every tracked text file is read except the built bundle and the lockfile, which are output
 * and history.
 *
 * Run: node scripts/brand-guard.mjs
 */
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"

/** The names a committed file never carries, each assembled so this guard does not write one itself. */
export const NAMES = ["jel" + "ly", "to" + "qan", "ru" + "ne"]

/** One name, or a token that begins with one and a `-` or `_` suffix: `name`, `name-ops`, `name_ops`. */
const TOKEN = new RegExp(`\\b(?:${NAMES.join("|")})(?:[-_][\\w.+]*)?\\b`, "gi")

/** Files that are output, history or not text: the bundle, the lockfile, and anything binary. */
const SKIP = /^(?:dist\/|node_modules\/|\.git\/|package-lock\.json$)|\.(?:gz|png|jpe?g|gif|webp|ico|woff2?|ttf|otf|zip|pdf|wasm)$/i

/** Every brand name in `text`, as `[name, line]`, one hit per line and name. */
export function findBrands(text) {
  const found = []
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    const seen = new Set()
    for (const match of line.matchAll(TOKEN)) {
      const name = match[0].toLowerCase()
      if (seen.has(name)) continue
      seen.add(name)
      found.push([name, index + 1])
    }
  }
  return found
}

const files = execFileSync("git", ["ls-files", "-z"], { encoding: "utf8" }).split("\0").filter((path) => path !== "" && !SKIP.test(path))
let failed = false
for (const path of files) {
  let text
  try {
    text = readFileSync(path, "utf8")
  } catch {
    continue
  }
  if (text.includes("\0")) continue
  for (const [name, line] of findBrands(text)) {
    process.stderr.write(`${path}:${line}: carries ${name}\n`)
    failed = true
  }
}
if (failed) {
  process.stderr.write("brand-guard: a product name is in a committed file. Next step: remove it.\n")
  process.exitCode = 1
} else {
  console.log(`brand-guard: ${files.length} files carry no product name`)
}
