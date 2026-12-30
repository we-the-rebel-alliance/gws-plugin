import { createHash } from "node:crypto"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { gzipSync } from "node:zlib"
import { afterAll, describe, expect, it } from "vitest"
import { assertBetaReleaseDisabled } from "../../scripts/build-native.mjs"
import { materializeBetaManifest, prepareBetaEngineering, releaseManifest, releaseTag } from "../../scripts/release-native.mjs"
import { ORIGINAL, validateProtectedVerifierAttestation, verifyCheckedIn, verifyPinsData, verifyProvenanceData, verifyReleaseManifestData } from "../../scripts/verify-native.mjs"
import { GWS_TARGETS, GWS_VERSION } from "../../src/provider/domain/backend.js"
import { resolveBinary, resolvePackagedBinary } from "../../src/provider/process/binary.js"
import { installNative, parseNativeManifest, releaseTagForVersion } from "../../src/provider/process/install.js"

const ROOT = new URL("../..", import.meta.url).pathname
const TARGETS = ["darwin-arm64", "darwin-x64", "linux-arm64-gnu", "linux-x64-gnu"]
const scratch = mkdtempSync(join(tmpdir(), "gws-native-"))
const originalPins = JSON.parse(readFileSync(join(ROOT, "native", "pins.json"), "utf8"))
const originalManifest = JSON.parse(readFileSync(join(ROOT, "manifest", "native.json"), "utf8"))
const engineeringManifest = {
  schema: 1,
  plugin: "gws-plugin",
  repository: ORIGINAL.repository,
  mode: "engineering-only",
  modules: {
    gwscli: Object.fromEntries(
      TARGETS.map((target) => {
        const asset = originalPins.targets[target].asset
        return [target, { name: asset.name, bytes: asset.bytes, sha256: asset.sha256, executable: { ...asset.executable } }]
      }),
    ),
  },
}
const hash = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex")
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true })
})

function syntheticMetadata() {
  const targetPins: Record<string, any> = {}
  const manifest = {
    schema: 1,
    plugin: "gws-plugin",
    repository: ORIGINAL.repository,
    mode: "engineering-only",
    modules: { gwscli: {} as Record<string, any> },
  }
  const files: Record<string, Buffer> = {}
  const archive: Record<string, any> = {}
  for (const target of TARGETS) {
    const binary = Buffer.from(`synthetic gwscli for ${target}\n`)
    const gz = gzipSync(binary, { level: 9 })
    const name = `gwscli-${target}.gz`
    files[name] = gz
    const executable = { name: "gwscli", bytes: binary.length, sha256: hash(binary) }
    const asset = { name, url: `https://example.invalid/${name}`, bytes: gz.length, sha256: hash(gz), executable }
    const original = ORIGINAL.targets[target as keyof typeof ORIGINAL.targets]
    targetPins[target] = {
      os: original.os,
      cpu: original.cpu,
      ...("libc" in original ? { libc: original.libc } : {}),
      upstream: { url: original.upstream.url, bytes: binary.length, sha256: hash(binary) },
      asset,
    }
    manifest.modules.gwscli[target] = { name, bytes: gz.length, sha256: hash(gz), executable }
    archive[target] = { name, bytes: gz.length, sha256: hash(gz), executable: { ...executable } }
  }
  const pins = {
    schema: 1,
    module: "gwscli",
    version: ORIGINAL.version,
    repository: ORIGINAL.repository,
    originalReleaseTag: ORIGINAL.originalReleaseTag,
    targets: targetPins,
  }
  return { manifest, pins, files, archive }
}

