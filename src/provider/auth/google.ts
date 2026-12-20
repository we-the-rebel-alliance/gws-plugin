import { createHash, randomBytes, timingSafeEqual } from "node:crypto"
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import { accountLabel, accountName, signInPage } from "@we-the-rebel-alliance/plugin-contract/accounts"
import { checkClientRedirect, isLoopback, resolveRedirect, type Redirect } from "../domain/redirect.js"
import { grantedScopes } from "../domain/scopes.js"
import type { AccessLevel } from "../domain/types.js"
import type { ClientChoice } from "./client.js"
import { renewableSignIn, signInClient, signInMetadata } from "./credential.js"
import { idTokenIdentity, type IdTokenExpectation, type SignInIdentity } from "./identity.js"

/**
 * Google OAuth for the Workspace integration.
 *
 * The browser flow uses PKCE (S256) and a random state, with a Desktop
 * OAuth client and a loopback redirect to 127.0.0.1 on a random port, or
 * with the redirect and callback port a host supplies (domain/redirect.ts),
 * for which a Web application client works too. The module writes no file:
 * tokens, the client, and the granted scopes go into the OpenCode
 * credential it returns.
 */

export const GOOGLE_AUTHORIZE_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth"
const GOOGLE_TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token"
export const GOOGLE_REVOKE_ENDPOINT = "https://oauth2.googleapis.com/revoke"
export const GOOGLE_METHOD_ID = "google"
const DEFAULT_AUTH_TIMEOUT_MS = 10 * 60 * 1000
/** Finish with the plugin's own error before OpenCode's 30-second renewal deadline. */
const TOKEN_REQUEST_TIMEOUT_MS = 20_000

/**
 * Structural twin of the host's `Credential.OAuth`. Declared here so this
 * module stays host-agnostic; `src/host/integrations.ts` adapts it.
 */
export interface OAuthCredential {
  type: "oauth"
  methodID: string
  refresh: string
  access: string
  expires: number
  metadata?: Record<string, unknown>
}

export interface GoogleAuthOptions {
  authorizeEndpoint?: string
  tokenEndpoint?: string
  revokeEndpoint?: string
  timeoutMs?: number
  fetch?: typeof globalThis.fetch
  now?: () => number
}

interface GoogleAuthorizeInput {
  alias: string
  client: ClientChoice
  access: AccessLevel
  /** Every scope to request, identity scopes included. */
  scopes: readonly string[]
  /** The host-supplied redirect; loopback on a random port when absent. */
  redirect?: Redirect
  options?: GoogleAuthOptions
}

export interface GoogleOAuthAuthorization {
  url: string
  instructions: string
  expiresAt: number
  mode: "auto"
  callback: Promise<OAuthCredential>
  submit: (redirect: string) => Promise<void>
  cancel: () => Promise<void>
}

interface GoogleRefreshInput {
  alias: string
  /** The integration's name in /connect. */
  name: string
  credential: OAuthCredential
  options?: GoogleAuthOptions
}

interface Pkce {
  verifier: string
  challenge: string
}

export function createPkce(): Pkce {
  const verifier = randomBytes(32).toString("base64url")
  return {
    verifier,
    challenge: createHash("sha256").update(verifier).digest("base64url"),
  }
}

function createOAuthState(): string {
  return randomBytes(32).toString("base64url")
}

/** The plugin's one name, from which every integration id derives (contract §3). */
const PLUGIN = "gws"

export function integrationIdFor(alias: string): string {
  return accountName(PLUGIN, alias)
}

/** The name /connect shows: the plugin's title, and the alias when it has one. */
export function integrationNames(accounts: Readonly<Record<string, { readonly mode: string }>>): Map<string, string> {
  return new Map(Object.keys(accounts).map((alias) => [alias, accountLabel("Google Workspace", alias)]))
}

