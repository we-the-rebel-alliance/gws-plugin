#!/usr/bin/env node
/**
 * Fetches and verifies pinned official Google Workspace CLI (`gwscli`) binaries from dl.google.com.
 *
 *   node scripts/build-native.mjs [--all] [--target <target>]
 *       Development: puts each verified binary at .cache/gwscli/<target>/gwscli for tests and catalogue generation.
 *
 *   node scripts/build-native.mjs --release <dir> --tag <tag> --repository <owner/repo> --commit <sha> --run <id>
 *       Legacy stable release: writes <dir>/gwscli-<target>.gz and <dir>/native-manifest.json from the verified
 *       binaries. Beta release builds are disabled: a branch ref in worker environment does not prove that no tag
 *       exists or that an independent protected verifier attested the build, so beta assets must not be built here.
 *
 * Every download is checked against the SHA-256 and byte size in native/provenance.json and the original pins in
 * native/pins.json before anything is written.
 */
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { gzipSync } from "node:zlib"
import { ORIGINAL, verifyPinsData, verifyProvenanceData } from "./verify-native.mjs"

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..")
const PROVENANCE = join(ROOT, "native", "provenance.json")
const PINS = join(ROOT, "native", "pins.json")
const DOWNLOADS = join(ROOT, ".cache", "gwscli-downloads")
const MODULE = "gwscli"
const HEX40 = /^[0-9a-f]{40}$/

const readProvenance = () => JSON.parse(readFileSync(PROVENANCE, "utf8"))
const readPins = () => JSON.parse(readFileSync(PINS, "utf8"))
const sha256 = (path) => createHash("sha256").update(readFileSync(path)).digest("hex")

/** Beta release builds stay disabled without an independent protected verifier and central authority. */
export function assertBetaReleaseDisabled(tag, version) {
  const beta = String(tag).startsWith("beta-") || String(tag).includes("-beta") || String(version).endsWith("-beta") || String(version).includes("-beta")
  if (beta) {
    throw new Error("beta native release builds are disabled: no independent protected verifier authority or actual pre-tag attestation is configured")
  }
}

function run(command, args) {
  const result = spawnSync(command, args, { encoding: "utf8", shell: false })
  if (result.error) throw new Error(`${command} failed to start: ${result.error.message}`)
  if (result.status !== 0) throw new Error(`${command} ${args[0]} failed (exit ${result.status}): ${result.stderr.trim()}`)
  return result.stdout
}

