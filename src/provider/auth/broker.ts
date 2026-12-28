import {
  connectorToken,
} from "@we-the-rebel-alliance/plugin-contract/credentials"
import type { AccountCredential } from "../accounts.js"
import type { AccessLevel, AccountProfile } from "../domain/types.js"
import { hasHostBroker } from "./broker-detect.js"
import { signInScopes } from "./form.js"

export { hasHostBroker }

/**
 * Host-neutral connector-token broker client for `mode: "broker"` Google Workspace accounts.
 *
 * Delegates token resolution to `@we-the-rebel-alliance/plugin-contract/credentials`'s `connectorToken(kind, options)`,
 * keeping Google OAuth client secrets and refresh tokens strictly outside the VM (`Symbol.for("opencode.plugin.connectorToken")`
 * or `OPENCODE_CONNECTOR_TOKEN_URL`). Never passes standalone `ctx.integration`, so broker calls refuse cleanly when
 * the host connector bridge is absent. Cached only in memory until `expiresAtMs - 30s` and never persisted to disk.
 */

const REFRESH_MARGIN_MS = 30_000
const BROKER_RATE_LIMITED_NEXT = "Rate limit reached; wait for the limit window to reset and retry."
const BROKER_RATE_LIMIT_PATTERNS = [
  /\b(?:answered|status|http)\s*429\b/iu,
  /\brate\s*[- ]?limit(?:ed|\s+reached|\s+exceeded)\b/iu,
  /\bhourly host token ceiling\s+(?:reached|exceeded)\b/iu,
] as const

/** True when a connector-token broker failure represents a rate limit or HTTP 429 response. */
export function isBrokerRateLimited(code: string, what: string): boolean {
  if (code === "RATE_LIMITED") return true
  if (code !== "UNAVAILABLE") return false
  return BROKER_RATE_LIMIT_PATTERNS.some((pattern) => pattern.test(what))
}

interface BrokerCredential extends AccountCredential {
  readonly email?: string
  readonly domain?: string
  readonly expiresAtMs?: number
  readonly scopesReported?: boolean
}

interface BrokerResolveOptions {
  readonly kind?: string
  readonly orgId?: string
  readonly sessionID?: string
  readonly scopes?: readonly string[]
  readonly endpoint?: string
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly fetch?: typeof globalThis.fetch
  readonly now?: () => number
  readonly forceRefresh?: boolean
}

function normalizeRequestedScopes(scopes: readonly string[] | undefined): string[] | undefined {
  if (scopes === undefined || scopes.length === 0) return undefined
  const cleaned = [...new Set(scopes.map((entry) => entry.trim()).filter((entry) => entry !== ""))].sort()
  return cleaned.length === 0 ? undefined : cleaned
}

function defaultBrokerAccess(profile: AccountProfile): AccessLevel {
  if (typeof profile.access === "string") return profile.access
  return Object.values(profile.access).includes("write") ? "write" : "read"
}

function defaultBrokerScopes(profile: AccountProfile): string[] {
  return signInScopes(profile, defaultBrokerAccess(profile))
}

