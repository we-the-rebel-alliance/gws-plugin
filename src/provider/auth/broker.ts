import {
  CONNECTOR_TOKEN_AUTH_ENV,
  CONNECTOR_TOKEN_URL_ENV,
  connectorToken,
  DEFAULT_CONNECTOR_TOKEN_SYMBOL,
  DEFAULT_RESOURCE_TOKEN_SYMBOL,
} from "@we-the-rebel-alliance/plugin-contract/credentials"
import type { AccountCredential } from "../accounts.js"
import type { AccessLevel, AccountProfile } from "../domain/types.js"
import { signInScopes } from "./form.js"

/**
 * Host-neutral connector-token broker client for `mode: "broker"` Google Workspace accounts.
 *
 * Delegates token resolution to `@we-the-rebel-alliance/plugin-contract/credentials`'s `connectorToken(kind, options)`,
 * keeping Google OAuth client secrets and refresh tokens strictly outside the VM (`Symbol.for("opencode.plugin.connectorToken")`
 * or `OPENCODE_CONNECTOR_TOKEN_URL`). Never passes standalone `ctx.integration`, so broker calls refuse cleanly when
 * the host connector bridge is absent. Cached only in memory until `expiresAtMs - 30s` and never persisted to disk.
 */

export const CONNECTOR_TOKEN_SYMBOL = DEFAULT_CONNECTOR_TOKEN_SYMBOL
export { CONNECTOR_TOKEN_AUTH_ENV, CONNECTOR_TOKEN_URL_ENV }

const REFRESH_MARGIN_MS = 30_000

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)

export interface BrokerCredential extends AccountCredential {
  readonly email?: string
  readonly domain?: string
  readonly expiresAtMs?: number
}

export interface BrokerResolveOptions {
  readonly kind?: string
  readonly orgId?: string
  readonly endpoint?: string
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly fetch?: typeof globalThis.fetch
  readonly now?: () => number
  readonly forceRefresh?: boolean
}

function defaultBrokerAccess(profile: AccountProfile): AccessLevel {
  if (typeof profile.access === "string") return profile.access
  return Object.values(profile.access).includes("write") ? "write" : "read"
}

function defaultBrokerScopes(profile: AccountProfile): string[] {
  return signInScopes(profile, defaultBrokerAccess(profile))
}

function normalizeExpiryMs(expiresAt: number | undefined, expiresIn: number | undefined, nowMs: number): number | undefined {
  if (expiresAt !== undefined && Number.isFinite(expiresAt)) {
    return expiresAt > 1e12 ? expiresAt : expiresAt * 1000
  }
  if (expiresIn !== undefined && Number.isFinite(expiresIn)) {
    return nowMs + Math.max(0, Math.floor(expiresIn)) * 1000
  }
  return undefined
}

function hasBridgeSymbol(): boolean {
  try {
    const store = globalThis as unknown as Record<symbol, unknown>
    const direct = store[Symbol.for(DEFAULT_CONNECTOR_TOKEN_SYMBOL)]
    if (typeof direct === "function") return true
    if (isRecord(direct) && (typeof direct["connectorToken"] === "function" || typeof direct["token"] === "function")) return true
    const shared = store[Symbol.for(DEFAULT_RESOURCE_TOKEN_SYMBOL)]
    return isRecord(shared) && typeof shared["connectorToken"] === "function"
  } catch {
    return false
  }
}

/** True when a host connector-token endpoint or global bridge is present for this account. */
export function hasHostBroker(endpoint: string | undefined, env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  const url = endpoint ?? env[CONNECTOR_TOKEN_URL_ENV]?.trim()
  return (url !== undefined && url !== "") || hasBridgeSymbol()
}

/** Resolve one short-lived Google Workspace credential from `plugin-contract`'s `connectorToken`. */
export async function resolveBrokerCredential(
  alias: string,
  profile: AccountProfile,
  options: BrokerResolveOptions = {},
  signal?: AbortSignal,
): Promise<BrokerCredential> {
  const env = options.env ?? process.env
  const now = options.now ?? Date.now
  const scopes = defaultBrokerScopes(profile)
  const scope = scopes.length > 0 ? scopes.join(" ") : undefined
  const kind = options.kind ?? profile.brokerConnectorKind ?? "gws"
  const orgId = options.orgId ?? profile.brokerOrgId
  const endpoint = options.endpoint ?? profile.brokerEndpoint

  const result = await connectorToken(kind, {
    account: alias,
    ...(orgId === undefined ? {} : { orgId }),
    ...(scope === undefined ? {} : { scope }),
    scopes,
    ...(endpoint === undefined ? {} : { endpoint }),
    env,
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    ...(options.forceRefresh === true ? { forceRefresh: true } : {}),
    ...(signal === undefined ? {} : { signal }),
  })

  if (!result.ok) {
    if (result.code === "NEEDS_SIGN_IN") {
      throw new Error(`AUTH_REQUIRED: '${alias}' is not authorized in the host connector-token broker. Next step: Authorize Google Workspace in your workspace settings and try again.`)
    }
    if (result.code === "PERMISSION_DENIED") {
      throw new Error(`PERMISSION_DENIED: ${result.what}. Next step: ${result.next}`)
    }
    throw new Error(`GWS_UNAVAILABLE: ${result.what}. Next step: ${result.next}`)
  }

  const expiresAtMs = normalizeExpiryMs(result.value.expiresAt, result.value.expiresIn, now())
  const grantedScopes = result.value.grantedScopes !== undefined ? [...result.value.grantedScopes] : [...scopes]

  return {
    access: result.value.accessToken,
    grantedScopes,
    ...(result.value.email === undefined ? {} : { email: result.value.email }),
    ...(result.value.domain === undefined ? {} : { domain: result.value.domain }),
    ...(expiresAtMs === undefined ? {} : { expiresAtMs }),
  }
}

/** In-memory cache of short-lived broker credentials per alias, bounded by `expiresAtMs - 30s`. */
export function createBrokerCredentialCache(options: {
  readonly endpointFor?: (alias: string) => string | undefined
  readonly orgIdFor?: (alias: string) => string | undefined
  readonly kindFor?: (alias: string) => string | undefined
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly fetch?: typeof globalThis.fetch
  readonly now?: () => number
} = {}): (alias: string, profile: AccountProfile, signal?: AbortSignal) => Promise<BrokerCredential> {
  const cache = new Map<string, BrokerCredential>()
  const now = options.now ?? Date.now
  return async (alias, profile, signal) => {
    const cached = cache.get(alias)
    if (cached !== undefined && (cached.expiresAtMs === undefined || now() + REFRESH_MARGIN_MS < cached.expiresAtMs)) {
      return cached
    }
    const endpoint = options.endpointFor?.(alias) ?? profile.brokerEndpoint
    const orgId = options.orgIdFor?.(alias) ?? profile.brokerOrgId
    const kind = options.kindFor?.(alias) ?? profile.brokerConnectorKind
    const fresh = await resolveBrokerCredential(
      alias,
      profile,
      {
        ...(kind === undefined ? {} : { kind }),
        ...(orgId === undefined ? {} : { orgId }),
        ...(endpoint === undefined ? {} : { endpoint }),
        ...(options.env === undefined ? {} : { env: options.env }),
        ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
        now,
      },
      signal,
    )
    if (fresh.expiresAtMs !== undefined && now() + REFRESH_MARGIN_MS < fresh.expiresAtMs) {
      cache.set(alias, fresh)
    } else {
      cache.delete(alias)
    }
    return fresh
  }
}