/** The pinned binary for target, downloaded when needed and checked against the pinned digest and size. */
function verifiedBinary(target, provenance) {
  const entry = provenance.targets[target]
  if (!entry) throw new Error(`unknown target ${target}; known: ${Object.keys(provenance.targets).join(", ")}`)
  const pinned = entry.download
  if (!pinned || !/^https:\/\/dl\.google\.com\//.test(pinned.url)) throw new Error(`${target}: download URL must be on dl.google.com`)
  const expected = ORIGINAL.targets[target]
  if (!expected) throw new Error(`${target}: not in the original native pins`)
  if (pinned.url !== expected.upstream.url || pinned.sha256 !== expected.upstream.sha256 || pinned.bytes !== expected.upstream.bytes) {
    throw new Error(`${target}: native/provenance.json does not match the original verified upstream pin`)
  }
  mkdirSync(DOWNLOADS, { recursive: true })
  const path = join(DOWNLOADS, `${target}-${pinned.sha256.slice(0, 16)}`)
  if (existsSync(path) && lstatSync(path).isFile() && sha256(path) === pinned.sha256 && lstatSync(path).size === pinned.bytes) {
    return readFileSync(path)
  }
  const partial = `${path}.partial`
  rmSync(partial, { force: true })
  console.log(`downloading ${pinned.url}`)
  run("curl", ["--fail", "--location", "--silent", "--show-error", "--proto", "=https", "--proto-redir", "=https", "--retry", "2", "--output", partial, pinned.url])
  const bytes = lstatSync(partial).size
  const digest = sha256(partial)
  if (bytes !== pinned.bytes || digest !== pinned.sha256) {
    rmSync(partial)
    throw new Error(`${target}: download size/sha256 (${bytes}, ${digest}) does not match native/provenance.json (${pinned.bytes}, ${pinned.sha256})`)
  }
  renameSync(partial, path)
  return readFileSync(path)
}

function fetchDevelopment(targets, provenance) {
  for (const target of targets) {
    const folder = join(ROOT, ".cache", MODULE, target)
    const path = join(folder, MODULE)
    const binary = verifiedBinary(target, provenance)
    mkdirSync(folder, { recursive: true })
    writeFileSync(path, binary)
    chmodSync(path, 0o755)
    console.log(`fetch:gwscli: ${path} (${sha256(path).slice(0, 12)})`)
  }
}

function buildRelease(dir, { tag, repository, commit, run: runId }, provenance, pkgName, pkgVersion) {
  assertBetaReleaseDisabled(tag, pkgVersion)
  mkdirSync(dir, { recursive: true })
  const modules = {}
  for (const target of Object.keys(provenance.targets)) {
    const binary = verifiedBinary(target, provenance)
    const digest = createHash("sha256").update(binary).digest("hex")
    const gz = gzipSync(binary, { level: 9 })
    const name = `${MODULE}-${target}.gz`
    writeFileSync(join(dir, name), gz)
    modules[target] = {
      name,
      url: `https://github.com/${repository}/releases/download/${tag}/${name}`,
      bytes: gz.length,
      sha256: createHash("sha256").update(gz).digest("hex"),
      executable: { name: MODULE, bytes: binary.length, sha256: digest },
    }
    console.log(`release: ${name} ${gz.length} bytes (executable ${binary.length})`)
  }
  const manifest = { schema: 1, plugin: pkgName, repository, tag, built: { commit, run: Number(runId), workflow: "native" }, modules: { [MODULE]: modules } }
  writeFileSync(join(dir, "native-manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`)
  console.log(`release: ${join(dir, "native-manifest.json")}`)
}

function hostTarget(provenance, platform = process.platform, arch = process.arch) {
  const glibc = platform === "linux" ? Boolean(process.report?.getReport()?.header?.glibcVersionRuntime) : false
  return Object.keys(provenance.targets).find((target) => {
    const entry = provenance.targets[target]
    return entry.os === platform && entry.cpu === arch && (entry.libc === undefined || (entry.libc === "glibc" && glibc))
  })
}

function main(argv) {
  const provenance = readProvenance()
  verifyProvenanceData(provenance)
  verifyPinsData(readPins())
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"))
  const flags = { all: false, target: undefined, release: undefined, tag: undefined, repository: undefined, commit: undefined, run: undefined }
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]
    if (arg === "--all") flags.all = true
    else if (arg === "--target") flags.target = argv[++index]
    else if (arg === "--release") flags.release = argv[++index]
    else if (arg === "--tag") flags.tag = argv[++index]
    else if (arg === "--repository") flags.repository = argv[++index]
    else if (arg === "--commit") flags.commit = argv[++index]
    else if (arg === "--run") flags.run = argv[++index]
    else throw new Error(`unknown argument ${arg}`)
  }
  if (flags.release !== undefined) {
    if (!flags.tag || !flags.repository || !HEX40.test(flags.commit ?? "") || !/^\d+$/.test(flags.run ?? "")) {
      throw new Error("--release needs --tag, --repository, --commit (the 40-hex commit built) and --run (the workflow run id)")
    }
    buildRelease(resolve(flags.release), flags, provenance, pkg.name.replace(/^@[^/]+\//, ""), pkg.version)
    return
  }
  const all = Object.keys(provenance.targets)
  const targets = flags.all ? all : [flags.target ?? hostTarget(provenance)]
  if (targets.some((target) => target === undefined)) throw new Error(`no gwscli binary for ${process.platform}-${process.arch}; pass --target or --all`)
  fetchDevelopment(targets, provenance)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2))
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
