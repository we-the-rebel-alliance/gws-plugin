import {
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

const REFRESH_MARGIN_MS = 30_000

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)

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
async function resolveBrokerCredential(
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
    ...(options.sessionID === undefined || options.sessionID === "" ? {} : { sessionID: options.sessionID }),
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
  const grantedScopes = scopesReported ? [...result.value.grantedScopes!] : [...scopes]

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
    callOptions?: { readonly forceRefresh?: boolean; readonly sessionID?: string },
  ): Promise<BrokerCredential>
  invalidate(alias: string, sessionID?: string): void
}

function brokerCacheKey(alias: string, sessionID: string | undefined): string {
  return `${alias}\0${sessionID ?? ""}`
}

const MAX_TRACKED_KEYS = 512

function setBounded(map: Map<string, number>, key: string, value: number): void {
  map.delete(key)
  map.set(key, value)
  if (map.size > MAX_TRACKED_KEYS) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) map.delete(oldest)
  }
}

/** In-memory cache of short-lived broker credentials per `(alias, sessionID)`, bounded by `expiresAtMs - 30s`. */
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
  const keyAliasRefreshedGen = new Map<string, number>()
  const now = options.now ?? Date.now
  const resolve = async (
    alias: string,
    profile: AccountProfile,
    signal?: AbortSignal,
    callOptions?: { readonly forceRefresh?: boolean; readonly sessionID?: string },
  ): Promise<BrokerCredential> => {
    const sessionID = callOptions?.sessionID !== undefined && callOptions.sessionID !== "" ? callOptions.sessionID : undefined
    const key = brokerCacheKey(alias, sessionID)
    const startAliasGen = aliasGeneration.get(alias) ?? 0
    const existingKeyGen = keyGeneration.get(key) ?? 0
    const startKeyGen = callOptions?.forceRefresh === true ? existingKeyGen + 1 : existingKeyGen
    if (callOptions?.forceRefresh === true) {
      setBounded(keyGeneration, key, startKeyGen)
      invalidated.add(key)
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
    const endpoint = options.endpointFor?.(alias) ?? profile.brokerEndpoint
    const orgId = options.orgIdFor?.(alias) ?? profile.brokerOrgId
    const kind = options.kindFor?.(alias) ?? profile.brokerConnectorKind
    const fresh = await resolveBrokerCredential(
      alias,
      profile,
      {
        ...(kind === undefined ? {} : { kind }),
        ...(orgId === undefined ? {} : { orgId }),
        ...(sessionID === undefined ? {} : { sessionID }),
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
      // Record the epoch after a successful refresh so both cacheable and non-cacheable credentials
      // refresh once per session after an alias-wide invalidation rather than on every subsequent call.
      if (startAliasGen > 0) setBounded(keyAliasRefreshedGen, key, startAliasGen)
      if (fresh.expiresAtMs !== undefined && now() + REFRESH_MARGIN_MS < fresh.expiresAtMs) {
        cache.set(key, fresh)
      } else {
        cache.delete(key)
      }
    }
    return fresh
  }
  return Object.assign(resolve, {
    invalidate(alias: string, sessionID?: string) {
      if (sessionID !== undefined && sessionID !== "") {
        const key = brokerCacheKey(alias, sessionID)
        setBounded(keyGeneration, key, (keyGeneration.get(key) ?? 0) + 1)
        cache.delete(key)
        invalidated.add(key)
        return
      }
      aliasGeneration.set(alias, (aliasGeneration.get(alias) ?? 0) + 1)
      const prefix = `${alias}\0`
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
        if (existing.startsWith(prefix)) keyGeneration.delete(existing)
      }
    },
  })
}