/** One integration id per configured account, named by the contract's one rule. */
export function integrationIds(accounts: Record<string, unknown>): Map<string, string> {
  return new Map(Object.keys(accounts).map((alias) => [alias, accountName(PLUGIN, alias)]))
}

interface BuildAuthorizeUrlInput {
  clientId: string
  redirectUri: string
  scopes: readonly string[]
  state: string
  codeChallenge: string
  authorizeEndpoint?: string
}

export function buildAuthorizeUrl(input: BuildAuthorizeUrlInput): string {
  const url = new URL(input.authorizeEndpoint ?? GOOGLE_AUTHORIZE_ENDPOINT)
  url.searchParams.set("response_type", "code")
  url.searchParams.set("client_id", input.clientId)
  url.searchParams.set("redirect_uri", input.redirectUri)
  url.searchParams.set("scope", input.scopes.join(" "))
  url.searchParams.set("state", input.state)
  url.searchParams.set("code_challenge", input.codeChallenge)
  url.searchParams.set("code_challenge_method", "S256")
  url.searchParams.set("access_type", "offline")
  url.searchParams.set("prompt", "consent")
  return url.toString()
}

/** What redirect_uri_mismatch from Google means for this sign-in's redirect. */
function mismatchHint(redirectUri: string, fixed: boolean): string {
  if (!fixed) return "If Google shows redirect_uri_mismatch, the client is not a Desktop app."
  if (isLoopback(redirectUri)) {
    return `If Google shows redirect_uri_mismatch, use a Desktop app client, or a Web application client that lists ${redirectUri} exactly.`
  }
  return `If Google shows redirect_uri_mismatch, the Web application client does not list ${redirectUri} exactly as an authorised redirect URI; Google matches it character for character.`
}

/** What OpenCode shows next to the sign-in URL: the account, the access level, every scope, and the redirect hint. */
function signInInstructions(alias: string, access: AccessLevel, scopes: readonly string[], hint: string): string {
  return [
    `Sign in to Google Workspace (${alias}) with ${access === "write" ? "read and write" : "read-only"} access.`,
    `Google will ask you to approve exactly these scopes: ${scopes.join(", ")}.`,
    hint,
  ].join(" ")
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

interface TokenSet {
  access: string
  refresh?: string
  expiresIn: number
  /** The granted scopes, when the response lists them. */
  scopes?: string[]
  /** The signed-in account, when the response has an id_token that names it. */
  identity?: SignInIdentity
}

function tokenError(status: number, json: Record<string, unknown>, secrets: readonly string[]): Error {
  const code = typeof json["error"] === "string" ? json["error"] : ""
  const description = typeof json["error_description"] === "string" ? json["error_description"] : ""
  let message = `Google token endpoint rejected the request (HTTP ${status})`
  if (code) message += `: ${code}`
  if (description && description !== code) message += ` (${description})`
  message = scrubSecrets(message, secrets)
  return new Error(message)
}

function scrubSecrets(text: string, secrets: readonly string[]): string {
  let out = text
  for (const secret of secrets) {
    if (secret) out = out.split(secret).join("[redacted]")
  }
  return out
    .replace(/[A-Za-z0-9_-]{32,}/g, "[redacted]")
    .replace(/[\r\n\t]+/g, " ")
    .slice(0, 300)
}

async function postToken(
  endpoint: string,
  body: URLSearchParams,
  fetchImpl: typeof globalThis.fetch,
  secrets: readonly string[],
  expected: IdTokenExpectation,
): Promise<TokenSet> {
  let response: Response
  try {
    response = await fetchImpl(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: body.toString(),
      redirect: "error",
      signal: AbortSignal.timeout(TOKEN_REQUEST_TIMEOUT_MS),
    })
  } catch {
    throw new Error("Google token request failed: could not reach the token endpoint.")
  }

  let text = ""
  try {
    text = await response.text()
  } catch {
    /* an error response body is optional */
  }
  let json: Record<string, unknown> = {}
  if (text.trim()) {
    try {
      const parsed: unknown = JSON.parse(text)
      if (isRecord(parsed)) json = parsed
    } catch {
      if (response.ok) throw new Error("Google token endpoint returned an invalid response.")
    }
  }
  if (!response.ok) throw tokenError(response.status, json, secrets)

  const access = typeof json["access_token"] === "string" ? json["access_token"] : ""
  if (!access) throw new Error("Google token endpoint returned no access token.")
  const refresh = typeof json["refresh_token"] === "string" && json["refresh_token"] ? json["refresh_token"] : undefined
  const rawExpires = typeof json["expires_in"] === "number" ? json["expires_in"] : Number(json["expires_in"])
  const expiresIn = Number.isFinite(rawExpires) && rawExpires > 0 ? Math.floor(rawExpires) : 3600
  const identity = idTokenIdentity(json["id_token"], expected)
  return { access, refresh, expiresIn, scopes: grantedScopes(json["scope"]), ...(identity ? { identity } : {}) }
}

