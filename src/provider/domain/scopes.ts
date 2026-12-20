import { catalogue, commandOf } from "../catalogue.js"
import type { AccessLevel } from "./types.js"

/** Requested by every sign-in, so the signed-in identity is known. */
export const SCOPE_PREFIX = "https://www.googleapis.com/auth/"
export const IDENTITY_SCOPES: readonly string[] = ["openid", `${SCOPE_PREFIX}userinfo.email`, `${SCOPE_PREFIX}userinfo.profile`]

export interface ServiceScopes {
  readonly read: readonly string[]
  readonly write: readonly string[]
}

function unique(values: Iterable<string>): string[] {
  return [...new Set(values)]
}

let table: Readonly<Record<string, ServiceScopes>> | undefined

function build(): Readonly<Record<string, ServiceScopes>> {
  const catalog = catalogue()
  const entries: Record<string, ServiceScopes> = {}
  for (const service of catalog.services) {
    const read: string[] = []
    const write: string[] = []
    for (const command of catalog.commands) {
      if (command.service !== service) continue
      write.push(...command.scopes)
      if (command.category === "read") read.push(...command.scopes)
    }
    entries[service] = { read: unique(read), write: unique(write) }
  }
  return entries
}

/** The scopes the pinned gwscli recommends for each service and access level. */
export function ACCESS_SCOPES(): Readonly<Record<string, ServiceScopes>> {
  table ??= build()
  return table
}

export function serviceScopes(service: string): ServiceScopes {
  return ACCESS_SCOPES()[service] ?? { read: [], write: [] }
}

/** Short scope names become scope URLs: `gmail.readonly` → `https://www.googleapis.com/auth/gmail.readonly`. */
export function scopeUrl(value: string): string {
  const scope = value.trim()
  if (scope === "openid" || /^https:\/\/\S+$/i.test(scope)) return scope
  if (/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(scope)) return `${SCOPE_PREFIX}${scope}`
  throw new Error(`'${value}' is not an OAuth scope; use a scope URL or a short name such as gmail.readonly`)
}

/** Scope URLs without the common prefix, for display: `gmail.readonly`. */
export function shortScope(scope: string): string {
  return scope.startsWith(SCOPE_PREFIX) ? scope.slice(SCOPE_PREFIX.length) : scope
}

/** One service's access under an account's `access` setting; services a map omits are read. */
export function accessFor(access: AccessLevel | Readonly<Record<string, AccessLevel>>, service: string): AccessLevel {
  return typeof access === "string" ? access : (access[service] ?? "read")
}

/** Google accepts at most this many scopes in one authorization request. */
export const MAX_SCOPES = 64

/** The scopes one sign-in requests: each service's set for its access, the account's extra scopes, and identity scopes. */
export function requestedScopes(
  services: readonly string[],
  access: AccessLevel | Readonly<Record<string, AccessLevel>>,
  extra: readonly string[] = [],
): string[] {
  const scopes = unique([...services.flatMap((service) => serviceScopes(service)[accessFor(access, service)]), ...extra, ...IDENTITY_SCOPES])
  if (scopes.length > MAX_SCOPES) throw new Error(`a sign-in can request at most ${MAX_SCOPES} scopes; this one needs ${scopes.length}`)
  return scopes
}

/** The scopes a token response granted: Google's space-separated `scope` field. */
export function grantedScopes(value: unknown): string[] | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined
  return unique(value.trim().split(/\s+/))
}

/** The scopes that let one gwscli command run, as the pinned binary recommends. Empty when nothing is known. */
export function acceptedScopes(operation: string): readonly string[] {
  const command = commandOf(operation)
  if (!command) return []
  return command.scopes.length > 0 ? command.scopes : (command.allScopes ?? [])
}

/** True when the grant includes one of the accepted scopes (or nothing is required). */
export function grants(accepted: readonly string[], granted: readonly string[]): boolean {
  return accepted.length === 0 || accepted.some((scope) => granted.includes(scope))
}
