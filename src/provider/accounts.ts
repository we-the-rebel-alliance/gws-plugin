import { createHash, createSign } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { join } from "node:path"
import { redactReason } from "@we-the-rebel-alliance/plugin-contract/accounts"
import { accountSignInStatus, connectStep, type ConnectionView } from "./auth/status.js"
import { brokerEndpointFor, createBrokerCredentialCache, hasHostBroker } from "./auth/broker.js"
import { defaultAccess } from "./auth/form.js"
import { integrationNames } from "./auth/google.js"
import { statusShortfalls } from "./auth/shortfall.js"
import type { Audit } from "./audit.js"
import type { AuthState } from "./domain/auth-state.js"
import { IDENTITY_SCOPES, requestedScopes } from "./domain/scopes.js"
import type { AccountProfile, Category, PluginConfig, ProcessResult, Shortfall } from "./domain/types.js"
import { GwsError, cancelledError, markNothingWritten, throwIfCancelled } from "./errors.js"
import { buildChildEnv } from "./process/env.js"
import { stripAnsi } from "./process/hitl.js"
import { runProcess, type ApprovalHandler } from "./process/run.js"
import type { PluginPaths } from "./process/paths.js"

/** Progress milestones reported while a call runs. */
interface Progress {
  status: "resolving" | "running" | "parsing"
  operation: string
}

export interface CallContext {
  sessionId: string
  agentId: string
  signal?: AbortSignal
  progress?: (update: Progress) => void
  caller?: "rpc"
  readonly traceparent?: string
  readonly tracestate?: string
  readonly brokerScopes?: readonly string[]
  mayDownload?: () => Promise<void>
}

export interface AccountCredential {
  /** The access token; it exists only in the gwscli child environment. */
  access: string
  grantedScopes: readonly string[]
}

export interface RuntimeOptions {
  pluginVersion: string
  projectDirectory?: string
  paths?: PluginPaths
  integrationIds?: ReadonlyMap<string, string>
  tokenProvider?: (account: string, signal?: AbortSignal, options?: { readonly forceRefresh?: boolean; readonly sessionID?: string }) => Promise<AccountCredential | undefined>
  connection?: (account: string, signal?: AbortSignal, sessionID?: string) => Promise<ConnectionView>
  onAuthState?: (account: string, state: AuthState, signal?: AbortSignal) => void | Promise<void>
  approval?: ApprovalHandler
  env?: Readonly<Record<string, string | undefined>>
  fetchImpl?: typeof fetch
}

export interface AccountView {
  alias: string
  mode: AccountProfile["mode"]
  services: string[]
  connected: boolean
  needsAuth?: true
  brokerError?: true
  integrationID?: string
  access?: "read" | "write"
  grantedScopes?: string[]
  email?: string
  domain?: string
  nextStep?: string
  shortfalls?: Shortfall[]
}

export interface RuntimeStatus {
  auditDegraded: boolean
  version: string
  binary: { path: string; version: string; problem?: string }
  services: string[]
  accounts: AccountView[]
}

interface AccountsContext {
  readonly config: PluginConfig
  readonly options: RuntimeOptions
  readonly binary: string
  readonly version: string
  requireBinary(): string
  binaryFor(ctx: Pick<CallContext, "signal" | "mayDownload">, allowDownload?: boolean): Promise<string>
  readonly workDir: string
  readonly paths: PluginPaths
  readonly audit: Audit
  readonly signal: AbortSignal
  assertActive(signal?: AbortSignal): void
  wait<T>(start: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T>
  visibleServices(): ReadonlySet<string>
}

interface ServiceAccountToken {
  access: string
  expiresAtMs: number
  digest: string
}

const TOKEN_URL = "https://oauth2.googleapis.com/token"
const REFRESH_MARGIN_MS = 60_000

/** Parse and validate one service-account key JSON value. Never echoes the key. */
export function readServiceAccountKey(raw: string): { clientEmail: string; privateKey: string; tokenUri: string } {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new GwsError("AUTH_REQUIRED", "the service account credential is not valid JSON", { next: "Set the environment variable to a Google service-account key JSON file's contents." })
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new GwsError("AUTH_REQUIRED", "the service account credential is not a JSON object", { next: "Set the environment variable to a Google service-account key JSON file's contents." })
  }
  const record = parsed as Record<string, unknown>
  const clientEmail = record["client_email"]
  const privateKey = record["private_key"]
  const tokenUri = typeof record["token_uri"] === "string" && record["token_uri"] !== "" ? record["token_uri"] : TOKEN_URL
  if (typeof clientEmail !== "string" || !clientEmail.includes("@") || typeof privateKey !== "string" || !privateKey.includes("PRIVATE KEY")) {
    throw new GwsError("AUTH_REQUIRED", "the service account credential lacks client_email or private_key", { next: "Use a Google service-account key JSON with domain-wide delegation for the configured subject." })
  }
  return { clientEmail, privateKey, tokenUri }
}

/**
 * Mint a short-lived access token for a service account through domain-wide delegation. The signed assertion and token
 * stay in memory only; nothing is written to disk.
 */