function stateMatches(actual: string, expected: string): boolean {
  const left = Buffer.from(actual)
  const right = Buffer.from(expected)
  return left.length === right.length && timingSafeEqual(left, right)
}

async function listenOnLoopback(server: Server, port: number): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const onError = (): void => {
      server.off("listening", onListening)
      reject(
        new Error(
          port
            ? `Google sign-in could not listen on 127.0.0.1:${port}; another program may be using callbackPort ${port}.`
            : "Google sign-in could not start a local callback server.",
        ),
      )
    }
    const onListening = (): void => {
      server.off("error", onError)
      const address = server.address()
      if (!address || typeof address === "string") {
        reject(new Error("Google sign-in could not determine the local callback port."))
        return
      }
      resolve(address.port)
    }
    server.once("error", onError)
    server.once("listening", onListening)
    server.listen(port, "127.0.0.1")
  })
}

async function closeServer(server: Server): Promise<void> {
  if (!server.listening) return
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      server.closeAllConnections?.()
      resolve()
    }, 500)
    timer.unref?.()
    server.close(() => {
      clearTimeout(timer)
      resolve()
    })
  })
}

/** Keep the local receiver neutral. The app supplies its own identity in its connection UI. */
function respond(response: ServerResponse, status: number, title: string, body: string): void {
  if (response.writableEnded) return
  response.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "Connection": "close",
    // The page is self-contained: inline style, no request and no script.
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
  })
  response.end(signInPage({ title, body }))
}

/**
 * The one listener on an explicit fixed `callbackPort`, keyed by port and not by account or alias.
 *
 * The OS allows exactly one process-wide listener on a port, and the port is a deployment's shared resource: two
 * accounts can be configured with the same `callbackPort`, and two sign-ins can be started on it. Keying by port is
 * what makes that safe. A later attempt on the same port cancels the earlier attempt (its `cancel` runs, closing that
 * listener and rejecting its callback with "cancelled") before it binds, so the second listen can never fail with
 * `EADDRINUSE`, and the last attempt started is the one that can complete. An attempt whose entry has been replaced
 * never removes the newer entry when it finishes.
 */
const fixedPortListeners = new Map<number, () => Promise<void>>()
const fixedPortQueue = new Map<number, Promise<void>>()

async function withFixedPortLock<T>(port: number, fn: () => Promise<T>): Promise<T> {
  const previous = fixedPortQueue.get(port) ?? Promise.resolve()
  let release!: () => void
  const current = new Promise<void>((resolve) => {
    release = resolve
  })
  const tail = previous.then(() => current, () => current)
  fixedPortQueue.set(port, tail)
  try {
    await previous.catch(() => {})
    return await fn()
  } finally {
    release()
    if (fixedPortQueue.get(port) === tail) fixedPortQueue.delete(port)
  }
}

