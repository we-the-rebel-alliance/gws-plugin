import { isAbsolute } from "node:path"
import * as z from "zod"
import { catalogue } from "../catalogue.js"
import { hasHostBroker } from "../auth/broker-detect.js"
import { GwsError } from "../errors.js"
import { ACCESS_VALUES } from "./access.js"
import { redirectProblem } from "./redirect.js"
import { scopeUrl } from "./scopes.js"
import type { AccountProfile, PluginConfig } from "./types.js"

const absolutePath = z.string().min(1).refine((value) => isAbsolute(value), { message: "must be an absolute path" })

const envVarName = z.string().regex(/^[A-Z_][A-Z0-9_]*$/, {
  message: "must be an environment variable name (values are resolved at runtime, never stored)",
})

/** A Google OAuth client ID and secret. */
export const CLIENT_ID_PATTERN = /^[A-Za-z0-9-]+\.apps\.googleusercontent\.com$/
export const CLIENT_SECRET_PATTERN = /^[A-Za-z0-9_-]+$/

export const ClientIdSchema = z.string().regex(CLIENT_ID_PATTERN, { message: "must be a Google OAuth client ID (…apps.googleusercontent.com)" })
export const ClientSecretSchema = z.string().regex(CLIENT_SECRET_PATTERN, { message: "must be a Google OAuth client secret" })

const secretField = "clientSecret"
const field = "client_secret"
export const DesktopClientSchema = z.strictObject({ clientId: ClientIdSchema, [secretField]: ClientSecretSchema })

export const ClientJsonSchema = z.union([
  z
    .object({ installed: z.object({ client_id: ClientIdSchema, [field]: ClientSecretSchema }) })
    .transform(({ installed }) => ({ clientId: installed.client_id, [secretField]: installed.client_secret })),
  z
    .object({ web: z.object({ client_id: ClientIdSchema, [field]: ClientSecretSchema, redirect_uris: z.array(z.string().min(1)).min(1) }) })
    .transform(({ web }) => ({ clientId: web.client_id, [secretField]: web.client_secret, redirectUris: web.redirect_uris })),
])

const OAuthClientSchema = z.union([DesktopClientSchema, ClientJsonSchema])
const accessLevel = z.enum(["read", "write"])
const enabledServices = z.array(z.string().min(1)).min(1)
const domains = z.array(z.string().regex(/^[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+$/u, "must be a domain such as example.com")).min(1)

const brokerEndpoint = z
  .string()
  .min(1)
  .refine(
    (value) => {
      try {
        const url = new URL(value.trim())
        return (url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password && !value.includes("#")
      } catch {
        return false
      }
    },
    { message: "must be an http or https URL without credentials or fragment" },
  )

const brokerConnectorKind = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/, { message: "must be a lowercase connector kind such as gws" })
const brokerOrgId = z.string().trim().min(1, { message: "must be a non-empty organisation identifier" })

const oauthRedirectSchema = z.strictObject({
  redirectUri: z.string().min(1).optional(),
  callbackPort: z.number().int().min(1).max(65_535).optional(),
})

const OAUTH_REDIRECT_ENV = "GWS_OAUTH_REDIRECT_URI"
const OAUTH_PORT_ENV = "GWS_OAUTH_CALLBACK_PORT"

const accountProfile = z.preprocess(
  (value) => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return value
    const stripped = stripUndefinedKeys(value as Record<string, unknown>)
    return "mode" in stripped ? stripped : { ...stripped, mode: "interactive" }
  },
  z.discriminatedUnion("mode", [
    z.strictObject({
      mode: z.literal("interactive"),
      enabledServices: enabledServices.optional(),
      domains: domains.optional(),
      access: z.union([accessLevel, z.record(z.string().min(1), accessLevel)]).optional(),
      scopes: z.array(z.string().min(1)).optional(),
      oauthClient: OAuthClientSchema.optional(),
      redirectUri: z.string().min(1).optional(),
      callbackPort: z.number().int().min(1).max(65_535).optional(),
      oauth: oauthRedirectSchema.optional(),
    }),
    z.strictObject({
      mode: z.literal("access_token"),
      enabledServices: enabledServices.optional(),
      domains: domains.optional(),
      tokenEnv: envVarName,
    }),
    z.strictObject({
      mode: z.literal("broker"),
      enabledServices: enabledServices.optional(),
      domains: domains.optional(),
      access: z.union([accessLevel, z.record(z.string().min(1), accessLevel)]).optional(),
      scopes: z.array(z.string().min(1)).optional(),
      broker: z
        .strictObject({
          endpoint: brokerEndpoint.optional(),
          orgId: brokerOrgId.optional(),
          connectorKind: brokerConnectorKind.optional(),
        })
        .optional(),
    }),
    z.strictObject({
      mode: z.literal("service_account"),
      enabledServices: enabledServices.optional(),
      domains: domains.optional(),
      access: z.union([accessLevel, z.record(z.string().min(1), accessLevel)]).optional(),
      scopes: z.array(z.string().min(1)).optional(),
      credentialsFileEnv: envVarName,
      subject: z.string().email("must be the Workspace user email to impersonate"),
    }),
  ]),
)