export async function mintServiceAccountToken(input: {
  keyJson: string
  subject: string
  scopes: readonly string[]
  alias: string
  signal?: AbortSignal
  fetchImpl?: typeof fetch
  now?: () => number
}): Promise<{ access: string; expiresAtMs: number; digest: string }> {
  const key = readServiceAccountKey(input.keyJson)
  const nowMs = (input.now ?? Date.now)()
  const now = Math.floor(nowMs / 1000)
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url")
  const claims = Buffer.from(
    JSON.stringify({
      iss: key.clientEmail,
      sub: input.subject,
      scope: input.scopes.join(" "),
      aud: key.tokenUri,
      iat: now,
      exp: now + 3600,
    }),
  ).toString("base64url")
  let signature: string
  try {
    const signer = createSign("RSA-SHA256")
    signer.update(`${header}.${claims}`)
    signer.end()
    signature = signer.sign(key.privateKey, "base64url")
  } catch {
    throw new GwsError("AUTH_REQUIRED", "the service account private key could not sign a token request", { next: "Replace the service-account key in the configured environment variable." })
  }
  const assertion = `${header}.${claims}.${signature}`
  if (input.signal?.aborted) throwIfCancelled(input.signal)
  let response: Response
  try {
    response = await (input.fetchImpl ?? fetch)(key.tokenUri, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }).toString(),
      redirect: "error",
      signal: input.signal ?? AbortSignal.timeout(20_000),
    })
  } catch {
    throw new GwsError("GWS_UNAVAILABLE", "the Google token endpoint could not be reached for the service account", { next: "Check this machine's network or proxy, then try again." })
  }
  let json: Record<string, unknown> = {}
  const text = await response.text().catch(() => "")
  try {
    const parsed: unknown = JSON.parse(text)
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) json = parsed as Record<string, unknown>
  } catch {
    /* handled below */
  }
  if (!response.ok) {
    const code = typeof json["error"] === "string" ? json["error"] : `HTTP ${response.status}`
    if (code === "invalid_grant" || code === "unauthorized_client") {
      throw new GwsError("AUTH_REQUIRED", `Google refused the service-account delegation (${code}) for '${input.alias}'`, {
        next: "Ask the Workspace administrator to authorise the service account's client ID for the configured scopes, and check the subject email.",
      })
    }
    throw new GwsError("GWS_UNAVAILABLE", `Google token endpoint refused the service-account request (${code})`, { next: "Check the service-account key, subject and enabled Workspace APIs, then try again." })
  }
  const access = typeof json["access_token"] === "string" ? json["access_token"] : ""
  if (access === "") throw new GwsError("GWS_UNAVAILABLE", "Google token endpoint returned no service-account access token", { next: "Try again; if it keeps failing, check the service-account setup." })
  const rawExpires = typeof json["expires_in"] === "number" ? json["expires_in"] : Number(json["expires_in"])
  const expiresIn = Number.isFinite(rawExpires) && rawExpires > 0 ? Math.floor(rawExpires) : 3600
  return {
    access,
    expiresAtMs: nowMs + expiresIn * 1000,
    digest: createHash("sha256").update(`${key.clientEmail}\0${input.subject}\0${input.scopes.join(" ")}\0${input.keyJson}`).digest("hex"),
  }
}

export class Accounts {
  private integrations: Map<string, string>
  private names: Map<string, string>
  private readonly serviceAccountTokens = new Map<string, ServiceAccountToken>()
  private readonly broker: ReturnType<typeof createBrokerCredentialCache>

  constructor(private readonly runtime: AccountsContext) {
    this.integrations = new Map(runtime.options.integrationIds ?? Object.keys(runtime.config.accounts).map((alias) => [alias, alias === "default" ? "gws" : `gws-${alias}`]))
    this.names = integrationNames(runtime.config.accounts)
    this.broker = createBrokerCredentialCache({
      endpointFor: (account) => brokerEndpointFor(runtime.config.accounts[account], runtime.config.connectorTokenEndpoint),
      ...(runtime.options.env === undefined ? {} : { env: runtime.options.env }),
      ...(runtime.options.fetchImpl === undefined ? {} : { fetch: runtime.options.fetchImpl }),
    })
  }

  /** Replace the live integration-id and display-name maps after dynamic account changes. */
  syncAccounts(accounts: Readonly<Record<string, AccountProfile>>, integrationIdsMap: ReadonlyMap<string, string>): void {
    this.integrations = new Map(integrationIdsMap)
    this.names = integrationNames(accounts)
  }