export async function authorizeGoogle(input: GoogleAuthorizeInput): Promise<GoogleOAuthAuthorization> {
  const options = input.options ?? {}
  const { client } = input.client
  const redirect = input.redirect ?? resolveRedirect({})
  // Before anything listens or the browser opens: a redirect Google would refuse for this client.
  checkClientRedirect(client, redirect.uri || undefined)
  const fixedPort = redirect.port > 0 ? redirect.port : undefined
  const scopes = [...input.scopes]
  const pkce = createPkce()
  const state = createOAuthState()
  const timeoutMs = options.timeoutMs ?? DEFAULT_AUTH_TIMEOUT_MS
  const now = options.now ?? Date.now
  const fetchImpl = options.fetch ?? globalThis.fetch
  const tokenEndpoint = options.tokenEndpoint ?? GOOGLE_TOKEN_ENDPOINT
  const authorizeEndpoint = options.authorizeEndpoint ?? GOOGLE_AUTHORIZE_ENDPOINT

  let resolveCallback!: (credential: OAuthCredential) => void
  let rejectCallback!: (error: Error) => void
  const callback = new Promise<OAuthCredential>((resolve, reject) => {
    resolveCallback = resolve
    rejectCallback = reject
  })
  // The host may abandon an attempt without awaiting the callback. Mark the
  // rejection as handled so an abandoned attempt cannot crash the process.
  void callback.catch(() => {})

  let finishPromise: Promise<void> | undefined
  let processing = false
  let timer: NodeJS.Timeout | undefined
  let redirectUri = redirect.uri

  const finish = (error?: Error, credential?: OAuthCredential): Promise<void> => {
    if (finishPromise !== undefined) return finishPromise
    finishPromise = (async () => {
      if (fixedPort !== undefined && fixedPortListeners.get(fixedPort) === cancel) {
        fixedPortListeners.delete(fixedPort)
      }
      if (timer) clearTimeout(timer)
      await closeServer(server)
      if (error) rejectCallback(error)
      else if (credential) resolveCallback(credential)
      else rejectCallback(new Error("Google sign-in failed: no credential was produced."))
    })()
    return finishPromise
  }

  const cancel = (): Promise<void> => finish(new Error("Google sign-in was cancelled. Start the sign-in again."))

  const exchangeAndFinish = async (code: string): Promise<OAuthCredential> => {
    const body = new URLSearchParams({
      grant_type: "authorization_code",
      code,
      client_id: client.clientId,
      client_secret: client.clientSecret,
      redirect_uri: redirectUri,
      code_verifier: pkce.verifier,
    })
    const token = await postToken(tokenEndpoint, body, fetchImpl, [code, pkce.verifier, client.clientSecret], { clientId: client.clientId, now: now() })
    if (!token.refresh) {
      throw new Error(
        "Google did not return a refresh token. Remove this app's access at https://myaccount.google.com/permissions and sign in again.",
      )
    }
    return {
      type: "oauth",
      methodID: GOOGLE_METHOD_ID,
      refresh: token.refresh,
      access: token.access,
      expires: Math.floor(now() + token.expiresIn * 1000),
      // Google lists the granted scopes, which can be fewer than requested
      // when the user unticks some on the consent screen.
      metadata: signInMetadata({ client: input.client, access: input.access, requestedScopes: scopes, grantedScopes: token.scopes ?? scopes, identity: token.identity }),
    }
  }

  const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    try {
      if (request.method !== "GET") {
        respond(response, 405, "Method not allowed", "Return to your app and open the Google sign-in link.")
        return
      }
      const requestUrl = new URL(request.url ?? "/", "http://127.0.0.1")
      if (!redirect.paths.includes(requestUrl.pathname)) {
        respond(response, 404, "Sign-in page not found", "Return to your app and open the Google sign-in link.")
        return
      }
      if (finishPromise !== undefined) {
        respond(response, 409, "Sign-in already finished", "This sign-in attempt has already completed.")
        return
      }
      const stateParam = requestUrl.searchParams.get("state") ?? ""
      const oauthError = requestUrl.searchParams.get("error")
      const code = requestUrl.searchParams.get("code")
      if (!stateParam && !oauthError && !code) {
        respond(response, 400, "Waiting for Google sign-in", "Open the Google sign-in link in your app to continue.")
        return
      }
      if (!stateMatches(stateParam, state)) {
        respond(response, 400, "Sign-in failed", "This response does not match your sign-in. Return to your app and try again.")
        await finish(new Error("Google sign-in failed: OAuth state did not match. Start the sign-in again."))
        return
      }
      if (oauthError) {
        const oauthCode = /^[A-Za-z0-9_.-]{1,80}$/.test(oauthError) ? oauthError : "authorization failed"
        if (oauthError === "access_denied") {
          respond(response, 400, "Google access declined", "Return to your app if you want to try again.")
        } else {
          respond(response, 400, "Sign-in failed", "Google could not approve this request. Return to your app and try again.")
        }
        await finish(new Error(`Google sign-in failed: ${oauthCode}.`))
        return
      }
      if (!code) {
        respond(response, 400, "Sign-in failed", "The response from Google was incomplete. Return to your app and try again.")
        await finish(new Error("Google sign-in failed: the callback did not include an authorization code."))
        return
      }
      if (processing) {
        respond(response, 409, "Sign-in already in progress", "This sign-in attempt is already being completed.")
        return
      }
      processing = true
      try {
        const credential = await exchangeAndFinish(code)
        if (finishPromise === undefined) {
          // The host still needs to save and check this account. Google may have granted only some of the requested scopes.
          respond(response, 200, "Google approval received", "Return to your app to check your Google Workspace connection and permissions. You can close this tab.")
        }
        await finish(undefined, credential)
      } catch (error) {
        if (finishPromise === undefined) {
          respond(
            response,
            500,
            "Sign-in failed",
            "Your app could not complete Google sign-in. Return to your app and try again.",
          )
        }
        await finish(error instanceof Error ? error : new Error("Google sign-in failed: the token exchange failed."))
      }
    } catch {
      if (finishPromise === undefined) {
        respond(response, 500, "Sign-in failed", "Your app could not read the Google response. Return to your app and try again.")
      }
      await finish(new Error("Google sign-in failed: the local OAuth callback could not be processed."))
    }
  }

  const submit = async (pastedRedirect: string): Promise<void> => {
    if (finishPromise !== undefined || processing) throw new Error("Google sign-in has already completed.")
    let parsed: URL
    try {
      parsed = new URL(pastedRedirect.trim())
    } catch {
      throw new Error("The pasted redirect is not a valid URL.")
    }
    const stateParam = parsed.searchParams.get("state") ?? ""
    if (!stateMatches(stateParam, state)) {
      throw new Error("The pasted redirect's OAuth state did not match this sign-in attempt.")
    }
    const oauthError = parsed.searchParams.get("error")
    if (oauthError) {
      const oauthCode = /^[A-Za-z0-9_.-]{1,80}$/.test(oauthError) ? oauthError : "authorization failed"
      throw new Error(`Google returned: ${oauthCode}.`)
    }
    const code = parsed.searchParams.get("code")
    if (!code) {
      throw new Error("The pasted redirect did not include an authorization code.")
    }
    processing = true
    try {
      const credential = await exchangeAndFinish(code)
      await finish(undefined, credential)
    } catch (error) {
      const err = error instanceof Error ? error : new Error("Google sign-in failed: the token exchange failed.")
      await finish(err)
      throw err
    }
  }

  const server = createServer((request, response) => {
    void handle(request, response)
  })

  try {
    const port =
      fixedPort !== undefined
        ? await withFixedPortLock(fixedPort, async () => {
            const previous = fixedPortListeners.get(fixedPort)
            if (previous !== undefined) await previous()
            const bound = await listenOnLoopback(server, fixedPort)
            fixedPortListeners.set(fixedPort, cancel)
            return bound
          })
        : await listenOnLoopback(server, redirect.port)
    if (!redirectUri) redirectUri = `http://127.0.0.1:${port}`
  } catch (error) {
    await closeServer(server)
    throw error
  }

  server.on("error", () => {
    void finish(new Error("Google sign-in failed: the local callback server stopped unexpectedly."))
  })

  timer = setTimeout(() => {
    const minutes = Math.max(1, Math.round(timeoutMs / 60_000))
    void finish(new Error(`Google sign-in timed out after ${minutes} minute${minutes === 1 ? "" : "s"}. Start the sign-in again.`))
  }, timeoutMs)
  timer.unref?.()

  let url: string
  try {
    url = buildAuthorizeUrl({
      clientId: client.clientId,
      redirectUri,
      scopes,
      state,
      codeChallenge: pkce.challenge,
      authorizeEndpoint,
    })
  } catch (error) {
    await finish(error instanceof Error ? error : new Error("Google sign-in failed: could not build the authorization URL."))
    throw error
  }

  return {
    url,
    instructions: signInInstructions(input.alias, input.access, scopes, mismatchHint(redirectUri, redirect.uri !== "")),
    expiresAt: now() + timeoutMs,
    mode: "auto",
    callback,
    submit,
    cancel,
  }
}

