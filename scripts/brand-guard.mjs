#!/usr/bin/env node
/**
 * The brand guard (principle 4.5, decision 0040's neighbour): a plugin names no product of ours in a file name, its
 * code, manifest, docs, skills, tests, scripts or changelog. The three names are assembled from their halves so this
 * file does not carry them either, and every tracked text file is read except the built bundle and the lockfile, which
 * are output and history.
 *
 * Run: node scripts/brand-guard.mjs
 *      node scripts/brand-guard.mjs --self-test
 */
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"

/** The names a committed path or file never carries, each assembled so this guard does not write one itself. */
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

/** Every tracked path the guard reads. */
function tracked() {
  return execFileSync("git", ["ls-files", "-z"], { encoding: "utf8" }).split("\0").filter((path) => path !== "" && !SKIP.test(path))
}

/** Every problem in the tracked files, each as `path:line: carries name`. */
export function guard() {
  const problems = []
  for (const path of tracked()) {
    for (const [name] of findBrands(path)) problems.push(`${path}: carries ${name} in its path`)
    let text
    try {
      text = readFileSync(path, "utf8")
    } catch {
      continue
    }
    if (text.includes("\0")) continue
    for (const [name, line] of findBrands(text)) problems.push(`${path}:${line}: carries ${name}`)
  }
  return problems
}

/** The assertions `--self-test` runs, so the test can prove the guard itself. */
export function selfTest() {
  for (const name of NAMES) {
    if (findBrands(name).length !== 1) throw new Error(`${name} is not found alone`)
    if (findBrands(`${name}-ops`).length !== 1) throw new Error(`${name}-ops is not found as a token`)
    if (findBrands(`${name}_plugin`).length !== 1) throw new Error(`${name}_plugin is not found as a token`)
  }
  if (findBrands("A catalogue of runes? No: a prune, a toque and a jellyfish.").length !== 0) throw new Error("an ordinary word is found")
  return NAMES.length
}

function main(argv) {
  if (argv.includes("--self-test")) {
    const names = selfTest()
    console.log(`brand-guard: self-test ok, ${names} names`)
    return
  }
  const problems = guard()
  if (problems.length > 0) {
    for (const problem of problems) process.stderr.write(`${problem}\n`)
    process.stderr.write("brand-guard: a product name is in a committed path or file. Next step: remove it.\n")
    process.exitCode = 1
    return
  }
  console.log(`brand-guard: ${tracked().length} files carry no product name`)
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2))
