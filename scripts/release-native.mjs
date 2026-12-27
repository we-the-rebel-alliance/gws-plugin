#!/usr/bin/env node
/**
 * Native release metadata materialisation is disabled for beta in an engineering checkout.
 *
 * The committed manifest/native.json is engineering-only pin metadata: it carries no tag, URLs or build claim.
 * A beta release manifest may only be materialised after an independent protected verifier authority integrates a
 * real attestation binding the verifier identity and the source, archive, final revision, run/attempt, tag and pre-tag
 * phase/timing facts. That authority is not configured here and worker-supplied keys are not trusted. The exported
 * prepareBetaEngineering function validates a complete staging record and staged files for non-authoritative
 * engineering preparation only; it returns no release manifest and never enables a beta release.
 *
 * The legacy stable path keeps its previous form for a caller that supplies an old v<version> release manifest. The
 * default engineering manifest fails closed on that path and on every beta request.
 *
 * Usage:
 *   node scripts/release-native.mjs [--manifest <path>] [--tag <tag>] [--out <path>] [--dry-run]
 */
import { createHash } from "node:crypto"
import { lstatSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { gunzipSync } from "node:zlib"
import { expectedModulesFromPins, isRecord, validateProtectedVerifierAttestation, verifyPinsData } from "./verify-native.mjs"

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..")
const MANIFEST = join(ROOT, "manifest", "native.json")
const HEX40 = /^[0-9a-f]{40}$/
const HEX64 = /^[0-9a-f]{64}$/
const PLAIN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const REPOSITORY = /^[\w.-]+\/[\w.-]+$/
const STABLE_VERSION = /^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$/
const BETA_VERSION = /^(0\.0\.(?:0|[1-9][0-9]*))-beta(\.[1-9][0-9]*)?$/
const BETA_TAG = /^beta-v0\.0\.(?:0|[1-9][0-9]*)(?:\.[1-9][0-9]*)?$/
const TARGETS = ["darwin-arm64", "darwin-x64", "linux-arm64-gnu", "linux-x64-gnu"]
const NATIVE_WORKFLOW = ".github/workflows/native.yml"
const NATIVE_REF = "refs/heads/master"
const STAGING_SCHEMA = "gws-native-staging/v1"

const fail = (message) => {
  throw new Error(`release-native: ${message}`)
}

const sha256Bytes = (bytes) => createHash("sha256").update(bytes).digest("hex")

function expectKeys(value, keys, label) {
  if (!isRecord(value)) fail(`${label} is not an object`)
  const actual = Object.keys(value).sort()
  const expected = [...keys].sort()
  if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
    fail(`${label} has keys ${actual.join(", ")}, not ${expected.join(", ")}`)
  }
}

function expectString(value, label) {
  if (typeof value !== "string" || value === "") fail(`${label} is empty or not a string`)
  return value
}

function expectHex(value, pattern, label) {
  if (typeof value !== "string" || !pattern.test(value)) fail(`${label} is not a canonical digest`)
  return value
}

function expectSize(value, label) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) fail(`${label} is not a positive size`)
  return value
}

function expectPositiveInteger(value, label) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) fail(`${label} is not a positive integer`)
  return value
}

/** The release tag for a package version: beta-v0.0.N for 0.0.N-beta, beta-v0.0.N.M for 0.0.N-beta.M, v<version> for canonical X.Y.Z. */
export function releaseTag(version) {
  if (typeof version !== "string" || version === "") fail("package version is empty")
  const beta = BETA_VERSION.exec(version)
  if (beta !== null) return `beta-v${beta[1]}${beta[2] ?? ""}`
  if (!STABLE_VERSION.test(version)) fail(`version ${JSON.stringify(version)} is not canonical X.Y.Z, 0.0.N-beta or 0.0.N-beta.M`)
  return `v${version}`
}

/**
 * The legacy stable release form of a parsed manifest: the tag and every asset URL name the tag, and `built` keeps
 * the commit, run and workflow that produced the gzips. Beta releases are never retagged through this path.
 */