  private async brokerWithTimeout(
    account: string,
    profile: AccountProfile,
    signal: AbortSignal | undefined,
    sessionID: string | undefined,
    scopes?: readonly string[],
  ): Promise<{
    readonly cred: Awaited<ReturnType<Accounts["broker"]>>
    readonly timedOut: false
  } | {
    readonly timedOut: true
    readonly error: unknown
  }> {
    const timeoutController = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timeoutController.abort(new Error("broker status timeout"))
        reject(new Error("BROKER_TIMEOUT"))
      }, BROKER_STATUS_TIMEOUT_MS)
    })
    try {
      const cred = await this.runtime.wait(
        (settled) =>
          Promise.race([
            this.broker(account, profile, AbortSignal.any([settled, timeoutController.signal]), {
              ...(sessionID === undefined || sessionID === "" ? {} : { sessionID }),
              ...(scopes === undefined || scopes.length === 0 ? {} : { scopes }),
            }),
            timedOut,
          ]),
        signal,
      )
      return { cred, timedOut: false }
    } catch (error) {
      if (timeoutController.signal.aborted || (error instanceof Error && error.message === "BROKER_TIMEOUT")) {
        return { timedOut: true, error }
      }
      throw error
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  /** Resolve the provider-issued owner (`mailto:<email>`) for one account when available, without calling Google APIs. */
  async ownerOf(account: string, ctx: Pick<CallContext, "signal" | "sessionId" | "brokerScopes">): Promise<{ id: string; label: string } | undefined> {
    const profile = this.runtime.config.accounts[account]
    if (profile === undefined) return undefined
    const mailtoOwner = (raw: string | undefined): { id: string; label: string } | undefined => {
      const email = raw?.trim().toLowerCase()
      if (email === undefined || email === "" || email.length > 200 || /\s/u.test(email) || !email.includes("@")) return undefined
      return { id: `mailto:${email}`, label: email }
    }
    if (profile.mode === "interactive" && this.runtime.options.connection) {
      try {
        const connection = await this.runtime.wait((settled) => this.runtime.options.connection!(account, settled, ctx.sessionId), ctx.signal)
        return mailtoOwner(connection?.signIn?.email)
      } catch {
        this.runtime.assertActive(ctx.signal)
      }
      return undefined
    }
    if (profile.mode === "broker") {
      const endpoint = brokerEndpointFor(profile, this.runtime.config.connectorTokenEndpoint)
      if (!hasHostBroker(endpoint, this.env())) {
        if (!this.runtime.options.connection) return undefined
        try {
          const connection = await this.runtime.wait((settled) => this.runtime.options.connection!(account, settled, ctx.sessionId), ctx.signal)
          return mailtoOwner(connection?.signIn?.email)
        } catch {
          this.runtime.assertActive(ctx.signal)
        }
        return undefined
      }
      try {
        const ownerScopes =
          ctx.brokerScopes?.some((entry) => entry.trim() !== "")
            ? ctx.brokerScopes
            : IDENTITY_SCOPES
        const resolved = await this.brokerWithTimeout(account, profile, ctx.signal, ctx.sessionId === "" ? undefined : ctx.sessionId, ownerScopes)
        if (resolved.timedOut) return undefined
        return mailtoOwner(resolved.cred.email)
      } catch (error) {
        this.runtime.assertActive(ctx.signal)
        if (error instanceof Error && error.message.startsWith("RATE_LIMITED:")) throw error
      }
      return undefined
    }
    if (profile.mode === "service_account") {
      return mailtoOwner(profile.subject)
    }
    return undefined
  }

  private env(): Readonly<Record<string, string | undefined>> {
    return this.runtime.options.env ?? process.env
  }

  private integrationId(alias: string): string {
    return this.integrations.get(alias) ?? (alias === "default" ? "gws" : `gws-${alias}`)
  }

  private async binaryStatus(signal?: AbortSignal): Promise<{ path: string; version: string; problem?: string }> {
    const problem = await this.runtime.binaryFor({ signal }, false).then(
      () => undefined,
      (error: unknown) => (error instanceof Error ? error.message.split("\n", 1)[0] : String(error)),
    )
    return { path: this.runtime.binary, version: this.runtime.version, ...(problem === undefined ? {} : { problem }) }
  }

  async status(signal?: AbortSignal, sessionID?: string): Promise<RuntimeStatus> {
    this.runtime.assertActive(signal)
    const { config, options } = this.runtime
    const accounts = await Promise.all(
      Object.entries(config.accounts).map(async ([alias, profile]): Promise<AccountView> => {
        const integrationID = this.integrationId(alias)
        const base = { alias, mode: profile.mode, services: profile.enabledServices }
        if (profile.mode === "interactive") {
          let connection: ConnectionView | undefined
          if (options.connection) {
            try {
              connection = await this.runtime.wait((settled) => options.connection!(alias, settled, sessionID), signal)
            } catch {
              this.runtime.assertActive(signal)
            }
          }
          const signIn = accountSignInStatus({
            alias,
            name: this.names.get(alias) ?? "Google Workspace",
            integrationID,
            profile,
            ...(config.oauthClient === undefined ? {} : { pluginClient: config.oauthClient }),
            ...(connection === undefined ? {} : { connection }),
            env: this.env(),
          })
          const shortfalls = signIn.connected && signIn.grantedScopes !== undefined && signIn.grantedScopes.length > 0 ? statusShortfalls(profile, signIn.grantedScopes) : []
          const nextStep = syncAgenticClientHint(profile, signIn.nextStep)
          return {
            ...base,
            integrationID,
            connected: signIn.connected,
            ...(signIn.needsAuth ? { needsAuth: true as const } : {}),
            ...(signIn.access === undefined ? {} : { access: signIn.access }),
            ...(signIn.grantedScopes === undefined ? {} : { grantedScopes: signIn.grantedScopes }),
            ...(signIn.email === undefined ? {} : { email: signIn.email }),
            ...(signIn.domain === undefined ? {} : { domain: signIn.domain }),
            ...(nextStep === undefined ? {} : { nextStep }),
            ...(shortfalls.length === 0 ? {} : { shortfalls }),
          }
        }
        if (profile.mode === "broker") {
          const endpoint = brokerEndpointFor(profile, config.connectorTokenEndpoint)
          let connection: ConnectionView = { connected: false, needsAuth: false }
          let brokerError = false
          let scopesReported = true
          if (hasHostBroker(endpoint, this.env())) {
            try {
              const resolved = await this.brokerWithTimeout(alias, profile, signal, sessionID, IDENTITY_SCOPES)
              this.runtime.assertActive(signal)
              if (resolved.timedOut) {
                brokerError = true
                connection = {
                  connected: false,
                  needsAuth: false,
                  nextStep: "The host connector-token broker timed out after 5 seconds. Retry status in a moment.",
                }
              } else {
                const { cred } = resolved
                scopesReported = cred.scopesReported !== false
                connection = {
                  connected: true,
                  needsAuth: false,
                  signIn: {
                    access: defaultAccess(profile),
                    grantedScopes: [...cred.grantedScopes],
                    ...(cred.email === undefined ? {} : { email: cred.email }),
                    ...(cred.domain === undefined ? {} : { domain: cred.domain }),
                  },
                }
              }
            } catch (error) {
              this.runtime.assertActive(signal)
              const message = error instanceof Error ? error.message : ""
              const nextStep = extractNextStep(message)
              if (message.startsWith("AUTH_REQUIRED:")) {
                connection = { connected: false, needsAuth: true, ...(nextStep === undefined ? {} : { nextStep }) }
              } else if (message.startsWith("PERMISSION_DENIED:")) {
                brokerError = true
                connection = {
                  connected: false,
                  needsAuth: false,
                  nextStep: nextStep ?? "Ask your workspace administrator to allow Google Workspace access for this account, then retry status.",
                }
              } else if (message.startsWith("INPUT_INVALID:")) {
                brokerError = true
                connection = {
                  connected: false,
                  needsAuth: false,
                  nextStep:
                    extractInputInvalidStep(message) ??
                    nextStep ??
                    "Check the broker account configuration and requested scopes, then retry status.",
                }
              } else if (message.startsWith("RATE_LIMITED:")) {
                brokerError = true
                connection = {
                  connected: false,
                  needsAuth: false,
                  nextStep: nextStep ?? "Rate limit reached; wait for the limit window to reset and retry.",
                }
              } else {
                brokerError = true
                connection = {
                  connected: false,
                  needsAuth: false,
                  nextStep: "The host connector-token broker could not be reached. Retry status in a moment.",
                }
              }
            }
          }
          const signIn = accountSignInStatus({
            alias,
            name: this.names.get(alias) ?? "Google Workspace",
            integrationID,
            profile,
            connection,
            env: this.env(),
          })
          // Broker status requests only IDENTITY_SCOPES, so do not invent shortfalls against the full service set.
          const shortfalls: Shortfall[] = []
          const nextStep = signIn.connected ? undefined : signIn.nextStep
          return {
            ...base,
            integrationID,
            connected: signIn.connected,
            ...(signIn.needsAuth ? { needsAuth: true as const } : {}),
            ...(brokerError ? { brokerError: true as const } : {}),
            ...(signIn.access === undefined ? {} : { access: signIn.access }),
            ...(scopesReported && signIn.grantedScopes !== undefined ? { grantedScopes: signIn.grantedScopes } : {}),
            ...(signIn.email === undefined ? {} : { email: signIn.email }),
            ...(signIn.domain === undefined ? {} : { domain: signIn.domain }),
            ...(nextStep === undefined ? {} : { nextStep }),
            ...(shortfalls.length === 0 ? {} : { shortfalls }),
          }
        }
        const variable = profile.mode === "service_account" ? profile.credentialsFileEnv : profile.tokenEnv
        const connected = variable !== undefined && (this.env()[variable] ?? "") !== ""
        return {
          ...base,
          connected,
          access: typeof profile.access === "string" ? profile.access : "read",
          ...(connected ? {} : { nextStep: `Set ${variable ?? "the credentials variable"} and restart OpenCode.` }),
        }
      }),
    )
    return {
      auditDegraded: this.runtime.audit.degraded,
      version: options.pluginVersion,
      binary: await this.binaryStatus(signal),
      services: [...this.runtime.visibleServices()].sort(),
      accounts,
    }
  }

  async credential(account: string, profile: AccountProfile, ctx: CallContext, forceRefresh = false): Promise<AccountCredential> {
    if (profile.mode === "interactive" || profile.mode === "broker") {
      let credential: AccountCredential | undefined
      try {
        credential =
          profile.mode === "broker"
            ? await this.brokerCredential(account, profile, ctx, forceRefresh)
            : await this.runtime.wait(
                (settled) =>
                  (this.runtime.options.tokenProvider ?? (async () => undefined))(account, settled, {
                    ...(forceRefresh ? { forceRefresh: true } : {}),
                    ...(ctx.sessionId === "" ? {} : { sessionID: ctx.sessionId }),
                  }),
                ctx.signal,
              )
      } catch (error) {
        if (profile.mode === "broker" && error instanceof Error && error.message.startsWith("AUTH_REQUIRED:") && !hasHostBroker(brokerEndpointFor(profile, this.runtime.config.connectorTokenEndpoint), this.env())) {
          const integrationID = this.integrationId(account)
          throw new GwsError("AUTH_REQUIRED", `'${account}' is configured in broker mode and the host connector-token broker is unavailable`, {
            next: `Authorise Google Workspace for '${account}' in your workspace connector settings, or sign in through ${connectStep(this.names.get(account) ?? "Google Workspace", integrationID)}.`,
          })
        }
        throw error
      }
      if (credential === undefined) {
        if (profile.mode === "broker") {
          throw new GwsError("AUTH_REQUIRED", `'${account}' is not authorised in the host connector-token broker`, {
            next: `Authorise Google Workspace for '${account}' in your workspace connector settings, then try again.`,
          })
        }
        const integrationID = this.integrationId(account)
        throw new GwsError("AUTH_REQUIRED", `'${account}' has no active Google Workspace sign-in`, {
          next: `To sign in, ${connectStep(this.names.get(account) ?? "Google Workspace", integrationID)}.`,
        })
      }
      return credential
    }
    if (profile.mode === "access_token") {
      const variable = profile.tokenEnv
      const token = variable === undefined ? "" : (this.env()[variable] ?? "").trim()
      if (token === "") {
        throw new GwsError("AUTH_REQUIRED", `'${account}' reads its access token from ${variable ?? "an unset environment variable"}, which is empty`, {
          next: `Set ${variable ?? "tokenEnv"} to a Google OAuth access token with the scopes the workspace services need, then retry.`,
        })
      }
      return { access: token, grantedScopes: [] }
    }
    if (profile.mode === "service_account") {
      const variable = profile.credentialsFileEnv
      const keyJson = variable === undefined ? "" : (this.env()[variable] ?? "").trim()
      if (keyJson === "") {
        throw new GwsError("AUTH_REQUIRED", `'${account}' reads its service-account key from ${variable ?? "an unset environment variable"}, which is empty`, {
          next: `Set ${variable ?? "credentialsFileEnv"} to the service-account key JSON contents, then retry.`,
        })
      }
      const scopes = serviceAccountScopes(profile)
      const digest = createHash("sha256").update(`${profile.subject ?? ""}\0${scopes.join(" ")}\0${keyJson}`).digest("hex")
      const cached = this.serviceAccountTokens.get(account)
      const now = Date.now()
      if (cached !== undefined && cached.digest === digest && now + REFRESH_MARGIN_MS < cached.expiresAtMs) {
        return { access: cached.access, grantedScopes: scopes }
      }
      const minted = await mintServiceAccountToken({
        keyJson,
        subject: profile.subject ?? "",
        scopes,
        alias: account,
        ...(ctx.signal === undefined ? {} : { signal: ctx.signal }),
        ...(this.runtime.options.fetchImpl === undefined ? {} : { fetchImpl: this.runtime.options.fetchImpl }),
      })
      this.serviceAccountTokens.set(account, minted)
      return { access: minted.access, grantedScopes: scopes }
    }
    throw new GwsError("AUTH_REQUIRED", `'${account}' has an unsupported account mode`, { next: "Check the account options in opencode.json." })
  }

  /** Forget all in-memory tokens for one alias after revoke or disconnect. */
  forget(account: string): void {
    this.serviceAccountTokens.delete(account)
    this.broker.invalidate(account)
  }

  private async brokerCredential(account: string, profile: AccountProfile, ctx: CallContext, forceRefresh: boolean): Promise<AccountCredential> {
    const cred = await this.runtime.wait(
      (settled) =>
        this.broker(account, profile, settled, {
          ...(forceRefresh ? { forceRefresh: true } : {}),
          ...(ctx.sessionId === "" ? {} : { sessionID: ctx.sessionId }),
          ...(ctx.brokerScopes === undefined || ctx.brokerScopes.length === 0 ? {} : { scopes: ctx.brokerScopes }),
        }),
      ctx.signal,
    )
    return { access: cred.access, grantedScopes: cred.grantedScopes }
  }

  async run(
    argv: string[],
    account: string,
    operation: string,
    ctx: CallContext,
    options: { cwd?: string; retryable?: boolean; category?: Category; reference?: string } = {},
  ): Promise<ProcessResult> {
    const profile = this.runtime.config.accounts[account]
    if (!profile) throw new GwsError("ACCOUNT_UNKNOWN", `'${account}' is not configured`, { next: "Pass an alias status lists.", nothingWritten: true })
    throwIfCancelled(ctx.signal)
    let credential: AccountCredential
    try {
      credential = await this.credential(account, profile, ctx)
      this.runtime.assertActive(ctx.signal)
      await this.runtime.binaryFor({ signal: ctx.signal, ...(ctx.mayDownload === undefined ? {} : { mayDownload: ctx.mayDownload }) }, true)
      this.runtime.assertActive(ctx.signal)
    } catch (error) {
      // Credential and binary checks happen before the provider child starts, so nothing reached the service.
      throw markNothingWritten(error)
    }
    ctx.progress?.({ status: "running", operation })
    const runOnce = async (bearer: string): Promise<ProcessResult> => {
      const scratch = options.cwd ? undefined : await mkdtemp(join(this.runtime.workDir, "call-"))
      const cwd = options.cwd ?? scratch!
      const env = buildChildEnv(cwd, bearer, this.runtime.options.env ?? {})
      try {
        return await runProcess({
          binary: this.runtime.requireBinary(),
          argv,
          cwd,
          env,
          timeoutMs: this.runtime.config.execution.timeoutMs,
          maxStdoutBytes: this.runtime.config.execution.maxStdoutBytes,
          maxStderrBytes: this.runtime.config.execution.maxStderrBytes,
          ...(ctx.signal === undefined ? {} : { signal: ctx.signal }),
          ...(this.runtime.options.approval === undefined
            ? {}
            : {
                approval: (request, approvalOptions) =>
                  this.runtime.options.approval!(request, {
                    ...approvalOptions,
                    ...(ctx.sessionId === "" ? {} : { sessionID: ctx.sessionId }),
                  }),
              }),
          operation,
          account,
        })
      } finally {
        if (scratch) await rm(scratch, { recursive: true, force: true }).catch(() => undefined)
      }
    }
    let result: ProcessResult
    try {
      result = await runOnce(credential.access)
    } catch (error) {
      // Only a pre-spawn abort rejects here; a started process settles as cancelled for failure classification.
      throw markNothingWritten(error)
    }
    let failure = this.failureOf(result, operation, options)
    if (options.retryable !== true && profile.mode === "broker" && failure?.code === "AUTH_REQUIRED") this.broker.invalidate(account)
    if (options.retryable === true && profile.mode === "broker" && failure?.code === "AUTH_REQUIRED") {
      credential = await this.credential(account, profile, ctx, true)
      this.runtime.assertActive(ctx.signal)
      try {
        result = await runOnce(credential.access)
      } catch (error) {
        throw markNothingWritten(error)
      }
      failure = this.failureOf(result, operation, options)
    }
    if (profile.mode === "interactive") {
      if (failure?.code === "AUTH_REQUIRED") {
        await this.runtime.options.onAuthState?.(account, { status: "needs_auth", code: "AUTH_REQUIRED", message: failure.message }, ctx.signal)
      } else if (failure?.code === "AUTH_SCOPE_MISSING") {
        await this.runtime.options.onAuthState?.(account, { status: "needs_auth", code: "AUTH_SCOPE_MISSING", message: failure.message }, ctx.signal)
      } else if (result.exitCode === 0) {
        await this.runtime.options.onAuthState?.(account, { status: "ok" }, ctx.signal)
      }
    }
    if (failure) throw failure
    return result
  }

  private failureOf(result: ProcessResult, operation: string, options: { category?: Category; reference?: string } = {}): GwsError | undefined {
    if (result.approvalDenied) {
      return new GwsError("APPROVAL_DENIED", "Google Workspace approval was declined", {
        next: "Do not ask again, do not try another tool for the same change, and tell the person it was not done.",
        nothingWritten: true,
      })
    }
    if (options.category !== undefined && options.category !== "read") return this.writeFailureOf(result, operation, options.reference)
    if (result.cancelled === true) return cancelledError()
    if (result.timedOut) {
      return new GwsError("TIMEOUT", `gwscli did not finish within ${this.runtime.config.execution.timeoutMs} ms`, {
        next: "Narrow the request, or raise execution.timeoutMs in the plugin options.",
        nothingWritten: true,
      })
    }
    if (result.outputCapped) {
      return new GwsError("OUTPUT_LIMIT", "gwscli output crossed the configured output cap", {
        next: "Narrow the request with a smaller page size or a narrower search, or raise execution.maxStdoutBytes.",
        nothingWritten: true,
      })
    }
    if (result.exitCode === 0) return undefined
    const text = `${result.stderr.toString("utf8")}\n${result.stdout.toString("utf8")}`
    const failure = classifyFailure(text, operation, result)
    if (definitiveRefusalOf(result, failure, operation)) failure.nothingWritten = true
    return failure
  }

  /** A write whose process failed after start may already have reached Google, so never suggest repeating or narrowing. */
  private writeFailureOf(result: ProcessResult, operation: string, reference: string | undefined): GwsError | undefined {
    const plan = reference === undefined ? "" : ` (plan ${reference})`
    const next = `Reconcile the destination for ${operation} before any new plan. This plan is recorded; do not re-issue it automatically.`
    if (result.outputCapped) {
      return new GwsError("OUTPUT_LIMIT", `gwscli output crossed the configured output cap after dispatch; the operation may have succeeded${plan}`, {
        next,
        uncertain: true,
        ...(reference === undefined ? {} : { reference }),
      })
    }
    const recovery = reference === undefined ? "may have succeeded; reconcile destination, then plan" : `may have succeeded; plan ${reference}; reconcile destination, then plan`
    const uncertain = {
      next,
      omitActionPrefix: true,
      uncertain: true,
      ...(reference === undefined ? {} : { reference }),
    }
    if (result.cancelled === true) return new GwsError("CANCELLED", recovery, uncertain)
    if (result.timedOut) return new GwsError("TIMEOUT", recovery, uncertain)
    if (result.exitCode === 0) return undefined
    const text = `${result.stderr.toString("utf8")}\n${result.stdout.toString("utf8")}`
    const classified = classifyFailure(text, operation, result)
    if (definitiveRefusalOf(result, classified, operation)) {
      classified.nothingWritten = true
      return classified
    }
    return new GwsError("GWS_UNAVAILABLE", recovery, uncertain)
  }
}