const policyRule = z.strictObject({
  id: z.string().min(1),
  effect: z.literal("deny"),
  categories: z.array(z.enum(["read", "write", "send", "share", "delete", "export"])).optional(),
  accounts: z.array(z.string()).optional(),
  services: z.array(z.string()).optional(),
  operations: z.array(z.string()).optional(),
  allowedRecipientDomains: z.array(z.string()).optional(),
  allowedRecipients: z.array(z.string()).optional(),
  deniedRecipientDomains: z.array(z.string()).optional(),
  allowExternalRecipients: z.boolean().optional(),
  allowPublicSharing: z.boolean().optional(),
  allowedReadRoots: z.array(absolutePath).optional(),
  allowedWriteRoots: z.array(absolutePath).optional(),
})

const alias = z.string().regex(/^[a-z][a-z0-9]{0,31}$/, {
  message: "must be an account alias: lowercase letters and digits, starting with a letter, at most 32 characters",
})

const configSchema = z.strictObject({
  accounts: z.record(alias, accountProfile).optional(),
  services: z.array(z.string().min(1)).min(1).optional(),
  oauthClient: OAuthClientSchema.optional(),
  redirectUri: z.string().min(1).optional(),
  callbackPort: z.number().int().min(1).max(65_535).optional(),
  oauth: oauthRedirectSchema.optional(),
  connectorTokenEndpoint: brokerEndpoint.optional(),
  policy: z
    .strictObject({
      rules: z.array(policyRule).optional(),
    })
    .optional(),
  execution: z
    .strictObject({
      timeoutMs: z.number().int().positive().optional(),
      maxStdoutBytes: z.number().int().positive().optional(),
      maxStderrBytes: z.number().int().positive().optional(),
      maxInlineBytes: z.number().int().positive().optional(),
      maxUploadBytes: z.number().int().positive().optional(),
      maxDownloadBytes: z.number().int().positive().optional(),
      allowedReadRoots: z.array(absolutePath).optional(),
      allowedWriteRoots: z.array(absolutePath).optional(),
    })
    .optional(),
  audit: z
    .strictObject({
      enabled: z.boolean().optional(),
      path: absolutePath.optional(),
    })
    .optional(),
  binary: z
    .strictObject({
      path: absolutePath.optional(),
    })
    .optional(),
  allowUntestedHost: z.boolean().optional(),
  access: z.enum(ACCESS_VALUES).optional(),
})

const DEFAULT_LIMITS = {
  maxStdoutBytes: 5 * 1024 * 1024,
  maxStderrBytes: 1 * 1024 * 1024,
  maxInlineBytes: 256 * 1024,
  maxUploadBytes: 25 * 1024 * 1024,
  maxDownloadBytes: 100 * 1024 * 1024,
} as const

