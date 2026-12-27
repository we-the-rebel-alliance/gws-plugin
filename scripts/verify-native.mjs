#!/usr/bin/env node
/**
 * Offline static verification of the checked-in native metadata.
 *
 * The original executable and gzip pins, sizes and URLs are fixed here independently of the files under test. This
 * script reads JSON and hashes nothing from the network; it never downloads, executes or writes anything.
 *
 * Usage:
 *   node scripts/verify-native.mjs [--manifest <path>] [--provenance <path>] [--pins <path>]
 *
 * With no --manifest, the checked-in manifest must be the engineering-only pin manifest. With --manifest, a stable
 * release manifest is checked for the four original executable and gzip pins, sizes and tag-bound URLs. A beta
 * manifest is only a non-authoritative engineering preparation check: it requires a complete independent protected
 * verifier attestation binding source, archive, revision, run/attempt, tag and pre-tag phase/timing facts, and the
 * beta release stays disabled without a central protected authority.
 */
import { readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..")
const PINS = join(ROOT, "native", "pins.json")
const PROVENANCE = join(ROOT, "native", "provenance.json")
const MANIFEST = join(ROOT, "manifest", "native.json")

export const ORIGINAL = {
  schema: 1,
  module: "gwscli",
  version: "1.0.24.1047115588",
  repository: "we-the-rebel-alliance/gws-plugin",
  originalReleaseTag: "v0.1.1",
  source: {
    publisher: "Google",
    download: "https://dl.google.com/workspace-cli/",
    documentation: "https://developers.google.com/workspace/guides/workspace-cli",
  },
  targets: {
    "darwin-arm64": {
      os: "darwin",
      cpu: "arm64",
      upstream: {
        url: "https://dl.google.com/workspace-cli/macos_silicon/gwscli",
        bytes: 11622048,
        sha256: "a293341ce2a6e4bde7dde03ab9f7f94e4a1981b7578e90123864ea9e22ce7117",
      },
      asset: {
        name: "gwscli-darwin-arm64.gz",
        url: "https://github.com/we-the-rebel-alliance/gws-plugin/releases/download/v0.1.1/gwscli-darwin-arm64.gz",
        bytes: 4570258,
        sha256: "0b574023e423bec92a90bfa335babba1b5b400d96445c68795030d255c6e99c1",
        executable: {
          name: "gwscli",
          bytes: 11622048,
          sha256: "a293341ce2a6e4bde7dde03ab9f7f94e4a1981b7578e90123864ea9e22ce7117",
        },
      },
    },
    "darwin-x64": {
      os: "darwin",
      cpu: "x64",
      upstream: {
        url: "https://dl.google.com/workspace-cli/macos_intel/gwscli",
        bytes: 12431232,
        sha256: "9f36df74199ab0399d4753e036bc31afbc704fe2339b16729df430ad7d3ea0f8",
      },
      asset: {
        name: "gwscli-darwin-x64.gz",
        url: "https://github.com/we-the-rebel-alliance/gws-plugin/releases/download/v0.1.1/gwscli-darwin-x64.gz",
        bytes: 5014248,
        sha256: "0488b6f362d56d2af3ce02dc0c47a81f891ff62c7b6af0394570771b7ec10c8a",
        executable: {
          name: "gwscli",
          bytes: 12431232,
          sha256: "9f36df74199ab0399d4753e036bc31afbc704fe2339b16729df430ad7d3ea0f8",
        },
      },
    },
    "linux-arm64-gnu": {
      os: "linux",
      cpu: "arm64",
      libc: "glibc",
      upstream: {
        url: "https://dl.google.com/workspace-cli/linux_arm64/gwscli",
        bytes: 11337879,
        sha256: "ef4d2565c8be64e18ac7d05601d96ace12075df281acf6a55e55b48e5489fbce",
      },
      asset: {
        name: "gwscli-linux-arm64-gnu.gz",
        url: "https://github.com/we-the-rebel-alliance/gws-plugin/releases/download/v0.1.1/gwscli-linux-arm64-gnu.gz",
        bytes: 4394437,
        sha256: "631cb0aaefdf64bee32eb61c73c9fbb3d3d5f701e5958cb2823bdeaa99d360aa",
        executable: {
          name: "gwscli",
          bytes: 11337879,
          sha256: "ef4d2565c8be64e18ac7d05601d96ace12075df281acf6a55e55b48e5489fbce",
        },
      },
    },
    "linux-x64-gnu": {
      os: "linux",
      cpu: "x64",
      libc: "glibc",
      upstream: {
        url: "https://dl.google.com/workspace-cli/linux/gwscli",
        bytes: 12050583,
        sha256: "0df5230489498a73983fde3f1671068e801bee21ef93fc64dc6e186c902f0150",
      },
      asset: {
        name: "gwscli-linux-x64-gnu.gz",
        url: "https://github.com/we-the-rebel-alliance/gws-plugin/releases/download/v0.1.1/gwscli-linux-x64-gnu.gz",
        bytes: 4829946,
        sha256: "2b58b5e00c69844ffbdf63680ec8e2cc3fe2af091eadfb6f4d9a26a61d386c7c",
        executable: {
          name: "gwscli",
          bytes: 12050583,
          sha256: "0df5230489498a73983fde3f1671068e801bee21ef93fc64dc6e186c902f0150",
        },
      },
    },
  },
}

const TARGETS = ["darwin-arm64", "darwin-x64", "linux-arm64-gnu", "linux-x64-gnu"]
const HEX40 = /^[0-9a-f]{40}$/
const HEX64 = /^[0-9a-f]{64}$/
const STABLE_TAG = /^v(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$/
const BETA_TAG = /^beta-v0\.0\.(?:0|[1-9][0-9]*)(?:\.[1-9][0-9]*)?$/
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/
const REPOSITORY = /^[\w.-]+\/[\w.-]+$/

export const fail = (message) => {
  throw new Error(`verify-native: ${message}`)
}

export const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value)

function expectKeys(value, keys, label) {
  if (!isRecord(value)) fail(`${label} is not an object`)
  const actual = Object.keys(value).sort()
  const expected = [...keys].sort()
  if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
    fail(`${label} has keys ${actual.join(", ")}, not ${expected.join(", ")}`)
  }
}