/**
 * Refresh with the client the sign-in used, from the credential itself, so
 * a later change of the configured client does not break it.
 * Google may report a changed grant; the stored granted scopes follow it.
 */
export async function refreshGoogle(input: GoogleRefreshInput): Promise<OAuthCredential> {
  const cannotRefresh = () =>
    new Error(`AUTH_REQUIRED: The Google Workspace sign-in for ${input.alias} cannot be refreshed. Next step: Run /connect, choose ${input.name}, and sign in again.`)
  // A host's agent copy: the host renews the person's sign-in and puts the next copy in. Never send its sentinel to Google.
  const signIn = renewableSignIn(input.credential.metadata)
  if (!input.credential.refresh || !signIn) throw cannotRefresh()
  const options = input.options ?? {}
  const now = options.now ?? Date.now
  const fetchImpl = options.fetch ?? globalThis.fetch
  const tokenEndpoint = options.tokenEndpoint ?? GOOGLE_TOKEN_ENDPOINT
  const { client } = signInClient(signIn)
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: input.credential.refresh,
    client_id: client.clientId,
    client_secret: client.clientSecret,
  })
  const token = await postToken(tokenEndpoint, body, fetchImpl, [input.credential.refresh, input.credential.access, client.clientSecret], { clientId: client.clientId, now: now() })
  return {
    type: "oauth",
    methodID: input.credential.methodID,
    refresh: token.refresh ?? input.credential.refresh,
    access: token.access,
    expires: Math.floor(now() + token.expiresIn * 1000),
    // A refresh's id_token names the same account; without one, the identity from the sign-in stays.
    metadata: { ...signIn, grantedScopes: token.scopes ?? signIn.grantedScopes, ...(token.identity ? { email: token.identity.email, domain: token.identity.domain } : {}) },
  }
}

/**
 * Revoke one Google OAuth credential at Google's revocation endpoint (best-effort, per-alias).
 */
export async function revokeGoogle(input: {
  readonly credential: Pick<OAuthCredential, "refresh" | "access">
  readonly options?: GoogleAuthOptions
  readonly signal?: AbortSignal
}): Promise<void> {
  const token = input.credential.refresh || input.credential.access
  if (!token) return
  const fetchImpl = input.options?.fetch ?? globalThis.fetch
  const revokeEndpoint = input.options?.revokeEndpoint ?? GOOGLE_REVOKE_ENDPOINT
  const timeout = AbortSignal.timeout(5_000)
  const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout
  await fetchImpl(revokeEndpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ token }),
    signal,
  }).catch(() => undefined)
}
