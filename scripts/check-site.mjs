#!/usr/bin/env node
/**
 * The built site's own proof (decision 0040, item 5): every face the site sets text in is in the built output, each
 * licence is beside its faces, the stylesheet names OpenMono for code, and no page, stylesheet or theme asks another
 * host for a font.
 *
 * Run: node scripts/check-site.mjs [site]
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs"
import { join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"

/** The faces the site must carry, by directory. */
export const FACES = Object.freeze({
  openmono: ["OpenMono-Regular.woff2", "OpenMono-Italic.woff2", "OpenMono-SemiBold.woff2", "OpenMono-Bold.woff2"],
  inter: ["InterVariable.woff2", "InterVariable-Italic.woff2"],
})

/** The hosts a font is never fetched from. */
const FONT_HOST = /fonts\.googleapis\.com|fonts\.gstatic\.com|use\.typekit\.net|fonts\.bunny\.net|fontsource/i

/** Every file under `root`, relative to it. */
function files(root) {
  const found = []
  const walk = (directory) => {
    for (const name of readdirSync(directory)) {
      const path = join(directory, name)
      if (statSync(path).isDirectory()) walk(path)
      else found.push(relative(root, path))
    }
  }
  walk(root)
  return found.sort()
}

/**
 * Every problem in the built site at `root`: a missing face, licence or stylesheet declaration, or a file that names a
 * font host. An empty list means the site serves every byte it reads.
 */
export function checkSite(root) {
  const problems = []
  for (const [directory, faces] of Object.entries(FACES)) {
    for (const face of faces) {
      const path = join(root, "fonts", directory, face)
      if (!existsSync(path)) problems.push(`${relative(root, path)}: missing`)
    }
    const licence = join(root, "fonts", directory, "OFL.txt")
    if (!existsSync(licence)) problems.push(`${relative(root, licence)}: missing`)
  }
  const stylesheet = join(root, "stylesheets", "extra.css")
  if (!existsSync(stylesheet)) {
    problems.push(`${relative(root, stylesheet)}: missing`)
  } else {
    const css = readFileSync(stylesheet, "utf8")
    if (!css.includes('--md-code-font: "OpenMono"')) problems.push(`${relative(root, stylesheet)}: no --md-code-font: "OpenMono"`)
    if (!css.includes('--md-text-font: "Inter"')) problems.push(`${relative(root, stylesheet)}: no --md-text-font: "Inter"`)
  }
  for (const path of files(root)) {
    let text
    try {
      text = readFileSync(join(root, path), "utf8")
    } catch {
      continue
    }
    if (text.includes("\0")) continue
    const hit = FONT_HOST.exec(text)
    if (hit !== null) problems.push(`${path}: names ${hit[0]}, a font host`)
  }
  return problems
}

function main() {
  const root = resolve(process.argv[2] ?? "site")
  const problems = checkSite(root)
  if (problems.length > 0) {
    for (const problem of problems) process.stderr.write(`check-site: ${problem}\n`)
    process.exitCode = 1
    return
  }
  console.log(`check-site: ${root} carries every face and asks no font host`)
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main()