function expectEqual(actual, expected, label) {
  if (actual !== expected) fail(`${label} is ${JSON.stringify(actual)}, not ${JSON.stringify(expected)}`)
}

function expectHex(value, pattern, label) {
  if (typeof value !== "string" || !pattern.test(value)) fail(`${label} is not a canonical digest`)
  return value
}

function expectString(value, label) {
  if (typeof value !== "string" || value === "") fail(`${label} is empty or not a string`)
}

function expectSize(value, expected, label) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) fail(`${label} is not a positive size`)
  expectEqual(value, expected, label)
}

function expectPositiveInteger(value, label) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) fail(`${label} is not a positive integer`)
  return value
}

function expectTargets(value, label) {
  expectKeys(value, TARGETS, label)
}

function expectAsset(value, expected, label) {
  expectKeys(value, ["name", "bytes", "sha256", "executable"], label)
  expectEqual(value.name, expected.name, `${label} name`)
  expectEqual(value.bytes, expected.bytes, `${label} bytes`)
  expectEqual(value.sha256, expected.sha256, `${label} sha256`)
  expectKeys(value.executable, ["name", "bytes", "sha256"], `${label} executable`)
  expectEqual(value.executable.name, expected.executable.name, `${label} executable name`)
  expectEqual(value.executable.bytes, expected.executable.bytes, `${label} executable bytes`)
  expectEqual(value.executable.sha256, expected.executable.sha256, `${label} executable sha256`)
}