function serviceAccountScopes(profile: AccountProfile): string[] {
  return requestedScopes(profile.enabledServices, profile.access, profile.scopes)
}

/** Add the agent-client requirement to a first sign-in hint without changing an already-specific remediation. */
function syncAgenticClientHint(profile: AccountProfile, nextStep: string | undefined): string | undefined {
  if (nextStep === undefined) return undefined
  if (profile.oauthClient === undefined) {
    return `${nextStep} Use a Desktop app client marked "Use this client for an AI-powered agent" in Google Auth Platform.`
  }
  return nextStep
}

const BROKER_STATUS_TIMEOUT_MS = 5_000
const NEXT_STEP_MAX_CHARS = 240

function findStringTerminator(value: string, start: number, allowBel: boolean): number {
  let j = start
  while (j < value.length) {
    const code = value.charCodeAt(j)
    if (allowBel && code === 0x07) return j + 1
    if (code === 0x9c) return j + 1
    if (code === 0x1b && value[j + 1] === "\\") return j + 2
    j += 1
  }
  return value.length
}

function skipCsiSequence(value: string, start: number): number {
  let j = start
  while (j < value.length) {
    const code = value.charCodeAt(j)
    if (code >= 0x40 && code <= 0x7e) return j + 1
    if (code < 0x20 || code > 0x3f) return j
    j += 1
  }
  return value.length
}