function makeStaging(metadata: ReturnType<typeof syntheticMetadata>) {
  const commit = "a".repeat(40)
  return {
    schema: "gws-native-staging/v1",
    repository: ORIGINAL.repository,
    version: "0.0.0-beta",
    tag: "beta-v0.0.0",
    finalRevision: commit,
    build: { workflow: ".github/workflows/native.yml", ref: "refs/heads/master", commit, run: 12345, attempt: 2 },
    attestation: {
      schema: "gws-native-protected-attestation/v1",
      verifier: {
        id: "central-protected-verifier",
        repository: "we-the-rebel-alliance/.github",
        workflow: ".github/workflows/protected-verifier.yml",
        commit: "c".repeat(40),
      },
      evidence: { id: "attestation-example-1", sha256: "d".repeat(64) },
      source: { repository: ORIGINAL.repository, revision: commit },
      archive: { gwscli: clone(metadata.archive) },
      revision: commit,
      run: 12345,
      attempt: 2,
      tag: "beta-v0.0.0",
      phase: "pre-tag",
      timing: { builtAt: "2026-12-23T00:00:00Z", stagedAt: "2026-12-23T00:01:00Z", verifiedAt: "2026-12-23T00:02:00Z" },
    },
  }
}

function writeStagedAssets(metadata: ReturnType<typeof syntheticMetadata>, name: string) {
  const dir = join(scratch, name)
  mkdirSync(dir, { recursive: true })
  for (const [file, bytes] of Object.entries(metadata.files)) writeFileSync(join(dir, file), bytes)
  return dir
}

function writeTamperedAssets(name: string) {
  const dir = join(scratch, name)
  mkdirSync(dir, { recursive: true })
  for (const target of TARGETS) {
    writeFileSync(join(dir, `gwscli-${target}.gz`), gzipSync(Buffer.from(`tampered ${target}\n`)))
  }
  return dir
}

function originalStaging() {
  const commit = "a".repeat(40)
  return {
    schema: "gws-native-staging/v1",
    repository: ORIGINAL.repository,
    version: "0.0.0-beta",
    tag: "beta-v0.0.0",
    finalRevision: commit,
    build: { workflow: ".github/workflows/native.yml", ref: "refs/heads/master", commit, run: 12345, attempt: 2 },
    attestation: originalAttestation(),
  }
}

describe("native metadata pins", () => {
  it("keeps the checked-in manifest pinned to v0.1.4 and matching the original four pins", () => {
    const manifest = JSON.parse(readFileSync(join(ROOT, "manifest", "native.json"), "utf8"))
    expect(manifest.mode).toBeUndefined()
    expect(manifest.tag).toBe("v0.1.4")
    expect(verifyReleaseManifestData(manifest).targets).toBe(4)
    const result = verifyCheckedIn()
    expect(result.manifest.targets).toBe(4)
    expect((result.manifest as { tag?: string }).tag).toBe("v0.1.4")
    expect(result.provenance.targets).toBe(4)
    expect(result.pins.targets).toBe(4)
  })

  it("matches the independent original pins and runtime upstream pins", () => {
    const pins = JSON.parse(readFileSync(join(ROOT, "native", "pins.json"), "utf8"))
    const provenance = JSON.parse(readFileSync(join(ROOT, "native", "provenance.json"), "utf8"))
    expect(verifyPinsData(pins).targets).toBe(4)
    expect(verifyProvenanceData(provenance).targets).toBe(4)
    expect(GWS_VERSION).toBe("gwscli version 1.0.24.1047115588")
    for (const target of TARGETS) {
      const expected = ORIGINAL.targets[target as keyof typeof ORIGINAL.targets].asset
      expect(GWS_TARGETS[target]?.sha256).toBe(expected.executable.sha256)
      expect(GWS_TARGETS[target]?.bytes).toBe(expected.executable.bytes)
    }
  })

  it("rejects unverified upstream URLs, versions and original release URLs", () => {
    const pins = JSON.parse(readFileSync(join(ROOT, "native", "pins.json"), "utf8"))
    const provenance = JSON.parse(readFileSync(join(ROOT, "native", "provenance.json"), "utf8"))
    expect(() => verifyPinsData({ ...pins, targets: { ...pins.targets, "linux-x64-gnu": { ...pins.targets["linux-x64-gnu"], asset: { ...pins.targets["linux-x64-gnu"].asset, url: "https://example.invalid/gwscli.gz" } } } })).toThrow()
    expect(() => verifyProvenanceData({ ...provenance, version: "1.0.25.0" })).toThrow()
    expect(() => verifyProvenanceData({ ...provenance, targets: { ...provenance.targets, "linux-x64-gnu": { ...provenance.targets["linux-x64-gnu"], download: { ...provenance.targets["linux-x64-gnu"].download, url: "https://example.invalid/gwscli" } } } })).toThrow()
    const release = legacyReleaseManifest()
    expect(verifyReleaseManifestData(release).targets).toBe(4)
    const tampered = clone(release)
    tampered.modules.gwscli["linux-x64-gnu"].url = "https://example.invalid/gwscli-linux-x64-gnu.gz"
    expect(() => verifyReleaseManifestData(tampered)).toThrow()
  })
})