export function verifyPinsData(pins) {
  expectKeys(pins, ["schema", "module", "version", "repository", "originalReleaseTag", "targets"], "native/pins.json")
  expectEqual(pins.schema, ORIGINAL.schema, "native/pins.json schema")
  expectEqual(pins.module, ORIGINAL.module, "native/pins.json module")
  expectEqual(pins.version, ORIGINAL.version, "native/pins.json version")
  expectEqual(pins.repository, ORIGINAL.repository, "native/pins.json repository")
  expectEqual(pins.originalReleaseTag, ORIGINAL.originalReleaseTag, "native/pins.json originalReleaseTag")
  expectTargets(pins.targets, "native/pins.json targets")
  for (const target of TARGETS) {
    const expected = ORIGINAL.targets[target]
    const actual = pins.targets[target]
    expectKeys(actual, expected.libc === undefined ? ["os", "cpu", "upstream", "asset"] : ["os", "cpu", "libc", "upstream", "asset"], `native/pins.json ${target}`)
    expectEqual(actual.os, expected.os, `native/pins.json ${target} os`)
    expectEqual(actual.cpu, expected.cpu, `native/pins.json ${target} cpu`)
    if (expected.libc !== undefined) expectEqual(actual.libc, expected.libc, `native/pins.json ${target} libc`)
    expectKeys(actual.upstream, ["url", "bytes", "sha256"], `native/pins.json ${target} upstream`)
    expectEqual(actual.upstream.url, expected.upstream.url, `native/pins.json ${target} upstream url`)
    expectSize(actual.upstream.bytes, expected.upstream.bytes, `native/pins.json ${target} upstream bytes`)
    expectHex(actual.upstream.sha256, HEX64, `native/pins.json ${target} upstream sha256`)
    expectEqual(actual.upstream.sha256, expected.upstream.sha256, `native/pins.json ${target} upstream sha256`)
    expectKeys(actual.asset, ["name", "url", "bytes", "sha256", "executable"], `native/pins.json ${target} asset`)
    expectEqual(actual.asset.name, expected.asset.name, `native/pins.json ${target} asset name`)
    expectEqual(actual.asset.url, expected.asset.url, `native/pins.json ${target} asset url`)
    expectSize(actual.asset.bytes, expected.asset.bytes, `native/pins.json ${target} asset bytes`)
    expectHex(actual.asset.sha256, HEX64, `native/pins.json ${target} asset sha256`)
    expectEqual(actual.asset.sha256, expected.asset.sha256, `native/pins.json ${target} asset sha256`)
    expectKeys(actual.asset.executable, ["name", "bytes", "sha256"], `native/pins.json ${target} executable`)
    expectEqual(actual.asset.executable.name, expected.asset.executable.name, `native/pins.json ${target} executable name`)
    expectSize(actual.asset.executable.bytes, expected.asset.executable.bytes, `native/pins.json ${target} executable bytes`)
    expectHex(actual.asset.executable.sha256, HEX64, `native/pins.json ${target} executable sha256`)
    expectEqual(actual.asset.executable.sha256, expected.asset.executable.sha256, `native/pins.json ${target} executable sha256`)
  }
  return { targets: TARGETS.length }
}

export function verifyProvenanceData(provenance) {
  if (!isRecord(provenance)) fail("native/provenance.json is not an object")
  expectEqual(provenance.name, "Google Workspace CLI (gwscli)", "native/provenance.json name")
  expectEqual(provenance.version, ORIGINAL.version, "native/provenance.json version")
  expectEqual(provenance.license, "Apache-2.0", "native/provenance.json license")
  if (!isRecord(provenance.source)) fail("native/provenance.json source is not an object")
  expectEqual(provenance.source.publisher, ORIGINAL.source.publisher, "native/provenance.json source publisher")
  expectEqual(provenance.source.download, ORIGINAL.source.download, "native/provenance.json source download")
  expectEqual(provenance.source.documentation, ORIGINAL.source.documentation, "native/provenance.json source documentation")
  if (!isRecord(provenance.targets)) fail("native/provenance.json targets is not an object")
  expectTargets(provenance.targets, "native/provenance.json targets")
  for (const target of TARGETS) {
    const expected = ORIGINAL.targets[target]
    const actual = provenance.targets[target]
    if (!isRecord(actual)) fail(`native/provenance.json ${target} is not an object`)
    expectEqual(actual.os, expected.os, `native/provenance.json ${target} os`)
    expectEqual(actual.cpu, expected.cpu, `native/provenance.json ${target} cpu`)
    if (expected.libc !== undefined) expectEqual(actual.libc, expected.libc, `native/provenance.json ${target} libc`)
    expectKeys(actual.download, ["url", "sha256", "bytes"], `native/provenance.json ${target} download`)
    expectEqual(actual.download.url, expected.upstream.url, `native/provenance.json ${target} download url`)
    expectSize(actual.download.bytes, expected.upstream.bytes, `native/provenance.json ${target} download bytes`)
    expectHex(actual.download.sha256, HEX64, `native/provenance.json ${target} download sha256`)
    expectEqual(actual.download.sha256, expected.upstream.sha256, `native/provenance.json ${target} download sha256`)
    expectKeys(actual.binary, ["name", "sha256", "bytes"], `native/provenance.json ${target} binary`)
    expectEqual(actual.binary.name, expected.asset.executable.name, `native/provenance.json ${target} binary name`)
    expectSize(actual.binary.bytes, expected.asset.executable.bytes, `native/provenance.json ${target} binary bytes`)
    expectHex(actual.binary.sha256, HEX64, `native/provenance.json ${target} binary sha256`)
    expectEqual(actual.binary.sha256, expected.asset.executable.sha256, `native/provenance.json ${target} binary sha256`)
  }
  return { targets: TARGETS.length }
}

