import { chmodSync, mkdirSync } from "node:fs"
import { join } from "node:path"

/**
 * Child environments for gwscli: inherited minus ambient Google credentials, with a private HOME and cache so a local
 * gwscli sign-in or telemetry config is never read. The OAuth access token travels only in GWSCLI_OAUTH_TOKEN.
 */

const FORBIDDEN_ENV = [
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_CLOUD_PROJECT",
  "GCLOUD_PROJECT",
  "CLOUDSDK_CONFIG",
  "GWSCLI_OAUTH_TOKEN",
  "GWSCLI_TELEMETRY_ENABLED",
  "GWS_OAUTH_ACCESS_TOKEN",
]

function privateHome(workDir: string): Record<string, string> {
  const home = join(workDir, "home")
  for (const dir of [home, join(home, ".config"), join(home, ".cache"), join(home, ".local", "share")]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    chmodSync(dir, 0o700)
  }
  return {
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, ".config"),
    LOCALAPPDATA: join(home, ".local", "share"),
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_CACHE_HOME: join(home, ".cache"),
    XDG_DATA_HOME: join(home, ".local", "share"),
    TMPDIR: workDir,
    TMP: workDir,
    TEMP: workDir,
    NO_COLOR: "1",
  }
}

export function buildChildEnv(workDir: string, accessToken: string, extra: Readonly<Record<string, string | undefined>> = {}): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries({ ...process.env, ...extra })) {
    if (value !== undefined) env[key] = value
  }
  for (const key of FORBIDDEN_ENV) delete env[key]
  Object.assign(env, privateHome(workDir))
  env["GWSCLI_OAUTH_TOKEN"] = accessToken
  // The plugin itself never relies on gwscli's usage telemetry; the token stays in memory because GWSCLI_OAUTH_TOKEN
  // is set. No telemetry is sent by gwscli.
  env["GWSCLI_TELEMETRY_ENABLED"] = "0"
  return env
}

/** A minimal environment for help, schema and version probes: no Google credentials and a private home. */
export function probeEnv(workDir: string, extra: Readonly<Record<string, string | undefined>> = {}): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries({ ...process.env, ...extra })) {
    if (value !== undefined) env[key] = value
  }
  for (const key of FORBIDDEN_ENV) delete env[key]
  Object.assign(env, privateHome(workDir))
  env["GWSCLI_TELEMETRY_ENABLED"] = "0"
  return env
}