function invalid(detail: string, next = "Fix the plugin options in opencode.json."): GwsError {
  return new GwsError("OPTIONS_INVALID", detail, { next })
}

interface RedirectScope {
  readonly path: string
  readonly subject: string
  readonly where: string
}

function resolveRedirectOptions(
  scope: RedirectScope,
  flat: { readonly redirectUri?: string | undefined; readonly callbackPort?: number | undefined },
  nested: { readonly redirectUri?: string | undefined; readonly callbackPort?: number | undefined } | undefined,
  env?: Readonly<Record<string, string | undefined>>,
): { readonly redirectUri?: string; readonly callbackPort?: number } {
  if (flat.redirectUri !== undefined && nested?.redirectUri !== undefined && flat.redirectUri.trim() !== nested.redirectUri.trim()) {
    throw invalid(`${scope.where} sets redirectUri and oauth.redirectUri to different URLs`, `Keep one of ${scope.path}.redirectUri or ${scope.path}.oauth.redirectUri, or set both to the same URL.`)
  }
  if (flat.callbackPort !== undefined && nested?.callbackPort !== undefined && flat.callbackPort !== nested.callbackPort) {
    throw invalid(`${scope.where} sets callbackPort and oauth.callbackPort to different ports`, `Keep one of ${scope.path}.callbackPort or ${scope.path}.oauth.callbackPort, or set both to the same port.`)
  }
  let redirectUri = nested?.redirectUri?.trim() ?? flat.redirectUri?.trim()
  let callbackPort = nested?.callbackPort ?? flat.callbackPort
  if (redirectUri !== undefined) {
    const problem = redirectProblem(redirectUri)
    if (problem) {
      throw invalid(
        `${scope.subject} ${problem}`,
        `Set ${scope.path}.redirectUri to the absolute URL Google redirects to, such as https://host.example/oauth/return, and ${scope.path}.callbackPort to the local port it reaches.`,
      )
    }
    if (callbackPort === undefined) {
      throw invalid(`${scope.subject} is set without callbackPort`, `Set ${scope.path}.callbackPort to the port the redirect reaches.`)
    }
  }
  if (redirectUri === undefined && callbackPort === undefined && env !== undefined) {
    const rawEnvUri = env[OAUTH_REDIRECT_ENV]?.trim()
    const rawEnvPort = env[OAUTH_PORT_ENV]?.trim()
    const envUri = rawEnvUri === "" ? undefined : rawEnvUri
    const envPortText = rawEnvPort === "" ? undefined : rawEnvPort
    if (envUri !== undefined || envPortText !== undefined) {
      const parsedPort = envPortText !== undefined && /^\d{1,5}$/u.test(envPortText) ? Number(envPortText) : undefined
      if (envUri === undefined || parsedPort === undefined || !Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65_535 || redirectProblem(envUri) !== undefined) {
        throw invalid(
          `${OAUTH_REDIRECT_ENV} and ${OAUTH_PORT_ENV} must both be set, to a valid https (or loopback http) URL and to a port from 1 to 65535`,
          `Fix or unset both ${OAUTH_REDIRECT_ENV} and ${OAUTH_PORT_ENV}.`,
        )
      }
      redirectUri = envUri
      callbackPort = parsedPort
    }
  }
  return { ...(redirectUri !== undefined ? { redirectUri } : {}), ...(callbackPort !== undefined ? { callbackPort } : {}) }
}

function defaultServices(): string[] {
  return [...catalogue().services]
}