export function verifyEngineeringManifestData(manifest) {
  expectKeys(manifest, ["schema", "plugin", "repository", "mode", "modules"], "manifest/native.json")
  expectEqual(manifest.schema, ORIGINAL.schema, "manifest/native.json schema")
  expectEqual(manifest.plugin, "gws-plugin", "manifest/native.json plugin")
  expectEqual(manifest.repository, ORIGINAL.repository, "manifest/native.json repository")
  expectEqual(manifest.mode, "engineering-only", "manifest/native.json mode")
  expectKeys(manifest.modules, ["gwscli"], "manifest/native.json modules")
  const module = manifest.modules.gwscli
  expectTargets(module, "manifest/native.json gwscli")
  for (const target of TARGETS) {
    expectAsset(module[target], ORIGINAL.targets[target].asset, `manifest/native.json ${target}`)
  }
  return { targets: TARGETS.length }
}

/**
 * Validate the shape and internal bindings of an independent protected verifier attestation. Static validation is
 * deliberately non-authoritative: without a configured central protected verifier trust anchor it cannot authenticate
 * the verifier identity or attestation evidence, so beta release metadata stays disabled.
 */
export function validateProtectedVerifierAttestation(attestation, expected) {
  if (!isRecord(expected)) fail("the expected attestation facts are missing")
  expectKeys(
    attestation,
    ["schema", "verifier", "evidence", "source", "archive", "revision", "run", "attempt", "tag", "phase", "timing"],
    "protected verifier attestation",
  )
  if (attestation.schema !== "gws-native-protected-attestation/v1") fail("protected verifier attestation schema is not gws-native-protected-attestation/v1")
  const verifier = attestation.verifier
  expectKeys(verifier, ["id", "repository", "workflow", "commit"], "protected verifier identity")
  expectString(verifier.id, "protected verifier identity id")
  expectString(verifier.repository, "protected verifier identity repository")
  if (!REPOSITORY.test(verifier.repository)) fail("protected verifier identity repository is not owner/name")
  if (verifier.repository === expected.repository) fail("the protected verifier identity is not independent of the plugin repository")
  expectString(verifier.workflow, "protected verifier workflow")
  if (verifier.workflow === ".github/workflows/native.yml") fail("the protected verifier workflow is not independent of the native worker")
  expectHex(verifier.commit, HEX40, "protected verifier commit")
  const evidence = attestation.evidence
  expectKeys(evidence, ["id", "sha256"], "protected verifier evidence")
  expectString(evidence.id, "protected verifier evidence id")
  expectHex(evidence.sha256, HEX64, "protected verifier evidence sha256")
  const source = attestation.source
  expectKeys(source, ["repository", "revision"], "protected verifier source")
  expectEqual(source.repository, expected.repository, "protected verifier source repository")
  const revision = expectHex(attestation.revision, HEX40, "protected verifier revision")
  expectHex(source.revision, HEX40, "protected verifier source revision")
  expectEqual(source.revision, revision, "protected verifier source revision")
  if (expected.revision !== undefined) expectEqual(revision, expected.revision, "protected verifier revision")
  const run = expectPositiveInteger(attestation.run, "protected verifier run")
  const attempt = expectPositiveInteger(attestation.attempt, "protected verifier attempt")
  if (expected.run !== undefined) expectEqual(run, expected.run, "protected verifier run")
  if (expected.attempt !== undefined) expectEqual(attempt, expected.attempt, "protected verifier attempt")
  if (!BETA_TAG.test(attestation.tag)) fail("protected verifier tag is not a canonical beta tag")
  if (expected.tag !== undefined) expectEqual(attestation.tag, expected.tag, "protected verifier tag")
  if (attestation.phase !== "pre-tag") fail("protected verifier phase is not pre-tag")
  const timing = attestation.timing
  expectKeys(timing, ["builtAt", "stagedAt", "verifiedAt"], "protected verifier timing")
  for (const field of ["builtAt", "stagedAt", "verifiedAt"]) {
    if (typeof timing[field] !== "string" || !ISO_TIME.test(timing[field]) || !Number.isFinite(Date.parse(timing[field]))) {
      fail(`protected verifier timing ${field} is not a UTC ISO time`)
    }
  }
  const builtAt = Date.parse(timing.builtAt)
  const stagedAt = Date.parse(timing.stagedAt)
  const verifiedAt = Date.parse(timing.verifiedAt)
  if (!(builtAt <= stagedAt && stagedAt <= verifiedAt)) fail("protected verifier timing order is invalid")
  const archive = attestation.archive
  expectKeys(archive, ["gwscli"], "protected verifier archive")
  expectKeys(archive.gwscli, TARGETS, "protected verifier archive gwscli")
  if (!isRecord(expected.modules)) fail("the expected attestation archive is missing")
  for (const target of TARGETS) {
    expectAsset(archive.gwscli[target], expected.modules[target], `protected verifier archive ${target}`)
  }
  return {
    verifier: { id: verifier.id, repository: verifier.repository, workflow: verifier.workflow, commit: verifier.commit },
    evidence: { id: evidence.id, sha256: evidence.sha256 },
    revision,
    run,
    attempt,
    tag: attestation.tag,
    phase: attestation.phase,
    timing: { builtAt: timing.builtAt, stagedAt: timing.stagedAt, verifiedAt: timing.verifiedAt },
  }
}

