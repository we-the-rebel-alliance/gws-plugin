/**
 * The pinned official Google Workspace CLI (`gwscli`) release: each target's unmodified binary from dl.google.com,
 * by SHA-256 and size. Mirrors native/provenance.json and manifest/native.json, which tests keep identical.
 */

export const GWS_VERSION = "gwscli version 1.0.24.1047115588"

interface GwsTarget {
  os: string
  cpu: string
  libc?: "glibc"
  /** SHA-256 and size of the unmodified upstream binary. */
  sha256: string
  bytes: number
}

export const GWS_TARGETS: Readonly<Record<string, GwsTarget>> = {
  "darwin-arm64": { os: "darwin", cpu: "arm64", sha256: "a293341ce2a6e4bde7dde03ab9f7f94e4a1981b7578e90123864ea9e22ce7117", bytes: 11622048 },
  "darwin-x64": { os: "darwin", cpu: "x64", sha256: "9f36df74199ab0399d4753e036bc31afbc704fe2339b16729df430ad7d3ea0f8", bytes: 12431232 },
  "linux-arm64-gnu": { os: "linux", cpu: "arm64", libc: "glibc", sha256: "ef4d2565c8be64e18ac7d05601d96ace12075df281acf6a55e55b48e5489fbce", bytes: 11337879 },
  "linux-x64-gnu": { os: "linux", cpu: "x64", libc: "glibc", sha256: "0df5230489498a73983fde3f1671068e801bee21ef93fc64dc6e186c902f0150", bytes: 12050583 },
}

export interface Platform {
  os: string
  cpu: string
  /** True when the C library is glibc; only meaningful on Linux. */
  glibc: boolean
}

/** The target whose pinned binary serves `platform`, or undefined. */
export function gwsTarget(platform: Platform): string | undefined {
  return Object.keys(GWS_TARGETS).find((target) => {
    const entry = GWS_TARGETS[target]!
    return entry.os === platform.os && entry.cpu === platform.cpu && (entry.libc === undefined || platform.glibc)
  })
}