function defaultAccounts(
  autoBroker: boolean,
  brokerEndpoint?: string,
): Record<string, { mode: "interactive" | "broker"; autoBroker?: true; brokerEndpoint?: string; enabledServices: string[]; access: "read" | "write"; scopes: string[] }> {
  if (autoBroker) {
    return {
      default: {
        mode: "broker",
        autoBroker: true,
        ...(brokerEndpoint === undefined ? {} : { brokerEndpoint }),
        enabledServices: defaultServices(),
        access: "read",
        scopes: [],
      },
    }
  }
  return { default: { mode: "interactive", enabledServices: defaultServices(), access: "write", scopes: [] } }
}

function stripUndefinedKeys(value: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value)) {
    if (entry !== undefined) {
      Object.defineProperty(out, key, { value: entry, enumerable: true, writable: true, configurable: true })
    }
  }
  return out
}

const INTERACTIVE_KEYS = ["mode", "oauthClient", "redirectUri", "callbackPort", "oauth", "broker"] as const

function shouldAutoBrokerAccount(rawProfile: unknown, hostHasBroker: boolean, pluginHasInteractiveConfig: boolean): boolean {
  if (!hostHasBroker || pluginHasInteractiveConfig) return false
  if (rawProfile === undefined) return true
  if (typeof rawProfile !== "object" || rawProfile === null || Array.isArray(rawProfile)) return false
  const record = rawProfile as Record<string, unknown>
  return !INTERACTIVE_KEYS.some((key) => Object.hasOwn(record, key) && record[key] !== undefined)
}

function checkServices(services: readonly string[], where: string): void {
  const known = new Set(catalogue().services)
  for (const service of services) {
    if (!known.has(service)) {
      throw invalid(`${where} names the unknown service '${service}'`, `Use one of: ${[...known].join(", ")}.`)
    }
  }
}

function checkScopes(scopes: readonly string[], where: string): string[] {
  return scopes.map((scope) => {
    try {
      return scopeUrl(scope)
    } catch (error) {
      throw invalid(`${where}: ${error instanceof Error ? error.message : String(error)}`, "Use a Google OAuth scope URL or a short name such as gmail.readonly.")
    }
  })
}

function profileFrom(
  raw: z.output<typeof accountProfile>,
  aliasName: string,
  topRedirect: { readonly redirectUri?: string; readonly callbackPort?: number },
  topBrokerEndpoint: string | undefined,
): AccountProfile {
  const services = raw.enabledServices ?? defaultServices()
  checkServices(services, `options.accounts.${aliasName}.enabledServices`)
  const rawAccess = "access" in raw ? raw.access : undefined
  const rawScopes = "scopes" in raw ? raw.scopes : undefined
  const accessSpecified = rawAccess !== undefined
  const access = rawAccess ?? "read"
  const scopes = checkScopes(rawScopes ?? [], `options.accounts.${aliasName}.scopes`)
  if (raw.mode === "interactive") {
    const ownRedirect = resolveRedirectOptions(
      { path: `options.accounts.${aliasName}`, subject: `The redirectUri of account '${aliasName}'`, where: `Account '${aliasName}'` },
      { redirectUri: raw.redirectUri, callbackPort: raw.callbackPort },
      raw.oauth,
    )
    return {
      mode: "interactive",
      enabledServices: services,
      ...(raw.domains === undefined ? {} : { domains: raw.domains }),
      access,
      ...(accessSpecified ? { accessSpecified: true } : {}),
      scopes,
      ...(raw.oauthClient === undefined ? {} : { oauthClient: raw.oauthClient }),
      ...(ownRedirect.redirectUri === undefined && ownRedirect.callbackPort === undefined
        ? topRedirect.redirectUri === undefined && topRedirect.callbackPort === undefined
          ? {}
          : { redirect: topRedirect }
        : { redirect: ownRedirect }),
    }
  }
  if (raw.mode === "access_token") {
    return { mode: "access_token", enabledServices: services, ...(raw.domains === undefined ? {} : { domains: raw.domains }), access, scopes, tokenEnv: raw.tokenEnv }
  }
  if (raw.mode === "service_account") {
    return {
      mode: "service_account",
      enabledServices: services,
      ...(raw.domains === undefined ? {} : { domains: raw.domains }),
      access,
      ...(accessSpecified ? { accessSpecified: true } : {}),
      scopes,
      credentialsFileEnv: raw.credentialsFileEnv,
      subject: raw.subject,
    }
  }
  return {
    mode: "broker",
    enabledServices: services,
    ...(raw.domains === undefined ? {} : { domains: raw.domains }),
    access,
    ...(accessSpecified ? { accessSpecified: true } : {}),
    scopes,
    ...(raw.broker?.endpoint !== undefined
      ? { brokerEndpoint: raw.broker.endpoint }
      : topBrokerEndpoint !== undefined
        ? { brokerEndpoint: topBrokerEndpoint }
        : {}),
    ...(raw.broker?.orgId === undefined ? {} : { brokerOrgId: raw.broker.orgId }),
    ...(raw.broker?.connectorKind === undefined ? {} : { brokerConnectorKind: raw.broker.connectorKind }),
  }
}