export function expectedModulesFromPins(pins) {
  if (!isRecord(pins) || !isRecord(pins.targets)) fail("native pins targets are missing")
  expectKeys(pins.targets, TARGETS, "native pins targets")
  const modules = {}
  for (const target of TARGETS) {
    const asset = pins.targets[target]?.asset
    if (!isRecord(asset) || !isRecord(asset.executable)) fail(`native pins ${target} asset is incomplete`)
    modules[target] = {
      name: asset.name,
      bytes: asset.bytes,
      sha256: asset.sha256,
      executable: { name: asset.executable.name, bytes: asset.executable.bytes, sha256: asset.executable.sha256 },
    }
  }
  return modules
}

export function verifyReleaseManifestData(manifest, { tag, repository } = {}) {
  if (!isRecord(manifest)) fail("release manifest is not an object")
  expectEqual(manifest.schema, ORIGINAL.schema, "release manifest schema")
  expectEqual(manifest.plugin, "gws-plugin", "release manifest plugin")
  expectEqual(manifest.repository, ORIGINAL.repository, "release manifest repository")
  if (repository !== undefined) expectEqual(manifest.repository, repository, "release manifest repository")
  if (typeof manifest.tag !== "string" || !(STABLE_TAG.test(manifest.tag) || BETA_TAG.test(manifest.tag))) {
    fail("release manifest tag is not a canonical stable or beta tag")
  }
  if (tag !== undefined) expectEqual(manifest.tag, tag, "release manifest tag")
  const beta = BETA_TAG.test(manifest.tag)
  if (!isRecord(manifest.built)) fail("release manifest built is not an object")
  const builtKeys = Object.keys(manifest.built).sort()
  if (beta) {
    const expectedBuilt = ["attempt", "commit", "provenance", "run", "workflow"]
    if (builtKeys.length !== expectedBuilt.length || builtKeys.some((key, index) => key !== expectedBuilt[index])) {
      fail("beta release manifest built needs commit, run, attempt, workflow and protected verifier provenance")
    }
  } else {
    const expectedBuilt = ["commit", "run", "workflow"]
    if (builtKeys.length !== expectedBuilt.length || builtKeys.some((key, index) => key !== expectedBuilt[index])) {
      fail("release manifest built has unknown or missing fields")
    }
  }
  expectHex(manifest.built.commit, HEX40, "release manifest built commit")
  expectPositiveInteger(manifest.built.run, "release manifest built run")
  if (typeof manifest.built.workflow !== "string" || manifest.built.workflow === "") {
    fail("release manifest built workflow is empty")
  }
  expectKeys(manifest.modules, ["gwscli"], "release manifest modules")
  const module = manifest.modules.gwscli
  expectTargets(module, "release manifest gwscli")
  for (const target of TARGETS) {
    const expected = ORIGINAL.targets[target].asset
    const actual = module[target]
    expectKeys(actual, ["name", "url", "bytes", "sha256", "executable"], `release manifest ${target}`)
    expectEqual(actual.name, expected.name, `release manifest ${target} name`)
    const expectedUrl = `https://github.com/${ORIGINAL.repository}/releases/download/${manifest.tag}/${expected.name}`
    expectEqual(actual.url, expectedUrl, `release manifest ${target} url`)
    if (manifest.tag === ORIGINAL.originalReleaseTag) expectEqual(actual.url, expected.url, `release manifest ${target} original url`)
    expectAsset(
      { name: actual.name, bytes: actual.bytes, sha256: actual.sha256, executable: actual.executable },
      expected,
      `release manifest ${target}`,
    )
  }
  if (beta) {
    const attempt = expectPositiveInteger(manifest.built.attempt, "beta release manifest built attempt")
    const attestation = validateProtectedVerifierAttestation(manifest.built.provenance, {
      repository: manifest.repository,
      tag: manifest.tag,
      revision: manifest.built.commit,
      run: manifest.built.run,
      attempt,
      modules: Object.fromEntries(TARGETS.map((target) => [target, ORIGINAL.targets[target].asset])),
    })
    return { targets: TARGETS.length, tag: manifest.tag, authoritative: false, attestation }
  }
  return { targets: TARGETS.length, tag: manifest.tag }
}