function effectiveBrokerScopes(profile: AccountProfile, requestedScopes: readonly string[] | undefined): string[] | undefined {
  const explicitScopes = normalizeRequestedScopes(requestedScopes)
  if (explicitScopes !== undefined) return explicitScopes
  if (profile.accessSpecified === true || profile.scopes.length > 0) return normalizeRequestedScopes(defaultBrokerScopes(profile))
  return undefined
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

export function brokerEndpointFor(profile: AccountProfile | undefined, fallback: string | undefined): string | undefined {
  if (profile === undefined) return fallback
  return profile.dynamic === true ? fallback : (profile.brokerEndpoint ?? fallback)
}

/** Resolve one short-lived Google Workspace credential from `plugin-contract`'s `connectorToken`. */
async function resolveBrokerCredential(
  alias: string,
  profile: AccountProfile,
  options: BrokerResolveOptions = {},
  signal?: AbortSignal,
): Promise<BrokerCredential> {
  const env = options.env ?? process.env
  const now = options.now ?? Date.now
  const scopes = effectiveBrokerScopes(profile, options.scopes)
  const scope = scopes !== undefined && scopes.length > 0 ? scopes.join(" ") : undefined
  const isDynamic = profile.dynamic === true
  const kind = options.kind ?? (isDynamic ? undefined : profile.brokerConnectorKind) ?? "gws"
  const orgId = options.orgId ?? (isDynamic ? undefined : profile.brokerOrgId)
  const endpoint = options.endpoint ?? (isDynamic ? undefined : profile.brokerEndpoint)

  const result = await connectorToken(kind, {
    account: alias,
    ...(orgId === undefined ? {} : { orgId }),
    ...(options.sessionID === undefined || options.sessionID === "" ? {} : { sessionID: options.sessionID }),
    ...(scope === undefined ? {} : { scope }),
    ...(scopes === undefined ? {} : { scopes }),
    ...(endpoint === undefined ? {} : { endpoint }),
    env,
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    ...(options.forceRefresh === true ? { forceRefresh: true } : {}),
    ...(signal === undefined ? {} : { signal }),
  })

  if (!result.ok) {
    if (isBrokerRateLimited(result.code, result.what)) {
      const what =
        result.what.replace(/[.\s]+$/u, "").trim() ||
        `The host connector-token broker rate limit was reached for '${alias}'`
      throw new Error(`RATE_LIMITED: ${what}. Next step: ${BROKER_RATE_LIMITED_NEXT}`)
    }
    if (result.code === "NEEDS_SIGN_IN") {
      const what = result.what.replace(/[.\s]+$/u, "").trim() || `'${alias}' is not authorised in the host connector-token broker`
      const next =
        result.next.trim() !== ""
          ? result.next
          : "Authorise Google Workspace in your workspace connector settings and try again."
      throw new Error(`AUTH_REQUIRED: ${what}. Next step: ${next}`)
    }
    if (result.code === "PERMISSION_DENIED") {
      throw new Error(`PERMISSION_DENIED: ${result.what}. Next step: ${result.next}`)
    }
    if (result.code === "INPUT_INVALID") {
      throw new Error(`INPUT_INVALID: ${result.what}. Next step: ${result.next}`)
    }
    throw new Error(`GWS_UNAVAILABLE: ${result.what}. Next step: ${result.next}`)
  }

  const expiresAtMs = normalizeExpiryMs(result.value.expiresAt, result.value.expiresIn, now())
  const scopesReported = result.value.grantedScopes !== undefined
  const grantedScopes = scopesReported ? [...result.value.grantedScopes!] : [...(scopes ?? [])]

  return {
    access: result.value.accessToken,
    grantedScopes,
    scopesReported,
    ...(result.value.email === undefined ? {} : { email: result.value.email }),
    ...(result.value.domain === undefined ? {} : { domain: result.value.domain }),
    ...(expiresAtMs === undefined ? {} : { expiresAtMs }),
  }
}

interface BrokerCredentialCache {
  (
    alias: string,
    profile: AccountProfile,
    signal?: AbortSignal,
    callOptions?: { readonly forceRefresh?: boolean; readonly sessionID?: string; readonly scopes?: readonly string[] },
  ): Promise<BrokerCredential>
  invalidate(alias: string, sessionID?: string, scopes?: readonly string[]): void
}

function brokerAliasPrefix(alias: string): string {
  return `[${JSON.stringify(alias)},`
}

function brokerSessionPrefix(alias: string, sessionID: string): string {
  return `[${JSON.stringify(alias)},${JSON.stringify(sessionID)},`
}

function brokerCacheKey(alias: string, sessionID: string | undefined, scopes: readonly string[] | undefined): string {
  return JSON.stringify([alias, sessionID ?? "", scopes ?? []])
}

const MAX_CACHED_KEYS = 512

/** In-memory cache of short-lived broker credentials per `(alias, sessionID, scopes)`, bounded by `expiresAtMs - 30s`. */
export function createBrokerCredentialCache(options: {
  readonly endpointFor?: (alias: string) => string | undefined
  readonly orgIdFor?: (alias: string) => string | undefined
  readonly kindFor?: (alias: string) => string | undefined
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly fetch?: typeof globalThis.fetch
  readonly now?: () => number
} = {}): BrokerCredentialCache {
  const cache = new Map<string, BrokerCredential>()
  const invalidated = new Set<string>()
  const aliasGeneration = new Map<string, number>()
  const keyGeneration = new Map<string, number>()
  const inFlight = new Map<string, number>()
  const keyAliasRefreshedGen = new Map<string, number>()
  const now = options.now ?? Date.now
  const markInvalidated = (key: string) => {
    invalidated.delete(key)
    invalidated.add(key)
    if (invalidated.size > MAX_CACHED_KEYS) {
      for (const oldest of invalidated) {
        if (!inFlight.has(oldest)) {
          invalidated.delete(oldest)
          if (invalidated.size <= MAX_CACHED_KEYS) break
        }
      }
    }
  }
  const pruneCache = (ts: number) => {
    if (cache.size <= MAX_CACHED_KEYS) return
    for (const [k, v] of cache) {
      if (v.expiresAtMs !== undefined && ts + REFRESH_MARGIN_MS >= v.expiresAtMs) cache.delete(k)
    }
    while (cache.size > MAX_CACHED_KEYS) {
      const oldest = cache.keys().next().value
      if (oldest === undefined) break
      cache.delete(oldest)
    }
  }
  const resolve = async (
    alias: string,
    profile: AccountProfile,
    signal?: AbortSignal,
    callOptions?: { readonly forceRefresh?: boolean; readonly sessionID?: string; readonly scopes?: readonly string[] },
  ): Promise<BrokerCredential> => {
    const sessionID = callOptions?.sessionID !== undefined && callOptions.sessionID !== "" ? callOptions.sessionID : undefined
    const scopes = normalizeRequestedScopes(callOptions?.scopes)
    const cacheScopes = effectiveBrokerScopes(profile, callOptions?.scopes)
    const key = brokerCacheKey(alias, sessionID, cacheScopes)
    const startAliasGen = aliasGeneration.get(alias) ?? 0
    const existingKeyGen = keyGeneration.get(key) ?? 0
    const startKeyGen = callOptions?.forceRefresh === true ? existingKeyGen + 1 : existingKeyGen
    if (callOptions?.forceRefresh === true) {
      keyGeneration.set(key, startKeyGen)
      markInvalidated(key)
    }
    const aliasInvalidatedForKey = (keyAliasRefreshedGen.get(key) ?? 0) < startAliasGen
    const forceRefresh = callOptions?.forceRefresh === true || invalidated.has(key) || aliasInvalidatedForKey
    if (forceRefresh) {
      cache.delete(key)
    } else {
      const cached = cache.get(key)
      if (cached !== undefined && (cached.expiresAtMs === undefined || now() + REFRESH_MARGIN_MS < cached.expiresAtMs)) {
        return cached
      }
    }
    const isDynamic = profile.dynamic === true
    const endpoint = options.endpointFor?.(alias) ?? (isDynamic ? undefined : profile.brokerEndpoint)
    const orgId = options.orgIdFor?.(alias) ?? (isDynamic ? undefined : profile.brokerOrgId)
    const kind = options.kindFor?.(alias) ?? (isDynamic ? undefined : profile.brokerConnectorKind)
    // Track active calls per key so keyGeneration entries stay pinned until the last in-flight call settles.
    inFlight.set(key, (inFlight.get(key) ?? 0) + 1)
    try {
      const fresh = await resolveBrokerCredential(
        alias,
        profile,
        {
          ...(kind === undefined ? {} : { kind }),
          ...(orgId === undefined ? {} : { orgId }),
          ...(sessionID === undefined ? {} : { sessionID }),
          ...(scopes === undefined ? {} : { scopes }),
          ...(endpoint === undefined ? {} : { endpoint }),
          ...(options.env === undefined ? {} : { env: options.env }),
          ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
          ...(forceRefresh ? { forceRefresh: true } : {}),
          now,
        },
        signal,
      )
      const stillCurrent =
        !signal?.aborted && (aliasGeneration.get(alias) ?? 0) === startAliasGen && (keyGeneration.get(key) ?? 0) === startKeyGen
      if (stillCurrent) {
        invalidated.delete(key)
        // Record the epoch so both cacheable and non-cacheable credentials refresh once per session after
        // an alias-wide invalidation (LRU-bounded; an evicted session fails closed with one extra refresh).
        if (startAliasGen > 0) {
          keyAliasRefreshedGen.delete(key)
          keyAliasRefreshedGen.set(key, startAliasGen)
          if (keyAliasRefreshedGen.size > MAX_CACHED_KEYS) {
            const oldest = keyAliasRefreshedGen.keys().next().value
            if (oldest !== undefined) keyAliasRefreshedGen.delete(oldest)
          }
        }
        const ts = now()
        if (fresh.expiresAtMs !== undefined && ts + REFRESH_MARGIN_MS < fresh.expiresAtMs) {
          cache.delete(key)
          cache.set(key, fresh)
          pruneCache(ts)
        } else {
          cache.delete(key)
        }
      }
      return fresh
    } finally {
      const remaining = (inFlight.get(key) ?? 1) - 1
      if (remaining <= 0) {
        inFlight.delete(key)
        keyGeneration.delete(key)
      } else {
        inFlight.set(key, remaining)
      }
    }
  }
  return Object.assign(resolve, {
    invalidate(alias: string, sessionID?: string, scopes?: readonly string[]) {
      if (sessionID !== undefined && sessionID !== "") {
        const normalizedScopes = normalizeRequestedScopes(scopes)
        if (normalizedScopes !== undefined) {
          const key = brokerCacheKey(alias, sessionID, normalizedScopes)
          if (inFlight.has(key)) keyGeneration.set(key, (keyGeneration.get(key) ?? 0) + 1)
          cache.delete(key)
          markInvalidated(key)
          return
        }
        const prefix = brokerSessionPrefix(alias, sessionID)
        const matched = new Set<string>([brokerCacheKey(alias, sessionID, undefined)])
        for (const existing of cache.keys()) if (existing.startsWith(prefix)) matched.add(existing)
        for (const existing of inFlight.keys()) if (existing.startsWith(prefix)) matched.add(existing)
        for (const existing of invalidated) if (existing.startsWith(prefix)) matched.add(existing)
        for (const key of matched) {
          if (inFlight.has(key)) keyGeneration.set(key, (keyGeneration.get(key) ?? 0) + 1)
          cache.delete(key)
          markInvalidated(key)
        }
        return
      }
      aliasGeneration.set(alias, (aliasGeneration.get(alias) ?? 0) + 1)
      const prefix = brokerAliasPrefix(alias)
      for (const existing of [...cache.keys()]) {
        if (existing.startsWith(prefix)) cache.delete(existing)
      }
      for (const existing of [...invalidated]) {
        if (existing.startsWith(prefix)) invalidated.delete(existing)
      }
      for (const existing of [...keyAliasRefreshedGen.keys()]) {
        if (existing.startsWith(prefix)) keyAliasRefreshedGen.delete(existing)
      }
      for (const existing of [...keyGeneration.keys()]) {
        if (existing.startsWith(prefix) && !inFlight.has(existing)) keyGeneration.delete(existing)
      }
    },
  })
}
