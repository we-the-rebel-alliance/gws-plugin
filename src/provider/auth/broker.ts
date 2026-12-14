import { secretKinds } from "@we-the-rebel-alliance/plugin-contract/events"
import type { AccountCredential } from "../accounts.js"
import type { AccessLevel, AccountProfile } from "../domain/types.js"
import { signInScopes } from "./form.js"

/**
 * Host-neutral connector-token broker client for `mode: "broker"` Google Workspace accounts.
 *
 * Keeps Google OAuth client secrets and refresh tokens outside the VM: resolves short-lived access tokens from either
 * an HTTP broker endpoint (`accounts.<alias>.broker.endpoint`, `options.connectorTokenEndpoint`, or
 * `OPENCODE_CONNECTOR_TOKEN_URL`) or a host-injected `globalThis` symbol bridge (`opencode.plugin.connectorToken`).
 * Cached only in memory until `expiresAtMs - 30s`, never persisted to disk.
 */

export const CONNECTOR_TOKEN_SYMBOL = "opencode.plugin.connectorToken"
export const CONNECTOR_TOKEN_URL_ENV = "OPENCODE_CONNECTOR_TOKEN_URL"
export const CONNECTOR_TOKEN_AUTH_ENV = "OPENCODE_CONNECTOR_TOKEN_AUTH"

const TIMEOUT_MS = 10_000
const REFRESH_MARGIN_MS = 30_000
const MAX_DETAIL = 160

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)

interface HostConnectorBridge {
  connectorToken?(
    connector: string,
    options?: {
      readonly account?: string | undefined
      readonly scopes?: readonly string[] | undefined
    },
  ): Promise<unknown>
  token?(
    connector: string,
    options?: {
      readonly account?: string | undefined
      readonly scopes?: readonly string[] | undefined
    },
  ): Promise<unknown>
}

export interface BrokerCredential extends AccountCredential {
  readonly email?: string
  readonly domain?: string
  readonly expiresAtMs?: number
}

export interface BrokerResolveOptions {
  readonly endpoint?: string
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly fetch?: typeof globalThis.fetch
  readonly now?: () => number
}

function stripControlChars(input: string): string {
  let out = ""
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i)
    out += code < 0x20 || code === 0x7f ? " " : input[i]!
  }
  return out
}

function safeDetail(raw: unknown): string {
  const text = typeof raw === "string" ? raw : raw instanceof Error ? raw.message : ""
  const line = stripControlChars(text).replace(/\s+/gu, " ").trim()
  if (line === "") return ""
  const secrets = secretKinds(line)
  if (secrets.length > 0) return `(redacted ${secrets.join(", ")})`
  return line.length <= MAX_DETAIL ? line : `${line.slice(0, MAX_DETAIL - 1)}…`
}

function defaultBrokerAccess(profile: AccountProfile): AccessLevel {
  if (typeof profile.access === "string") return profile.access
  return Object.values(profile.access).includes("write") ? "write" : "read"
}

function defaultBrokerScopes(profile: AccountProfile): string[] {
  return signInScopes(profile, defaultBrokerAccess(profile))
}

function parseScopes(payload: Record<string, unknown>, fallback: readonly string[]): string[] {
  if (Array.isArray(payload["grantedScopes"])) {
    return payload["grantedScopes"].filter((item): item is string => typeof item === "string" && item.trim() !== "")
  }
  if (Array.isArray(payload["scopes"])) {
    return payload["scopes"].filter((item): item is string => typeof item === "string" && item.trim() !== "")
  }
  if (typeof payload["scope"] === "string") {
    return payload["scope"].split(/\s+/).map((item) => item.trim()).filter(Boolean)
  }
  return [...fallback]
}

function parseBrokerPayload(payload: unknown, fallbackScopes: readonly string[], nowMs: number): BrokerCredential | undefined {
  if (typeof payload === "string") {
    const access = payload.trim()
    return access === "" ? undefined : { access, grantedScopes: [...fallbackScopes] }
  }
  if (!isRecord(payload)) return undefined
  const raw =
    typeof payload["accessToken"] === "string"
      ? payload["accessToken"]
      : typeof payload["access_token"] === "string"
        ? payload["access_token"]
        : typeof payload["token"] === "string"
          ? payload["token"]
          : undefined
  const access = raw?.trim()
  if (access === undefined || access === "") return undefined
  let expiresAtMs: number | undefined
  if (typeof payload["expiresAt"] === "number" && Number.isFinite(payload["expiresAt"])) {
    expiresAtMs = payload["expiresAt"] > 1e12 ? payload["expiresAt"] : payload["expiresAt"] * 1000
  } else if (typeof payload["expires_at"] === "number" && Number.isFinite(payload["expires_at"])) {
    expiresAtMs = payload["expires_at"] > 1e12 ? payload["expires_at"] : payload["expires_at"] * 1000
  } else if (typeof payload["expires_in"] === "number" && Number.isFinite(payload["expires_in"])) {
    expiresAtMs = nowMs + Math.max(0, Math.floor(payload["expires_in"])) * 1000
  }
  const email = typeof payload["email"] === "string" && payload["email"].trim() !== "" ? payload["email"].trim() : undefined
  const domain = typeof payload["domain"] === "string" && payload["domain"].trim() !== "" ? payload["domain"].trim() : undefined
  return {
    access,
    grantedScopes: parseScopes(payload, fallbackScopes),
    ...(email === undefined ? {} : { email }),
    ...(domain === undefined ? {} : { domain }),
    ...(expiresAtMs === undefined ? {} : { expiresAtMs }),
  }
}