function stripTerminalEscapes(value: string): string {
  let out = ""
  let i = 0
  while (i < value.length) {
    const code = value.charCodeAt(i)
    if (code === 0x1b) {
      const next = value[i + 1]
      if (next === "[") {
        out += " "
        i = skipCsiSequence(value, i + 2)
        continue
      }
      if (next === "]" || next === "P" || next === "X" || next === "^" || next === "_") {
        out += " "
        i = findStringTerminator(value, i + 2, next === "]")
        continue
      }
      if (next !== undefined) {
        const nextCode = next.charCodeAt(0)
        if (nextCode >= 0x20 && nextCode <= 0x2f) {
          let j = i + 2
          while (j < value.length) {
            const c = value.charCodeAt(j)
            if (c >= 0x20 && c <= 0x2f) {
              j += 1
              continue
            }
            if (c >= 0x30 && c <= 0x7e) j += 1
            break
          }
          out += " "
          i = j
          continue
        }
        if (nextCode >= 0x30 && nextCode <= 0x7e) {
          out += " "
          i += 2
          continue
        }
      }
      out += " "
      i += 1
      continue
    }
    if (code === 0x9b) {
      out += " "
      i = skipCsiSequence(value, i + 1)
      continue
    }
    if (code === 0x9d || code === 0x90 || code === 0x98 || code === 0x9e || code === 0x9f) {
      out += " "
      i = findStringTerminator(value, i + 1, code === 0x9d)
      continue
    }
    out += value[i]
    i += 1
  }
  return out
}