function legacyReleaseManifest() {
  return {
    schema: 1,
    plugin: "gws-plugin",
    repository: ORIGINAL.repository,
    tag: "v0.1.1",
    built: { commit: "b".repeat(40), run: 1, workflow: "native" },
    modules: {
      gwscli: Object.fromEntries(
        TARGETS.map((target) => {
          const asset = ORIGINAL.targets[target as keyof typeof ORIGINAL.targets].asset
          return [target, { ...asset, url: `https://github.com/${ORIGINAL.repository}/releases/download/v0.1.1/${asset.name}` }]
        }),
      ),
    },
  }
}

function originalAttestation() {
  const commit = "a".repeat(40)
  return {
    schema: "gws-native-protected-attestation/v1",
    verifier: {
      id: "central-protected-verifier",
      repository: "we-the-rebel-alliance/.github",
      workflow: ".github/workflows/protected-verifier.yml",
      commit: "c".repeat(40),
    },
    evidence: { id: "attestation-example-1", sha256: "d".repeat(64) },
    source: { repository: ORIGINAL.repository, revision: commit },
    archive: {
      gwscli: Object.fromEntries(
        TARGETS.map((target) => {
          const asset = ORIGINAL.targets[target as keyof typeof ORIGINAL.targets].asset
          return [target, { name: asset.name, bytes: asset.bytes, sha256: asset.sha256, executable: { ...asset.executable } }]
        }),
      ),
    },
    revision: commit,
    run: 12345,
    attempt: 2,
    tag: "beta-v0.0.0",
    phase: "pre-tag",
    timing: { builtAt: "2026-12-23T00:00:00Z", stagedAt: "2026-12-23T00:01:00Z", verifiedAt: "2026-12-23T00:02:00Z" },
  }
}

function betaReleaseManifest(attestation: Record<string, any>) {
  return {
    schema: 1,
    plugin: "gws-plugin",
    repository: ORIGINAL.repository,
    tag: "beta-v0.0.0",
    built: { commit: "a".repeat(40), run: 12345, attempt: 2, workflow: "native", provenance: attestation },
    modules: {
      gwscli: Object.fromEntries(
        TARGETS.map((target) => {
          const targetAsset = ORIGINAL.targets[target as keyof typeof ORIGINAL.targets].asset
          return [target, { ...targetAsset, url: `https://github.com/${ORIGINAL.repository}/releases/download/beta-v0.0.0/${targetAsset.name}` }]
        }),
      ),
    },
  }
}