export function releaseManifest(manifest, { tag, version }) {
  const expected = releaseTag(version)
  if (expected.startsWith("beta-v") || String(tag).startsWith("beta-")) {
    fail("beta release metadata is disabled; a worker cannot retag or materialise it")
  }
  if (tag !== expected) fail(`tag ${JSON.stringify(tag)} is not ${expected} from package.json`)
  if (!isRecord(manifest)) fail("the manifest is not an object")
  if (manifest.mode === "engineering-only") fail("the engineering-only manifest carries no release metadata")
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

function validatePinsForManifest(pins, manifest) {
  verifyPinsData(pins)
  if (!isRecord(pins)) fail("native pins are not an object")
  if (pins.schema !== 1) fail("native pins schema is not 1")
  expectString(pins.module, "native pins module")
  if (pins.module !== "gwscli") fail("native pins module is not gwscli")
  expectString(pins.version, "native pins version")
  if (typeof pins.repository !== "string" || !REPOSITORY.test(pins.repository)) fail("native pins repository is not owner/name")
  if (pins.repository !== manifest.repository) fail("native pins repository does not match the manifest")
  const expected = expectedModulesFromPins(pins)
  const actual = manifest.modules.gwscli
  for (const target of TARGETS) {
    const asset = pins.targets[target].asset
    expectString(asset.name, `native pins ${target} asset name`)
    expectSize(asset.bytes, `native pins ${target} asset bytes`)
    expectHex(asset.sha256, HEX64, `native pins ${target} asset sha256`)
    expectString(asset.executable.name, `native pins ${target} executable name`)
    expectSize(asset.executable.bytes, `native pins ${target} executable bytes`)
    expectHex(asset.executable.sha256, HEX64, `native pins ${target} executable sha256`)
    if (
      actual[target].name !== expected[target].name ||
      actual[target].bytes !== expected[target].bytes ||
      actual[target].sha256 !== expected[target].sha256 ||
      actual[target].executable.name !== expected[target].executable.name ||
      actual[target].executable.bytes !== expected[target].executable.bytes ||
      actual[target].executable.sha256 !== expected[target].executable.sha256
    ) {
      fail(`native pins ${target} does not match the engineering manifest`)
    }
  }
}

function validateEngineeringManifest(manifest, pins) {
  expectKeys(manifest, ["schema", "plugin", "repository", "mode", "modules"], "engineering manifest")
  if (manifest.schema !== 1) fail("the engineering manifest schema is not 1")
  if (manifest.plugin !== "gws-plugin") fail("the engineering manifest plugin is not gws-plugin")
  if (manifest.repository !== pins.repository) fail("the engineering manifest repository does not match native pins")
  if (manifest.mode !== "engineering-only") fail("the manifest is not engineering-only; release metadata must not be committed")
  expectKeys(manifest.modules, ["gwscli"], "engineering manifest modules")
  expectKeys(manifest.modules.gwscli, TARGETS, "engineering manifest targets")
  for (const target of TARGETS) {
    const entry = manifest.modules.gwscli[target]
    expectKeys(entry, ["name", "bytes", "sha256", "executable"], `engineering manifest ${target}`)
    expectString(entry.name, `engineering manifest ${target} name`)
    expectSize(entry.bytes, `engineering manifest ${target} bytes`)
    expectHex(entry.sha256, HEX64, `engineering manifest ${target} sha256`)
    expectKeys(entry.executable, ["name", "bytes", "sha256"], `engineering manifest ${target} executable`)
    expectString(entry.executable.name, `engineering manifest ${target} executable name`)
    expectSize(entry.executable.bytes, `engineering manifest ${target} executable bytes`)
    expectHex(entry.executable.sha256, HEX64, `engineering manifest ${target} executable sha256`)
  }
  validatePinsForManifest(pins, manifest)
}

function validateStagingPayload(staging, { repository, version, tag, pins }) {
  expectKeys(staging, ["schema", "repository", "version", "tag", "finalRevision", "build", "attestation"], "staging record")
  if (staging.schema !== STAGING_SCHEMA) fail(`staging schema is not ${STAGING_SCHEMA}`)
  if (staging.repository !== repository) fail("the staging repository does not match the manifest")
  if (staging.version !== version) fail("the staging version does not match package.json")
  if (staging.tag !== tag) fail("the staging tag is not bound to the release tag")
  const commit = expectHex(staging.finalRevision, HEX40, "staging final revision")
  const build = staging.build
  expectKeys(build, ["workflow", "ref", "commit", "run", "attempt"], "staging build")
  if (build.workflow !== NATIVE_WORKFLOW) fail(`the staging build workflow is not ${NATIVE_WORKFLOW}`)
  if (build.ref !== NATIVE_REF) fail(`the staging build ref is not ${NATIVE_REF}`)
  if (build.commit !== commit) fail("the staging build commit is not the final revision")
  const run = expectPositiveInteger(build.run, "staging run")
  const attempt = expectPositiveInteger(build.attempt, "staging attempt")
  const attested = validateProtectedVerifierAttestation(staging.attestation, {
    repository,
    tag,
    revision: commit,
    run,
    attempt,
    modules: expectedModulesFromPins(pins),
  })
  return { commit, run, attempt, attested }
}

function verifyStagedAssets(stagedAssetsDir, pins, manifest, staging) {
  if (typeof stagedAssetsDir !== "string" || stagedAssetsDir === "") fail("a staged asset directory is required for engineering preparation")
  let directory
  try {
    directory = lstatSync(stagedAssetsDir)
  } catch {
    fail("the staged asset directory cannot be read")
  }
  if (!directory.isDirectory() || directory.isSymbolicLink()) fail("the staged asset path is not a real directory")
  const modules = {}
  for (const target of TARGETS) {
    const asset = pins.targets[target].asset
    const expected = manifest.modules.gwscli[target]
    const attested = staging.attestation.archive.gwscli[target]
    if (
      attested.name !== asset.name ||
      attested.bytes !== asset.bytes ||
      attested.sha256 !== asset.sha256 ||
      attested.executable.name !== asset.executable.name ||
      attested.executable.bytes !== asset.executable.bytes ||
      attested.executable.sha256 !== asset.executable.sha256
    ) {
      fail(`the attested archive ${asset.name} changed`)
    }
    const path = join(stagedAssetsDir, asset.name)
    let info
    try {
      info = lstatSync(path)
    } catch {
      fail(`the staged asset ${asset.name} is missing`)
    }
    if (!info.isFile() || info.isSymbolicLink()) fail(`the staged asset ${asset.name} is not a regular file`)
    const gz = readFileSync(path)
    const gzipBytes = gz.byteLength
    const gzipSha256 = sha256Bytes(gz)
    if (gzipBytes !== asset.bytes || gzipSha256 !== asset.sha256) fail(`the staged asset ${asset.name} does not match its pinned gzip size and sha256`)
    if (gzipBytes !== expected.bytes || gzipSha256 !== expected.sha256) fail(`the staged asset ${asset.name} does not match the engineering manifest`)
    let executable
    try {
      executable = gunzipSync(gz)
    } catch {
      fail(`the staged asset ${asset.name} does not decompress`)
    }
    const executableBytes = executable.byteLength
    const executableSha256 = sha256Bytes(executable)
    if (executableBytes !== asset.executable.bytes || executableSha256 !== asset.executable.sha256) {
      fail(`the staged asset ${asset.name} does not decompress to the pinned executable`)
    }
    if (executableBytes !== expected.executable.bytes || executableSha256 !== expected.executable.sha256) {
      fail(`the staged asset ${asset.name} executable does not match the engineering manifest`)
    }
    modules[target] = {
      name: asset.name,
      bytes: gzipBytes,
      sha256: gzipSha256,
      executable: { name: asset.executable.name, bytes: executableBytes, sha256: executableSha256 },
    }
  }
  return modules
}

/**
 * Validate a complete staging record and the staged files for non-authoritative engineering preparation only. The
 * result is explicitly not an authoritative release manifest and enables no beta release.
 */
export function prepareBetaEngineering({ manifest, pins, version, tag, repository, staging, stagedAssetsDir }) {
  verifyPinsData(pins)
  if (!isRecord(manifest)) fail("the engineering manifest is not an object")
  if (!isRecord(pins)) fail("native pins are not an object")
  if (!isRecord(staging)) fail("the staging record is not an object")
  const expected = releaseTag(version)
  if (!BETA_VERSION.test(version) || !expected.startsWith("beta-v")) fail("beta engineering preparation needs a canonical 0.0.N-beta or 0.0.N-beta.M version")
  if (typeof tag !== "string" || !BETA_TAG.test(tag) || tag !== expected) fail(`beta engineering preparation tag must be ${expected}`)
  if (repository !== undefined && repository !== manifest.repository) fail("the release repository does not match the manifest")
  if (pins.repository !== manifest.repository) fail("native pins repository does not match the manifest")
  validateEngineeringManifest(manifest, pins)
  const facts = validateStagingPayload(staging, { repository: manifest.repository, version, tag, pins })
  const modules = verifyStagedAssets(stagedAssetsDir, pins, manifest, staging)
  return {
    authoritative: false,
    mode: "engineering-preparation",
    releaseMetadataMaterialised: false,
    repository: manifest.repository,
    version,
    tag,
    revision: facts.commit,
    run: facts.run,
    attempt: facts.attempt,
    verifier: facts.attested.verifier,
    evidence: facts.attested.evidence,
    timing: facts.attested.timing,
    modules: { gwscli: modules },
    blockers: ["independent protected verifier authority is not configured; beta release metadata is disabled"],
  }
}

/** Authoritative beta materialisation is disabled until a central protected verifier authority is integrated. */
export function materializeBetaManifest() {
  fail("beta native release metadata is disabled: no independent protected verifier identity or actual attestation authority is configured in this checkout")
}

function main(argv) {
  const flags = { manifest: MANIFEST, out: undefined, tag: undefined, dryRun: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === "--manifest") flags.manifest = argv[++index]
    else if (arg === "--out") flags.out = argv[++index]
    else if (arg === "--tag") flags.tag = argv[++index]
    else if (arg === "--dry-run") flags.dryRun = true
    else fail(`unknown argument ${arg}`)
  }
  const { version } = readJson(join(ROOT, "package.json"), "package.json")
  const expected = releaseTag(version)
  const tag = flags.tag ?? expected
  if (expected.startsWith("beta-v") || String(tag).startsWith("beta-")) {
    materializeBetaManifest()
  }
  const manifest = readJson(flags.manifest, flags.manifest)
  if (isRecord(manifest) && manifest.mode === "engineering-only") {
    fail("the engineering-only manifest carries no release metadata; beta release metadata is disabled and a legacy stable release needs an old release manifest")
  }
  const released = releaseManifest(manifest, { tag, version })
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