function stripControlChars(value: string): string {
  let out = ""
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0
    const isBidiOrFormat =
      code === 0x00ad ||
      code === 0x061c ||
      code === 0x180e ||
      (code >= 0x200b && code <= 0x200f) ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2060 && code <= 0x2064) ||
      (code >= 0x2066 && code <= 0x2069) ||
      code === 0xfeff ||
      (code >= 0xfff9 && code <= 0xfffb) ||
      (code >= 0xe0000 && code <= 0xe007f)
    out += code <= 0x1f || (code >= 0x7f && code <= 0x9f) || isBidiOrFormat ? " " : ch
  }
  return out
}

/** Extract both redacted `what` detail and `next` hint from an `INPUT_INVALID:` broker error message. */
export function extractInputInvalidStep(message: string): string | undefined {
  const prefix = "INPUT_INVALID:"
  if (!message.startsWith(prefix)) return undefined
  const next = extractNextStep(message)
  const spacedMarker = " Next step: "
  const spacedIndex = message.lastIndexOf(spacedMarker)
  const fallbackIndex = message.lastIndexOf("Next step:")
  const markerIndex = spacedIndex !== -1 ? spacedIndex : fallbackIndex
  const rawWhat = markerIndex === -1 ? message.slice(prefix.length) : message.slice(prefix.length, markerIndex)
  const strippedWhat = stripControlChars(stripTerminalEscapes(rawWhat))
    .replace(/\s+/gu, " ")
    .trim()
    .replace(/[.\s]+$/u, "")
  if (strippedWhat === "") return next
  const cleanWhat = redactReason(strippedWhat).trim()
  if (cleanWhat === "") return next
  if (next === undefined) return cleanWhat
  if (next.includes(cleanWhat)) return next
  const nextPoints = Array.from(next)
  const maxWhatPoints = NEXT_STEP_MAX_CHARS - nextPoints.length - 2
  if (maxWhatPoints <= 0) return next
  const whatPoints = Array.from(cleanWhat)
  const boundedWhat = whatPoints.length > maxWhatPoints ? whatPoints.slice(0, maxWhatPoints).join("").trimEnd() : cleanWhat
  const separator = boundedWhat.endsWith(".") ? " " : ". "
  return `${boundedWhat}${separator}${next}`
}