function readJson(path, label) {
  try {
    return JSON.parse(readFileSync(path, "utf8"))
  } catch (error) {
    fail(`${label} cannot be read as JSON (${error instanceof Error ? error.message : String(error)})`)
  }
}

export function verifyCheckedIn({ root = ROOT, manifestPath = join(root, "manifest", "native.json"), provenancePath = join(root, "native", "provenance.json"), pinsPath = join(root, "native", "pins.json"), releaseManifest = false } = {}) {
  const result = {}
  result.pins = verifyPinsData(readJson(pinsPath, pinsPath))
  result.provenance = verifyProvenanceData(readJson(provenancePath, provenancePath))
  const manifest = readJson(manifestPath, manifestPath)
  const useRelease = releaseManifest || manifest?.mode !== "engineering-only"
  result.manifest = useRelease ? verifyReleaseManifestData(manifest) : verifyEngineeringManifestData(manifest)
  return result
}

function main(argv) {
  const flags = { manifest: undefined, provenance: undefined, pins: undefined }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === "--manifest" || arg === "--provenance" || arg === "--pins") {
      const value = argv[++index]
      if (value === undefined || value === "") fail(`${arg} needs a path`)
      flags[arg.slice(2)] = value
    } else if (arg === "--help" || arg === "-h") {
      process.stdout.write("Usage: node scripts/verify-native.mjs [--manifest <path>] [--provenance <path>] [--pins <path>]\n")
      return
    } else fail(`unknown argument ${arg}`)
  }
  const result = verifyCheckedIn({
    manifestPath: flags.manifest ?? MANIFEST,
    provenancePath: flags.provenance ?? PROVENANCE,
    pinsPath: flags.pins ?? PINS,
    releaseManifest: flags.manifest !== undefined,
  })
  if (result.manifest.authoritative === false) {
    console.log(`verify-native: ${result.manifest.targets} original target pins consistent (${result.manifest.tag}; non-authoritative beta engineering preparation, beta release disabled)`)
    return
  }
  console.log(`verify-native: ${result.manifest.targets} original targets verified (${result.manifest.tag ?? "engineering-only"})`)
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2))
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