describe("native runtime manifest handling", () => {
  it("accepts the v0.1.4 release manifest and beta tags, and keeps engineering-only failing closed", () => {
    const checkedIn = JSON.parse(readFileSync(join(ROOT, "manifest", "native.json"), "utf8"))
    expect(parseNativeManifest(checkedIn).tag).toBe("v0.1.4")
    const syntheticEngineering = syntheticMetadata().manifest
    expect(() => parseNativeManifest(syntheticEngineering)).toThrow("NATIVE_MANIFEST_INVALID")
    expect(releaseTagForVersion("0.1.1")).toBe("v0.1.1")
    expect(releaseTagForVersion("0.0.10")).toBe("v0.0.10")
    expect(releaseTagForVersion("0.0.0-beta")).toBe("beta-v0.0.0")
    expect(releaseTagForVersion("0.0.10-beta")).toBe("beta-v0.0.10")
    for (const malformed of ["", "0.1", "01.2.3", "v0.1.1", "0.0.01-beta", "0.0.1-beta.0", "0.0.1-beta.01", "0.0.1-beta.1.2", "0.1.0-beta", "0.1.1-rc.1", "0.1.1-x-beta-y"]) {
      expect(releaseTagForVersion(malformed)).toBeUndefined()
      expect(() => releaseTag(malformed)).toThrow()
    }
    for (const [version, tag] of [["0.1.1", "v0.1.1"], ["0.0.10", "v0.0.10"], ["0.0.0-beta", "beta-v0.0.0"], ["0.0.0-beta.1", "beta-v0.0.0.1"], ["0.0.10-beta", "beta-v0.0.10"]]) {
      expect(releaseTag(version)).toBe(tag)
      expect(releaseTagForVersion(version)).toBe(tag)
    }
    expect(parseNativeManifest(betaReleaseManifest(originalAttestation())).tag).toBe("beta-v0.0.0")
    const stable = parseNativeManifest(legacyReleaseManifest())
    expect(stable.tag).toBe("v0.1.1")
  })

  it.each(["0.0.0-beta", "0.0.0-beta.2", "0.0.0-beta.3", "0.0.0-beta.4", "0.0.0-beta.5", "0.0.0-beta.6", "0.0.0-beta.7", "0.0.0-beta.8", "0.0.0-beta.9", "0.0.0-beta.10", "0.0.0-beta.11", "0.0.0-beta.12"])("allows version %s to use the v0.1.1 release manifest and enforces checksums, truncation and cache verification", async (version) => {
    const root = mkdtempSync(join(scratch, "beta-v011-package-"))
    mkdirSync(join(root, "nested"), { recursive: true })
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "@we-the-rebel-alliance/gws-plugin", version }))
    mkdirSync(join(root, "manifest"), { recursive: true })
    writeFileSync(join(root, "manifest", "native.json"), JSON.stringify(legacyReleaseManifest()))
    const target = "linux-x64-gnu"
    const pinnedBytes = originalManifest.modules.gwscli[target].bytes as number
    const platform = { os: "linux", cpu: "x64", glibc: true }
    const from = join(root, "nested", "entry.js")

    // Wrong checksum (same length, wrong bytes) is rejected and nothing lands in cache.
    let fetches = 0
    let mayDownloads = 0
    const badCache = join(scratch, `beta-bad-checksum-${version}`)
    await expect(
      resolvePackagedBinary(
        {
          cacheRoot: badCache,
          mayDownload: async () => {
            mayDownloads += 1
          },
          fetchImpl: (async (url: string) => {
            fetches += 1
            expect(url).toBe(`https://github.com/${ORIGINAL.repository}/releases/download/v0.1.1/gwscli-${target}.gz`)
            return new Response(Buffer.alloc(pinnedBytes, 0x42))
          }) as unknown as typeof fetch,
        },
        platform,
        from,
      ),
    ).rejects.toThrow("BINARY_TRUST_FAILED")
    expect(fetches).toBe(1)
    expect(mayDownloads).toBe(1)

    // Cut-off download is rejected with BINARY_TRUST_FAILED.
    const cutoffCache = join(scratch, `beta-cutoff-${version}`)
    await expect(
      resolvePackagedBinary(
        {
          cacheRoot: cutoffCache,
          mayDownload: async () => undefined,
          fetchImpl: (async () => new Response(Buffer.alloc(1024, 0x1f))) as unknown as typeof fetch,
        },
        platform,
        from,
      ),
    ).rejects.toThrow("BINARY_TRUST_FAILED")

    // Tampered file sitting in the cache is rejected; without download permission it refuses, and with download it fetches again.
    const tamperedCache = join(scratch, `beta-tampered-cache-${version}`)
    const cacheFile = join(tamperedCache, "native", "v0.1.1", "gwscli", target, "gwscli")
    mkdirSync(dirname(cacheFile), { recursive: true })
    writeFileSync(cacheFile, "tampered cached executable")
    chmodSync(cacheFile, 0o755)
    await expect(resolvePackagedBinary({ cacheRoot: tamperedCache }, platform, from)).rejects.toThrow("GWS_UNAVAILABLE")
    let refetchCount = 0
    await expect(
      resolvePackagedBinary(
        {
          cacheRoot: tamperedCache,
          mayDownload: async () => undefined,
          fetchImpl: (async () => {
            refetchCount += 1
            return new Response(Buffer.alloc(512, 0x00))
          }) as unknown as typeof fetch,
        },
        platform,
        from,
      ),
    ).rejects.toThrow("BINARY_TRUST_FAILED")
    expect(refetchCount).toBe(1)
  })

  it("keeps explicit operator-provided binary.path distinct from packaged beta resolution", async () => {
    const dir = mkdtempSync(join(homedir(), ".gws-native-operator-"))
    try {
      const binaryPath = join(dir, "gwscli")
      writeFileSync(binaryPath, "#!/bin/sh\nexit 0\n")
      chmodSync(binaryPath, 0o755)
      const resolved = await resolveBinary({ binary: { path: binaryPath } } as any, "/home/example/project", { cacheRoot: join(scratch, "operator-cache") })
      expect(resolved).toBe(binaryPath)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("keeps installed runtime gzip and executable checksum and size checks", async () => {
    const metadata = syntheticMetadata()
    const target = "linux-x64-gnu"
    const asset = metadata.pins.targets[target].asset as { name: string; bytes: number; sha256: string; executable: { name: string; bytes: number; sha256: string } }
    const manifest = {
      schema: 1 as const,
      plugin: "gws-plugin",
      repository: "example/plugin",
      tag: "v0.0.0",
      built: { commit: "b".repeat(40), run: 1, workflow: "native" },
      modules: { gwscli: { [target]: { name: asset.name, url: `https://github.com/example/plugin/releases/download/v0.0.0/${asset.name}`, bytes: asset.bytes, sha256: asset.sha256, executable: asset.executable } } },
    }
    type AssetEntry = { name: string; url: string; bytes: number; sha256: string; executable: { name: string; bytes: number; sha256: string } }
    let cacheCount = 0
    const options = (entry: AssetEntry, bytes: Buffer) => ({
      manifest: { ...manifest, modules: { gwscli: { [target]: entry } } },
      module: "gwscli",
      key: target,
      cacheRoot: join(scratch, `cache-${cacheCount++}`),
      installCommand: "Run /gws-install",
      fetchImpl: (async () => new Response(bytes as unknown as BodyInit)) as unknown as typeof fetch,
    })
    const good = gzipSync(Buffer.from("synthetic gwscli for linux-x64-gnu\n"), { level: 9 })
    const installed = await installNative(options(manifest.modules.gwscli[target], good))
    expect(installed.downloaded).toBe(true)
    expect(readFileSync(installed.path).toString()).toContain("synthetic gwscli")
    const wrongGzip = options({ ...manifest.modules.gwscli[target], sha256: hash(Buffer.from("not the gzip")) }, good)
    await expect(installNative(wrongGzip)).rejects.toMatchObject({ code: "NATIVE_HASH_MISMATCH" })
    const other = gzipSync(Buffer.from("different synthetic gwscli\n"), { level: 9 })
    const wrongExecutable = options({ ...manifest.modules.gwscli[target], bytes: other.length, sha256: hash(other) }, other)
    await expect(installNative(wrongExecutable)).rejects.toMatchObject({ code: "NATIVE_HASH_MISMATCH" })
    const cutoff = options(manifest.modules.gwscli[target], good.subarray(0, Math.floor(good.length / 2)))
    await expect(installNative(cutoff)).rejects.toMatchObject({ code: "NATIVE_SIZE_MISMATCH" })
    // Re-verifies cached copy: modifying the cached executable triggers a fresh verified download.
    writeFileSync(installed.path, "tampered bytes")
    const reinstalled = await installNative({
      manifest,
      module: "gwscli",
      key: target,
      cacheRoot: dirname(dirname(dirname(dirname(dirname(installed.path))))),
      installCommand: "Run /gws-install",
      fetchImpl: (async () => new Response(good as unknown as BodyInit)) as unknown as typeof fetch,
    })
    expect(reinstalled.downloaded).toBe(true)
    expect(readFileSync(reinstalled.path).toString()).toContain("synthetic gwscli")
  })
})

describe("beta release guards and non-authoritative preparation", () => {
  it("refuses beta retagging, beta builds and authoritative beta materialisation", () => {
    const legacy = {
      schema: 1,
      plugin: "gws-plugin",
      repository: "example/plugin",
      tag: "v0.1.0",
      built: { commit: "b".repeat(40), run: 1, workflow: "native" },
      modules: { gwscli: { "linux-x64-gnu": { name: "old.gz", url: "https://github.com/example/plugin/releases/download/v0.1.0/old.gz", bytes: 1, sha256: "1".repeat(64), executable: { name: "gwscli", bytes: 1, sha256: "2".repeat(64) } } } },
    }
    expect(releaseManifest(legacy, { tag: "v0.1.1", version: "0.1.1" }).tag).toBe("v0.1.1")
    expect(() => releaseManifest(legacy, { tag: "beta-v0.0.0", version: "0.0.0-beta" })).toThrow()
    expect(() => materializeBetaManifest()).toThrow("disabled")
    for (const [tag, version] of [["beta-v0.0.0", "0.0.0-beta"], ["v0.1.1", "0.0.0-beta"], ["beta-v0.0.1", "0.1.1"], ["v0.1.1", "0.1.1-x-beta-y"]]) {
      expect(() => assertBetaReleaseDisabled(tag, version)).toThrow("disabled")
    }
    expect(() => assertBetaReleaseDisabled("v0.1.1", "0.1.1")).not.toThrow()
  })

  it("validates protected verifier attestation bindings without granting release authority", () => {
    const metadata = syntheticMetadata()
    const staging = makeStaging(metadata)
    const expected = {
      repository: ORIGINAL.repository,
      tag: staging.tag,
      revision: staging.finalRevision,
      run: staging.build.run,
      attempt: staging.build.attempt,
      modules: metadata.archive,
    }
    const validated = validateProtectedVerifierAttestation(staging.attestation, expected)
    expect(validated.verifier.id).toBe("central-protected-verifier")
    expect(validated.phase).toBe("pre-tag")
    expect(validated.evidence.id).toBe("attestation-example-1")
    const check = (mutate: (copy: any) => void) => {
      const copy = clone(staging.attestation)
      mutate(copy)
      return () => validateProtectedVerifierAttestation(copy, expected)
    }
    expect(check((copy) => delete copy.verifier.id)).toThrow()
    expect(check((copy) => delete copy.evidence.sha256)).toThrow()
    expect(check((copy) => { copy.verifier.repository = ORIGINAL.repository })).toThrow("not independent")
    expect(check((copy) => { copy.verifier.workflow = ".github/workflows/native.yml" })).toThrow("not independent")
    expect(check((copy) => { copy.phase = "post-tag" })).toThrow("pre-tag")
    expect(check((copy) => { copy.timing.stagedAt = "2026-12-23T00:00:00Z"; copy.timing.builtAt = "2026-12-23T00:01:00Z" })).toThrow("timing")
    expect(check((copy) => { copy.revision = "e".repeat(40); copy.source.revision = "e".repeat(40) })).toThrow("revision")
    expect(check((copy) => { copy.run = 99 })).toThrow("run")
    expect(check((copy) => { copy.attempt = 9 })).toThrow("attempt")
    expect(check((copy) => { copy.tag = "beta-v0.0.1" })).toThrow("tag")
    expect(check((copy) => { copy.archive.gwscli["linux-x64-gnu"].sha256 = "0".repeat(64) })).toThrow()
  })

  it("checks supplied engineering preparation pins against the original constants first", () => {
    const metadata = syntheticMetadata()
    const staging = makeStaging(metadata)
    const assets = writeStagedAssets(metadata, "pin-assets")
    expect(() =>
      prepareBetaEngineering({
        manifest: metadata.manifest,
        pins: metadata.pins,
        version: staging.version,
        tag: staging.tag,
        repository: ORIGINAL.repository,
        staging,
        stagedAssetsDir: assets,
      }),
    ).toThrow("native/pins.json")
    const pins = clone(originalPins)
    pins.targets["linux-x64-gnu"].asset.sha256 = "0".repeat(64)
    expect(() =>
      prepareBetaEngineering({
        manifest: engineeringManifest,
        pins,
        version: "0.0.0-beta",
        tag: "beta-v0.0.0",
        repository: ORIGINAL.repository,
        staging: originalStaging(),
        stagedAssetsDir: assets,
      }),
    ).toThrow("native/pins.json")
  })

  it("rejects incomplete, non-independent, mismatched and tampered staging facts", () => {
    const staging = originalStaging()
    const base = {
      manifest: engineeringManifest,
      pins: originalPins,
      version: staging.version,
      tag: staging.tag,
      repository: ORIGINAL.repository,
      stagedAssetsDir: join(scratch, "missing-assets"),
    }
    const attempt = (mutate: (copy: any) => void) => {
      const copy = clone(staging)
      mutate(copy)
      return () => prepareBetaEngineering({ ...base, staging: copy })
    }
    expect(attempt((copy) => delete copy.attestation)).toThrow()
    expect(attempt((copy) => delete copy.attestation.verifier.id)).toThrow()
    expect(attempt((copy) => delete copy.attestation.evidence.sha256)).toThrow()
    expect(attempt((copy) => { copy.attestation.verifier.repository = ORIGINAL.repository })).toThrow("not independent")
    expect(attempt((copy) => { copy.attestation.verifier.workflow = ".github/workflows/native.yml" })).toThrow("not independent")
    expect(attempt((copy) => { copy.attestation.phase = "post-tag" })).toThrow("pre-tag")
    expect(attempt((copy) => { copy.attestation.timing.stagedAt = "2026-12-23T00:00:00Z"; copy.attestation.timing.builtAt = "2026-12-23T00:01:00Z" })).toThrow("timing")
    expect(attempt((copy) => { copy.attestation.revision = "e".repeat(40); copy.attestation.source.revision = "e".repeat(40) })).toThrow("revision")
    expect(attempt((copy) => { copy.attestation.run = 99 })).toThrow("run")
    expect(attempt((copy) => { copy.attestation.attempt = 9 })).toThrow("attempt")
    expect(attempt((copy) => { copy.attestation.tag = "beta-v0.0.1" })).toThrow("tag")
    expect(attempt((copy) => { copy.build.attempt = 0 })).toThrow("attempt")
    expect(attempt((copy) => { copy.attestation.archive.gwscli["linux-x64-gnu"].sha256 = "0".repeat(64) })).toThrow()
    expect(attempt((copy) => { copy.build.commit = "e".repeat(40) })).toThrow("final revision")
    expect(attempt((copy) => { copy.version = "0.0.0" })).toThrow()
    expect(attempt((copy) => { copy.tag = "v0.0.0-beta" })).toThrow()
    const tamperedAssets = writeTamperedAssets("tampered-assets")
    expect(() => prepareBetaEngineering({ ...base, staging, stagedAssetsDir: tamperedAssets })).toThrow("pinned gzip")
  })

  it("requires beta release manifests to carry attempt and full protected verifier attestation, staying non-authoritative", () => {
    const attestation = originalAttestation()
    const incomplete = betaReleaseManifest(attestation)
    delete (incomplete.built as Record<string, unknown>).attempt
    delete (incomplete.built as Record<string, unknown>).provenance
    expect(() => verifyReleaseManifestData(incomplete)).toThrow("attempt")

    const missingAttempt = betaReleaseManifest(attestation)
    delete (missingAttempt.built as Record<string, unknown>).attempt
    expect(() => verifyReleaseManifestData(missingAttempt)).toThrow()

    const full = betaReleaseManifest(attestation)
    const result = verifyReleaseManifestData(full)
    expect(result.authoritative).toBe(false)
    expect(result.tag).toBe("beta-v0.0.0")

    const nonIndependent = clone(full)
    nonIndependent.built.provenance.verifier.repository = ORIGINAL.repository
    expect(() => verifyReleaseManifestData(nonIndependent)).toThrow("not independent")

    const wrongRun = clone(full)
    wrongRun.built.provenance.run = 99
    expect(() => verifyReleaseManifestData(wrongRun)).toThrow("run")

    const wrongRevision = clone(full)
    wrongRevision.built.commit = "e".repeat(40)
    expect(() => verifyReleaseManifestData(wrongRevision)).toThrow("revision")
  })
})