/** Extract the broker's structured remediation sentence, stripped of control characters and bounded in length. */
export function extractNextStep(message: string): string | undefined {
  const spacedMarker = " Next step: "
  const spacedIndex = message.lastIndexOf(spacedMarker)
  const fallbackMarker = "Next step:"
  const raw =
    spacedIndex !== -1
      ? message.slice(spacedIndex + spacedMarker.length)
      : (() => {
          const index = message.lastIndexOf(fallbackMarker)
          return index === -1 ? "" : message.slice(index + fallbackMarker.length)
        })()
  const cleaned = stripControlChars(stripTerminalEscapes(raw)).replace(/\s+/gu, " ").trim()
  if (cleaned === "") return undefined
  const points = Array.from(cleaned)
  return points.length > NEXT_STEP_MAX_CHARS ? points.slice(0, NEXT_STEP_MAX_CHARS).join("").trimEnd() : cleaned
}

/** Classified provider refusals that confirm Google did not apply the change. */
const FAILURE_CONFIRMS_NO_WRITE = new Set([
  "APPROVAL_DENIED",
  "AUTH_REQUIRED",
  "AUTH_SCOPE_MISSING",
  "RATE_LIMITED",
  "API_DISABLED",
  "PERMISSION_DENIED",
  "GWS_VALIDATION_ERROR",
])

/** Authoritative pre-mutation HTTP refusal reasons accepted after a refusal status. */
const AUTHORITATIVE_HTTP_REASONS: Readonly<Record<string, ReadonlySet<string>>> = {
  "400": new Set(["", "bad request", "invalid_argument"]),
  "401": new Set(["", "unauthorized", "authentication_required", "invalid_token"]),
  "403": new Set(["", "forbidden", "permission_denied", "access_denied"]),
  "404": new Set(["", "not found", "not_found"]),
  "429": new Set(["", "too many requests", "resource_exhausted", "ratelimitexceeded", "userratelimitexceeded", "quota exceeded"]),
}

const AUTHORITATIVE_API_REFUSAL =
  /^(?:error:\s*)?(?:RESOURCE_EXHAUSTED|PERMISSION_DENIED|UNAUTHENTICATED|INVALID_ARGUMENT|NOT_FOUND|SERVICE_DISABLED|rateLimitExceeded|userRateLimitExceeded|insufficientPermissions|ACCESS_TOKEN_SCOPE_INSUFFICIENT)(?::\s*[A-Za-z0-9_.-]+)?$/i
const AUTHORITATIVE_ARGUMENT_REFUSAL =
  /^(?:error:\s*)?(?:unknown|invalid|missing|required)\s+(?:flag|flags|command|argument|option|field)(?::\s*[A-Za-z0-9_.:/-]+)?$/i

