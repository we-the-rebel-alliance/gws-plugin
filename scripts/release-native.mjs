#!/usr/bin/env node
/**
 * Write the release form of `manifest/native.json` for the tag being released.
 *
 * The `native` workflow builds the `gws` files on master and records its own tag, commit and run in the candidate
 * manifest. The binaries are the pinned upstream `gws`, so a later release does not rebuild them: release prep runs
 * this script to rewrite the committed `manifest/native.json`, keeping the `built` record and digests and writing the
 * release tag into `tag` and every asset URL before `npm pack`. The tarball's `manifest/native.json` therefore already
 * names the release tag. The release workflow's `native` job verifies the committed manifest and uses this script to
 * produce the tag copy it attaches; it does not rewrite the packed tarball after the fact. A tag other than
 * `v<package.json version>` is refused, so a release cannot publish a manifest for another version.
 *
 * Usage:
 *   node scripts/release-native.mjs [--manifest <path>] [--tag <tag>] [--out <path>] [--dry-run]
 *
 * With no `--tag` it uses `v<package.json version>`. `--dry-run` prints the release manifest and writes nothing.
 */
import { readFileSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..")
const HEX40 = /^[0-9a-f]{40}$/
const PLAIN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const REPOSITORY = /^[\w.-]+\/[\w.-]+$/

const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value)

const fail = (message) => {
  throw new Error(`release-native: ${message}`)
}

/**
 * The release form of a parsed manifest: the tag and every asset URL name the tag, and `built` keeps the commit, run and
 * workflow that produced the gzips. The committed manifest must be the asset of its own tag before it is retagged.
 */
export function releaseManifest(manifest, { tag, version }) {
  const expected = `v${version}`
  if (tag !== expected) fail(`tag ${JSON.stringify(tag)} is not ${expected} from package.json`)
  if (!isRecord(manifest)) fail("the manifest is not an object")
  if (manifest.schema !== 1) fail(`the manifest schema is ${manifest.schema}, not 1`)
  if (typeof manifest.repository !== "string" || !REPOSITORY.test(manifest.repository)) fail("the manifest repository is not owner/name")
  const built = manifest.built
  if (
    !isRecord(built) ||
    typeof built.commit !== "string" ||
    !HEX40.test(built.commit) ||
    !Number.isInteger(built.run) ||
    built.run <= 0 ||
    typeof built.workflow !== "string" ||
    built.workflow === ""
  ) {
    fail("the manifest build record is not a commit, a run and a workflow")
  }
  if (!isRecord(manifest.modules) || Object.keys(manifest.modules).length === 0) fail("the manifest has no modules")
  const modules = {}
  for (const [module, platforms] of Object.entries(manifest.modules)) {
    if (!isRecord(platforms) || Object.keys(platforms).length === 0) fail(`the manifest module ${module} has no platforms`)
    modules[module] = {}
    for (const [platform, entry] of Object.entries(platforms)) {
      if (!isRecord(entry) || typeof entry.name !== "string" || !PLAIN.test(entry.name)) fail(`the manifest ${module} ${platform} has no plain asset name`)
      const url = `https://github.com/${manifest.repository}/releases/download/${manifest.tag}/${entry.name}`
      if (entry.url !== url) fail(`the manifest ${module} ${platform} URL is not the asset of its tag ${manifest.tag}`)
      modules[module][platform] = {
        ...entry,
        url: `https://github.com/${manifest.repository}/releases/download/${tag}/${entry.name}`,
      }
    }
  }
  return { ...manifest, tag, modules }
}

/** The manifest's text, with the two-space indentation and the final newline the repository uses. */
export function releaseManifestText(manifest) {
  return `${JSON.stringify(manifest, null, 2)}\n`
}

function readJson(path, label) {
  try {
    return JSON.parse(readFileSync(path, "utf8"))
  } catch (error) {
    fail(`${label} cannot be read as JSON (${error instanceof Error ? error.message : String(error)})`)
  }
}

function main(argv) {
  const flags = { manifest: join(ROOT, "manifest", "native.json"), out: undefined, tag: undefined, dryRun: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === "--manifest") flags.manifest = argv[++index]
    else if (arg === "--out") flags.out = argv[++index]
    else if (arg === "--tag") flags.tag = argv[++index]
    else if (arg === "--dry-run") flags.dryRun = true
    else fail(`unknown argument ${arg}`)
  }
  const { version } = readJson(join(ROOT, "package.json"), "package.json")
  const tag = flags.tag ?? `v${version}`
  const released = releaseManifest(readJson(flags.manifest, flags.manifest), { tag, version })
  const text = releaseManifestText(released)
  if (flags.dryRun) {
    process.stdout.write(text)
    return
  }
  const out = flags.out ?? flags.manifest
  writeFileSync(out, text)
  console.log(`release-native: ${out} names ${tag}, built from ${released.built.commit.slice(0, 12)} in run ${released.built.run}`)
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2))
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