export function resolveDynamicProfile(
  aliasName: string,
  rawProfile: unknown,
  config: Pick<PluginConfig, "redirect" | "connectorTokenEndpoint" | "oauthClient">,
  env: Readonly<Record<string, string | undefined>> = process.env,
): AccountProfile {
  const checkedAlias = alias.safeParse(aliasName)
  if (!checkedAlias.success) {
    throw new GwsError("ACCOUNT_INVALID", `account alias '${aliasName}': ${checkedAlias.error.issues[0]?.message ?? "invalid alias"}`, {
      next: "Use a lowercase letter followed by up to 31 lowercase letters or digits.",
    })
  }
  const hasEnvRedirect =
    (env[OAUTH_REDIRECT_ENV]?.trim() ?? "") !== "" ||
    (env[OAUTH_PORT_ENV]?.trim() ?? "") !== ""
  const pluginHasInteractiveConfig =
    config.oauthClient !== undefined ||
    config.redirect.redirectUri !== undefined ||
    config.redirect.callbackPort !== undefined ||
    hasEnvRedirect
  const autoBroker = shouldAutoBrokerAccount(rawProfile, hasHostBroker(config.connectorTokenEndpoint, env), pluginHasInteractiveConfig)
  const effectiveRaw =
    autoBroker && rawProfile !== null && typeof rawProfile === "object" && !Array.isArray(rawProfile)
      ? { ...stripUndefinedKeys(rawProfile as Record<string, unknown>), mode: "broker" as const }
      : autoBroker
        ? { mode: "broker" as const }
        : rawProfile === undefined
          ? {}
          : rawProfile
  const parsed = accountProfile.safeParse(effectiveRaw)
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => `${issue.path.join(".") || "profile"}: ${issue.message}`).join("; ")
    throw new GwsError("ACCOUNT_INVALID", `The account profile for '${aliasName}' is not valid (${issues})`, {
      next: "Fix the account profile and call accounts_add again.",
    })
  }
  try {
    const profile = profileFrom(parsed.data, aliasName, config.redirect, config.connectorTokenEndpoint)
    return autoBroker ? { ...profile, autoBroker: true } : profile
  } catch (error) {
    if (error instanceof GwsError && error.code === "OPTIONS_INVALID") {
      throw new GwsError("ACCOUNT_INVALID", error.detail, { next: error.next })
    }
    throw error
  }
}