/** True only for a strict authoritative refusal line, not arbitrary text after a status or keyword. */
function authoritativeRefusalLine(line: string): boolean {
  const normalized = line.replace(/\s+/gu, " ").trim()
  const http = /^(?:error:\s*)?HTTP\s+(400|401|403|404|429)(?:\s*:\s*|\s+)?(.*)$/iu.exec(normalized)
  if (http !== null) {
    const status = http[1]!
    const reason = http[2]!.replace(/[.\s]+$/u, "").trim().toLowerCase()
    return AUTHORITATIVE_HTTP_REASONS[status]?.has(reason) === true
  }
  return AUTHORITATIVE_API_REFUSAL.test(normalized) || AUTHORITATIVE_ARGUMENT_REFUSAL.test(normalized)
}

/**
 * True only when the child exited cleanly, stdout carried no post-dispatch response at all, and every non-empty
 * stderr line is a strict authoritative pre-mutation refusal. Any stdout body, extra stderr text, missing or
 * ambiguous status evidence remains uncertain.
 */
function definitiveRefusalOf(result: ProcessResult, classified: GwsError, operation: string): boolean {
  if (result.exitCode === null || result.exitCode === 0 || result.signal !== null || result.timedOut || result.outputCapped || result.cancelled === true) return false
  if (!FAILURE_CONFIRMS_NO_WRITE.has(classified.code)) return false
  const stderr = result.stderr.toString("utf8")
  const stdout = result.stdout.toString("utf8")
  if (stdout.trim() !== "") return false
  const lines = stripAnsi(stderr)
    .split(/\r?\n/u)
    .map((line) => line.replace(/\s+/gu, " ").trim())
    .filter((line) => line !== "")
  if (lines.length === 0) return false
  if (!lines.every((line) => authoritativeRefusalLine(line))) return false
  const fromStderr = classifyFailure(stderr, operation, result)
  return fromStderr.code === classified.code
}

/** Map gwscli's stderr to the plugin's error codes without echoing raw command output. */
function classifyFailure(text: string, _operation: string, result?: Pick<ProcessResult, "exitCode">): GwsError {
  const clean = stripAnsi(text).replace(/\s+/gu, " ").trim()
  const exitCode = result?.exitCode
  const exitNote = exitCode == null ? "" : ` (exit ${exitCode})`
  if (/UserDeniedAction|DENY_ONCE|user denied|declined/i.test(clean)) {
    return new GwsError("APPROVAL_DENIED", "Google Workspace approval was declined", {
      next: "Do not ask again, do not try another tool for the same change, and tell the person it was not done.",
      nothingWritten: true,
    })
  }
  if (/AdminPolicyBlock|ACTION_BLOCKED|admin policy/i.test(clean)) {
    return new GwsError("PERMISSION_DENIED", "Google Workspace blocked this action by administrator policy", {
      next: "Do not work around it; tell the person which administrator policy blocked the action.",
    })
  }
  if (/no valid cached token|failed to obtain token|invalid authentication|\b401\b|UNAUTHORIZED|invalid_token|auth login/i.test(clean)) {
    return new GwsError("AUTH_REQUIRED", "Google rejected the access token for this account", {
      next: "Refresh or sign in again so the token is valid and includes the required scopes, then retry.",
    })
  }
  if (/insufficient authentication scopes|insufficientPermissions|insufficient scope|ACCESS_TOKEN_SCOPE_INSUFFICIENT/i.test(clean)) {
    return new GwsError("AUTH_SCOPE_MISSING", "the Google grant lacks a scope this command needs", {
      next: "Sign in again and approve the scope, or mint a token with the scopes gwscli --show-scopes names.",
    })
  }
  if (/RESOURCE_EXHAUSTED|rateLimitExceeded|userRateLimitExceeded|quota exceeded|\b429\b|Too Many Requests/i.test(clean)) {
    return new GwsError("RATE_LIMITED", "Google Workspace rate limit or quota was reached for this project or product", {
      next: "Wait for the quota window to reset, or review the project's Standard or Scaled Tier quota in Google Cloud console; retry with fewer requests.",
    })
  }
  if (/SERVICE_DISABLED|API has not been used|accessNotConfigured|service .* is currently unavailable/i.test(clean)) {
    return new GwsError("API_DISABLED", "the Google Cloud project has not enabled a required Workspace API or MCP service", {
      next: "Enable the product's API and its *mcp.googleapis.com service in Google Cloud, wait a minute, then retry.",
    })
  }
  if (/PERMISSION_DENIED|\b403\b|forbidden/i.test(clean)) {
    const httpNote = /\b403\b/.test(clean) ? " (HTTP 403)" : ""
    return new GwsError("PERMISSION_DENIED", `Google refused the action${httpNote}`, {
      next: "Check the account's access to the resource and any Workspace administrator policy; do not work around a denial.",
    })
  }
  if (/NOT_FOUND|\b404\b/i.test(clean)) {
    const httpNote = /\b404\b/.test(clean) ? " (HTTP 404)" : ""
    return new GwsError("GWS_VALIDATION_ERROR", `the requested resource was not found${httpNote}`, {
      next: "Check the ids and parameters with catalog and schema, then retry.",
    })
  }
  if ((/INVALID_ARGUMENT|\b400\b|\bflag\b|\b(?:unknown|invalid|missing|required)\s+(?:flag|flags|command|argument|option|field)\b/i.test(clean)) && exitCode != null && exitCode !== 0) {
    const detail = /\b400\b/.test(clean) ? " (HTTP 400)" : exitNote
    return new GwsError("GWS_VALIDATION_ERROR", `gwscli rejected the arguments${detail}`, {
      next: "Check the operation's flags with schema, fix input, then retry.",
    })
  }
  return new GwsError("GWS_UNAVAILABLE", `gwscli exited with an error${exitNote}`, {
    next: "Retry once; if it fails again, tell the person the command Google's gwscli reported failed.",
  })
}