function readBridge(): HostConnectorBridge | undefined {
  try {
    const found = (globalThis as unknown as Record<symbol, unknown>)[Symbol.for(CONNECTOR_TOKEN_SYMBOL)]
    if (!isRecord(found)) return undefined
    if (typeof found["connectorToken"] !== "function" && typeof found["token"] !== "function") return undefined
    return found as unknown as HostConnectorBridge
  } catch {
    return undefined
  }
}

/** True when a host connector-token endpoint or global bridge is present for this account. */
export function hasHostBroker(endpoint: string | undefined, env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  const url = endpoint ?? env[CONNECTOR_TOKEN_URL_ENV]?.trim()
  return (url !== undefined && url !== "") || readBridge() !== undefined
}

/** Resolve one short-lived Google Workspace credential from the host broker. Returns undefined when no broker is configured. */
export async function resolveBrokerCredential(
  alias: string,
  profile: AccountProfile,
  options: BrokerResolveOptions = {},
  signal?: AbortSignal,
): Promise<BrokerCredential | undefined> {
  const env = options.env ?? process.env
  const now = options.now ?? Date.now
  const scopes = defaultBrokerScopes(profile)
  const endpoint = options.endpoint ?? env[CONNECTOR_TOKEN_URL_ENV]?.trim()

  if (endpoint !== undefined && endpoint !== "") {
    let url: URL
    try {
      url = new URL(endpoint)
    } catch {
      throw new Error(`GWS_UNAVAILABLE: The host connector-token endpoint for '${alias}' is not a valid URL. Next step: Fix connectorTokenEndpoint.`)
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new Error(`GWS_UNAVAILABLE: The host connector-token endpoint uses unsupported scheme ${url.protocol}. Next step: Use http:// or https://.`)
    }
    const fetchImpl = options.fetch ?? globalThis.fetch
    const timeout = AbortSignal.timeout(TIMEOUT_MS)
    const stop = signal === undefined ? timeout : AbortSignal.any([signal, timeout])
    const authBearer = env[CONNECTOR_TOKEN_AUTH_ENV]?.trim()
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json",
      ...(authBearer ? { authorization: `Bearer ${authBearer}` } : {}),
    }
    let response: Response
    try {
      response = await fetchImpl(url.toString(), {
        method: "POST",
        headers,
        body: JSON.stringify({ connector: "google", account: alias, scopes }),
        redirect: "error",
        signal: stop,
      })
    } catch {
      throw new Error(`GWS_UNAVAILABLE: The host connector-token broker could not be reached for '${alias}'. Next step: Check that the host broker is running and try again.`)
    }
    const text = await response.text().catch(() => "")
    let body: unknown
    if (text.trim() !== "") {
      try {
        body = JSON.parse(text) as unknown
      } catch {
        body = text
      }
    }
    if (response.status === 401) {
      throw new Error(`AUTH_REQUIRED: '${alias}' is not authorized in the host connector-token broker. Next step: Authorize Google Workspace in your workspace settings and try again.`)
    }
    if (response.status === 403) {
      throw new Error(`PERMISSION_DENIED: The host denied a Google Workspace connector token for '${alias}'. Next step: Ask your workspace administrator to allow Google Workspace access.`)
    }
    if (response.status < 200 || response.status >= 300) {
      const detail = safeDetail(isRecord(body) ? body["message"] ?? body["error"] : body)
      throw new Error(
        `GWS_UNAVAILABLE: The host connector-token broker answered ${response.status}${detail ? `: ${detail}` : ""}. Next step: Try again; if it keeps failing, check the host broker.`,
      )
    }
    const parsed = parseBrokerPayload(body, scopes, now())
    if (parsed === undefined) {
      throw new Error(`GWS_UNAVAILABLE: The host connector-token broker returned no access token for '${alias}'. Next step: Check the host broker response and try again.`)
    }
    return parsed
  }

  const bridge = readBridge()
  if (bridge !== undefined) {
    let raw: unknown
    try {
      raw =
        typeof bridge.connectorToken === "function"
          ? await bridge.connectorToken("google", { account: alias, scopes })
          : await bridge.token!("google", { account: alias, scopes })
    } catch {
      throw new Error(`AUTH_REQUIRED: '${alias}' is not authorized in the host connector-token broker. Next step: Authorize Google Workspace in your workspace settings and try again.`)
    }
    const parsed = parseBrokerPayload(raw, scopes, now())
    if (parsed === undefined) return undefined
    return parsed
  }

  return undefined
}

/** In-memory cache of short-lived broker credentials per alias, bounded by `expiresAtMs - 30s`. */
export function createBrokerCredentialCache(options: {
  readonly endpointFor?: (alias: string) => string | undefined
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly fetch?: typeof globalThis.fetch
  readonly now?: () => number
} = {}): (alias: string, profile: AccountProfile, signal?: AbortSignal) => Promise<BrokerCredential | undefined> {
  const cache = new Map<string, BrokerCredential>()
  const now = options.now ?? Date.now
  return async (alias, profile, signal) => {
    const cached = cache.get(alias)
    if (cached !== undefined && (cached.expiresAtMs === undefined || now() + REFRESH_MARGIN_MS < cached.expiresAtMs)) {
      return cached
    }
    const endpoint = options.endpointFor?.(alias)
    const fresh = await resolveBrokerCredential(
      alias,
      profile,
      {
        ...(endpoint === undefined ? {} : { endpoint }),
        ...(options.env === undefined ? {} : { env: options.env }),
        ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
        now,
      },
      signal,
    )
    if (fresh !== undefined && fresh.expiresAtMs !== undefined && now() + REFRESH_MARGIN_MS < fresh.expiresAtMs) {
      cache.set(alias, fresh)
    } else {
      cache.delete(alias)
    }
    return fresh
  }
}