export function loadConfig(raw: unknown, env: Readonly<Record<string, string | undefined>> = process.env): PluginConfig {
  const result = configSchema.safeParse(raw ?? {})
  if (!result.success) {
    const issues = result.error.issues.map((issue) => `${issue.path.join(".") || "options"}: ${issue.message}`).join("; ")
    throw invalid(`The plugin options are not valid (${issues})`)
  }
  const parsed = result.data
  const topRedirect = resolveRedirectOptions(
    { path: "options", subject: "The redirectUri option", where: "The options object" },
    { redirectUri: parsed.redirectUri, callbackPort: parsed.callbackPort },
    parsed.oauth,
    env,
  )
  const hostHasBroker = hasHostBroker(parsed.connectorTokenEndpoint, env)
  const pluginHasInteractiveConfig =
    parsed.oauthClient !== undefined ||
    topRedirect.redirectUri !== undefined ||
    topRedirect.callbackPort !== undefined
  const rawAccountsObj =
    raw !== null && typeof raw === "object" && !Array.isArray(raw) && Object.hasOwn(raw, "accounts") && typeof (raw as Record<string, unknown>)["accounts"] === "object" && (raw as Record<string, unknown>)["accounts"] !== null && !Array.isArray((raw as Record<string, unknown>)["accounts"])
      ? ((raw as Record<string, unknown>)["accounts"] as Record<string, unknown>)
      : undefined
  const accounts: Record<string, AccountProfile> = {}
  if (parsed.accounts === undefined) {
    const autoDefault = shouldAutoBrokerAccount(undefined, hostHasBroker, pluginHasInteractiveConfig)
    for (const [aliasName, profile] of Object.entries(defaultAccounts(autoDefault, parsed.connectorTokenEndpoint))) {
      accounts[aliasName] = profile
    }
  } else {
    for (const [aliasName, rawProfile] of Object.entries(parsed.accounts)) {
      const origProfile = rawAccountsObj !== undefined && Object.hasOwn(rawAccountsObj, aliasName) ? rawAccountsObj[aliasName] : undefined
      const autoBroker = shouldAutoBrokerAccount(origProfile, hostHasBroker, pluginHasInteractiveConfig)
      const effectiveProfile = autoBroker ? ({ ...stripUndefinedKeys(rawProfile as Record<string, unknown>), mode: "broker" } as z.output<typeof accountProfile>) : rawProfile
      const built = profileFrom(effectiveProfile, aliasName, topRedirect, parsed.connectorTokenEndpoint)
      accounts[aliasName] = autoBroker ? { ...built, autoBroker: true } : built
    }
  }
  if (parsed.services !== undefined) checkServices(parsed.services, "options.services")
  return {
    accounts,
    ...(parsed.services === undefined ? {} : { services: parsed.services }),
    ...(parsed.oauthClient === undefined ? {} : { oauthClient: parsed.oauthClient }),
    redirect: topRedirect,
    ...(parsed.connectorTokenEndpoint === undefined ? {} : { connectorTokenEndpoint: parsed.connectorTokenEndpoint }),
    binary: { ...(parsed.binary?.path === undefined ? {} : { path: parsed.binary.path }) },
    allowUntestedHost: parsed.allowUntestedHost ?? false,
    access: parsed.access ?? "all",
    policy: { rules: parsed.policy?.rules ?? [] },
    execution: {
      timeoutMs: parsed.execution?.timeoutMs ?? 120_000,
      maxStdoutBytes: parsed.execution?.maxStdoutBytes ?? DEFAULT_LIMITS.maxStdoutBytes,
      maxStderrBytes: parsed.execution?.maxStderrBytes ?? DEFAULT_LIMITS.maxStderrBytes,
      maxInlineBytes: parsed.execution?.maxInlineBytes ?? DEFAULT_LIMITS.maxInlineBytes,
      maxUploadBytes: parsed.execution?.maxUploadBytes ?? DEFAULT_LIMITS.maxUploadBytes,
      maxDownloadBytes: parsed.execution?.maxDownloadBytes ?? DEFAULT_LIMITS.maxDownloadBytes,
      allowedReadRoots: parsed.execution?.allowedReadRoots ?? [],
      allowedWriteRoots: parsed.execution?.allowedWriteRoots ?? [],
    },
    audit: {
      enabled: parsed.audit?.enabled ?? true,
      ...(parsed.audit?.path === undefined ? {} : { path: parsed.audit.path }),
    },
  }
}
