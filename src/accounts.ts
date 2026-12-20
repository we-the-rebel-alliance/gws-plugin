import type { Credential, Plugin } from "@opencode/plugin"
import { accountLabel, registerAccounts, type AccountsRegistration } from "@we-the-rebel-alliance/plugin-contract/accounts"
import type { Manifest } from "@we-the-rebel-alliance/plugin-contract/manifest"
import { gmailMcpServer } from "./provider/auth/mcp.js"
import { GmailMcpStateTracker, type GmailMcpServerEntry } from "./provider/auth/mcp-state.js"
import { createBrokerCredentialCache, hasHostBroker } from "./provider/auth/broker.js"
import { googleIntegration, type GoogleIntegrationDefinition } from "./provider/auth/integration.js"
import { readSignIn, renewableSignIn, signInClient, type SignIn } from "./provider/auth/credential.js"
import type { ConnectionView } from "./provider/auth/status.js"
import { GOOGLE_METHOD_ID, integrationIdFor, integrationIds, integrationNames, revokeGoogle, type OAuthCredential } from "./provider/auth/google.js"
import type { AccountCredential } from "./provider/accounts.js"
import { AuthStateTracker, type AuthState } from "./provider/domain/auth-state.js"
import { Lifecycle } from "./provider/domain/lifecycle.js"
import type { PluginConfig } from "./provider/domain/types.js"

/**
 * The host wiring for the `mcp` account mechanism (contract §5): one Google Workspace server per alias, named by the
 * contract's rule, and the plugin's Google sign-in on the integration OpenCode gives that server. The token and
 * connection the provider reads at call time come from the same integration, so the plugin's sources and remaining
 * operations use the grant the Gmail server's tools use. Auth-state reports are shown natively on that integration.
 */

/** Rethrow unchanged: the OAuth module already writes the contract's codes. */
function rethrow(error: unknown): never {
  throw error
}

/** The Google flow returns the host credential shape minus the method-id brand. */
function toHostCredential(credential: { type: "oauth"; methodID: string; refresh: string; access: string; expires: number; metadata?: Record<string, unknown> }): Credential.OAuth {
  return credential as Credential.OAuth
}

/** The active connection's OAuth credential, refreshed by the host when it is about to expire. */
function connectionResolver(ctx: Plugin.Context, lifetime: Lifecycle) {
  return async (integrationID: string, signal?: AbortSignal): Promise<Credential.OAuth | undefined> => {
    const connection = await lifetime.wait(() => ctx.integration.connection.active(integrationID), signal)
    if (signal?.aborted || !connection) return undefined
    const credential = await lifetime.wait(() => ctx.integration.connection.resolve(connection), signal)
    return credential?.type === "oauth" ? credential : undefined
  }
}

/**
 * The auth method the plugin installs on an alias's MCP server integration. It is offered for every profile, including
 * a headless one: the server is an MCP client's, and a person who wants its tools signs in once. A headless profile's
 * own gws calls keep using `credentialsFileEnv` or `tokenEnv`, as before.
 */
export function authFactory(
  ctx: Plugin.Context,
  config: PluginConfig,
  options: { readonly onSignedIn?: (alias: string) => void; readonly activeFlows?: Set<() => Promise<void>> } = {},
): (account: { readonly alias: string }, integrationID: string) => readonly { readonly integrationID: string; readonly [key: string]: unknown }[] {
  const lifetime = new Lifecycle()
  const resolve = connectionResolver(ctx, lifetime)
  return (account, integrationID) => {
    const profile = config.accounts[account.alias]
    if (profile === undefined || profile.mode === "broker") return []
    const definition: GoogleIntegrationDefinition = googleIntegration(account.alias, profile, integrationID, {
      pluginClient: config.oauthClient,
      redirect: config.redirect,
      previous: async () => {
        // Only a sign-in that kept its client secret has a client to reuse.
        const signIn = renewableSignIn((await resolve(integrationID))?.metadata)
        return signIn ? signInClient(signIn) : undefined
      },
    })
    return [
      {
        integrationID,
        method: definition.method,
        authorize: async (answer: Record<string, unknown>) => {
          const authorization = await definition.authorize(answer).catch(rethrow)
          options.activeFlows?.add(authorization.cancel)
          const callback = authorization.callback.then(
            (credential) => {
              options.activeFlows?.delete(authorization.cancel)
              // The sign-in has already completed and the credential is in hand. An observer that throws is the
              // observer's problem: it must never reject this callback, which would look to the host like a failed
              // sign-in and lose a token that is already stored.
              try {
                options.onSignedIn?.(account.alias)
              } catch {
                // Ignored on purpose. There is nowhere safer to report it, and the host has its credential.
              }
              return toHostCredential(credential)
            },
            (error) => {
              options.activeFlows?.delete(authorization.cancel)
              return rethrow(error)
            },
          )
          void callback.catch(() => undefined)
          return { ...authorization, callback }
        },
        refresh: async (credential: Parameters<GoogleIntegrationDefinition["refresh"]>[0]) => toHostCredential(await definition.refresh(credential).catch(rethrow)),
        revoke: async (credential: Parameters<GoogleIntegrationDefinition["revoke"]>[0]) => definition.revoke(credential),
        label: definition.label,
      },
    ]
  }
}

/** The part of `ctx.integration.transform`'s editor this module uses, so the host types stay in setup. */
interface IntegrationEditor {
  get(id: string): { readonly id: string; name: string } | undefined
  update(id: string, update: (integration: { readonly id: string; name: string }) => void): void
  readonly method: {
    list(id: string): readonly { readonly id: string; readonly type: string }[]
    remove(id: string, method: { readonly id: string }): void
    update(input: Readonly<Record<string, unknown>>): void
  }
}

/** What registering the servers and attaching the plugin's sign-in did, and what it could not. */
export interface McpAccounts {
  /** One integration id per alias, filled as OpenCode creates each server's integration. */
  readonly integrations: Map<string, string>
  /** The shared live connection state each alias's Gmail MCP server reported. */
  readonly mcpState: GmailMcpStateTracker
  readonly registration: AccountsRegistration
  problems(): readonly string[]
  dispose(): Promise<void>
}

const MCP_STARTUP_POLL_MS = 250
const MCP_STARTUP_WINDOW_MS = 10_000
const MCP_RESUBSCRIBE_MS = 5_000

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/** Calls `handle` for each account event of `types` until `signal` aborts or the stream ends. */
async function forEachAccountEvent(
  subscribe: Plugin.Context["event"]["subscribe"],
  signal: AbortSignal,
  handle: () => void,
): Promise<void> {
  const iterator = subscribe({ types: ["integration.updated", "mcp.status.changed"], signal })[Symbol.asyncIterator]()
  let stop = () => {}
  const aborted = new Promise<undefined>((resolve) => {
    stop = () => resolve(undefined)
  })
  signal.addEventListener("abort", stop, { once: true })
  try {
    while (!signal.aborted) {
      const result = await Promise.race([iterator.next(), aborted])
      if (!result || result.done) return
      handle()
    }
  } finally {
    signal.removeEventListener("abort", stop)
    void iterator.return?.()?.catch(() => undefined)
  }
}

/** Waits `ms`, or less if `signal` aborts first. Never rejects. */
function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve()
    const done = () => {
      clearTimeout(timer)
      signal.removeEventListener("abort", done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal.addEventListener("abort", done, { once: true })
  })
}

/**
 * Register one Google Workspace MCP server per alias and put the plugin's Google sign-in on each server's integration.
 *
 * OpenCode creates a server's integration after `registerAccounts` returns, so the attach is retried for a short
 * startup window and again whenever an integration or MCP server status changes. The shared tracker keeps only each
 * server's status, never its raw error, so the provider can fall back to its own Gmail operations when the server is
 * not connected. A failure is recorded for status, never thrown: a server whose sign-in could not be attached still
 * appears, and status names the problem.
 *
 * The server's own generic OAuth method is removed: Google requires an OAuth client marked for an AI agent, and the
 * plugin's form is where the person enters it. The Gmail MCP endpoint is the one server this plugin builds on; the
 * remaining Google services stay on the pinned gws executable.
 */
export async function registerMcpAccounts(
  ctx: Plugin.Context,
  request: {
    readonly manifest: Manifest
    readonly config: PluginConfig
    readonly integrations?: Map<string, string>
    readonly mcpState?: GmailMcpStateTracker
    readonly onSignedIn?: (alias: string) => void
  },
): Promise<McpAccounts> {
  const serverNames = integrationIds(request.config.accounts)
  const integrations = request.integrations ?? new Map<string, string>()
  for (const [alias, name] of serverNames) if (!integrations.has(alias)) integrations.set(alias, name)
  const mcpState = request.mcpState ?? new GmailMcpStateTracker(serverNames)
  const registration = await registerAccounts(ctx, {
    manifest: request.manifest,
    options: ctx.options as Readonly<Record<string, unknown>> | undefined,
    server: () => gmailMcpServer(),
  })
  const problems = [...registration.problems]
  const stopped = new AbortController()
  const activeFlows = new Set<() => Promise<void>>()
  const attached = new Map<string, { readonly id: string; dispose: () => Promise<void> }>()

  /** Read both each server's integration id and its live status, and refresh the shared tracker. Never keeps an error. */
  const listServers = async (): Promise<readonly GmailMcpServerEntry[] | undefined> => {
    try {
      const servers = (await ctx.mcp.list()).data as readonly GmailMcpServerEntry[]
      mcpState.update(servers)
      return servers
    } catch {
      return undefined
    }
  }

  const genericReturned = async (id: string): Promise<boolean> => {
    try {
      const { data } = await ctx.integration.get({ integrationID: id })
      return data.methods.some((method) => method.type === "oauth" && method.id !== GOOGLE_METHOD_ID)
    } catch {
      return false
    }
  }

  const attach = async (alias: string, name: string, servers: readonly GmailMcpServerEntry[] | undefined): Promise<void> => {
    const id = servers?.find((server) => server.name === name)?.integrationID
    if (id === undefined || stopped.signal.aborted) return
    const held = attached.get(alias)
    if (held?.id === id && !(await genericReturned(id))) return
    const methods = authFactory(ctx, request.config, {
      ...(request.onSignedIn === undefined ? {} : { onSignedIn: request.onSignedIn }),
      activeFlows,
    })({ alias }, id)
    const isBroker = request.config.accounts[alias]?.mode === "broker"
    if (methods.length === 0 && !isBroker) return
    const next = await ctx.integration.transform((raw: unknown) => {
      const editor = raw as IntegrationEditor
      // The host creates the server's integration after setup; the poller retries until it exists.
      if (editor.get(id) === undefined) return
      editor.update(id, (integration) => {
        integration.name = accountLabel(request.manifest.plugin.title, alias)
      })
      for (const method of editor.method.list(id)) {
        if (method.type === "oauth" && method.id !== GOOGLE_METHOD_ID) editor.method.remove(id, method)
      }
      for (const method of methods) editor.method.update({ ...method, integrationID: id })
    })
    integrations.set(alias, id)
    const previous = attached.get(alias)
    attached.set(alias, { id, dispose: () => next.dispose() })
    await previous?.dispose().catch(() => undefined)
  }

  let checking: Promise<void> | undefined
  let again = false
  const check = async (): Promise<void> => {
    const servers = await listServers()
    for (const [alias, name] of serverNames) {
      if (stopped.signal.aborted) return
      try {
        await attach(alias, name, servers)
      } catch (error) {
        const reason = `accounts.${alias}: the Gmail MCP server's sign-in could not be attached: ${messageOf(error)}`
        if (!problems.includes(reason)) problems.push(reason)
      }
    }
  }
  const schedule = (): Promise<void> => {
    if (checking) {
      again = true
      return checking
    }
    checking = (async () => {
      do {
        again = false
        if (!stopped.signal.aborted) await check().catch(() => undefined)
      } while (again)
    })().finally(() => {
      checking = undefined
    })
    return checking
  }

  const listen = (async () => {
    while (!stopped.signal.aborted) {
      await forEachAccountEvent(ctx.event.subscribe, stopped.signal, () => void schedule()).catch(() => undefined)
      if (!stopped.signal.aborted) void schedule()
      await wait(MCP_RESUBSCRIBE_MS, stopped.signal)
    }
  })()
  const startup = (async () => {
    const until = Date.now() + MCP_STARTUP_WINDOW_MS
    while (!stopped.signal.aborted && Date.now() < until) {
      await schedule()
      await wait(MCP_STARTUP_POLL_MS, stopped.signal)
    }
  })()

  return {
    integrations,
    mcpState,
    registration,
    problems: () => problems,
    async dispose() {
      stopped.abort()
      await Promise.allSettled([...activeFlows].map((cancel) => cancel()))
      activeFlows.clear()
      await Promise.allSettled([startup, listen])
      for (const entry of attached.values()) await entry.dispose().catch(() => undefined)
    },
  }
}

const BROKER_FORBIDDEN_METADATA_KEYS = ["clientSecret", "client_secret", "refresh_token", "refreshToken"] as const

function hasPersistedBrokerSecret(credential: Credential.OAuth): boolean {
  if (credential.refresh !== "") return true
  if (renewableSignIn(credential.metadata) !== undefined) return true
  const metadata = credential.metadata
  if (!metadata || typeof metadata !== "object") return false
  return BROKER_FORBIDDEN_METADATA_KEYS.some((key) => {
    const value = (metadata as Record<string, unknown>)[key]
    return typeof value === "string" ? value.trim() !== "" : value !== undefined && value !== null
  })
}

function nextStepFromError(error: unknown): string | undefined {
  const message = error instanceof Error ? error.message : ""
  const marker = " Next step: "
  const index = message.indexOf(marker)
  if (index < 0) return undefined
  const step = message.slice(index + marker.length).trim()
  return step === "" ? undefined : step
}

/**
 * Resolve an interactive or broker account's current sign-in at call time: the access token, which goes only into the
 * gws child environment, and the scopes Google granted. Broker accounts always call `connectorToken` first, falling
 * back to an injected D210 clientSecret-less integration credential only when no host broker is configured while
 * rejecting any persisted `refresh` or `clientSecret`.
 */
export function integrationTokenProvider(
  ctx: Plugin.Context,
  config: PluginConfig,
  ids: ReadonlyMap<string, string>,
): (account: string, signal?: AbortSignal, options?: { readonly forceRefresh?: boolean; readonly sessionID?: string }) => Promise<AccountCredential | undefined> {
  const lifetime = new Lifecycle()
  const resolve = connectionResolver(ctx, lifetime)
  const broker = createBrokerCredentialCache({
    endpointFor: (account) => config.accounts[account]?.brokerEndpoint ?? config.connectorTokenEndpoint,
  })
  return async (account, signal, callOptions) => {
    if (signal?.aborted) return undefined
    const profile = config.accounts[account]
    if (!profile) return undefined
    if (profile.mode === "broker") {
      const endpoint = profile.brokerEndpoint ?? config.connectorTokenEndpoint
      try {
        const cred = await lifetime.wait((settled) => broker(account, profile, settled, callOptions), signal)
        return { access: cred.access, grantedScopes: cred.grantedScopes }
      } catch (error) {
        if (signal?.aborted) throw error
        const message = error instanceof Error ? error.message : ""
        if (!hasHostBroker(endpoint) && message.startsWith("AUTH_REQUIRED:")) {
          const id = ids.get(account)
          const credential = id ? await resolve(id, signal) : undefined
          if (signal?.aborted) return undefined
          if (credential) {
            if (hasPersistedBrokerSecret(credential)) {
              throw new Error(`AUTH_REQUIRED: '${account}' is configured in broker mode and refuses persisted OAuth client secrets or refresh tokens. Next step: Authorise Google Workspace in your workspace connector settings and try again.`)
            }
            const signIn = readSignIn(credential.metadata)
            if (!signIn) throw new Error(`the stored sign-in for '${account}' has no scope record`)
            return { access: credential.access, grantedScopes: signIn.grantedScopes }
          }
        }
        throw error
      }
    }
    if (profile.mode !== "interactive") return undefined
    const id = ids.get(account)
    if (!id) return undefined
    const credential = await resolve(id, signal)
    if (signal?.aborted || !credential) return undefined
    const signIn = readSignIn(credential.metadata)
    if (!signIn) throw new Error(`the stored sign-in for '${account}' has no scope record`)
    return { access: credential.access, grantedScopes: signIn.grantedScopes }
  }
}

/**
 * What the host keeps on a connection: whether it shows it as needing a sign-in, and its label. `connection.active`
 * returns the credential alone, so the status and the label are read from the connection `integration.get` projects.
 */
async function connectionDisplay(
  ctx: Plugin.Context,
  integrationID: string,
  connectionID: string,
): Promise<{ readonly needsAuth: boolean; readonly label?: string }> {
  try {
    const { data } = await ctx.integration.get({ integrationID })
    const shown = data.connections?.find((item) => item.type === "credential" && item.id === connectionID)
    if (shown?.type !== "credential") return { needsAuth: false }
    return {
      needsAuth: shown.status?.status === "needs_auth",
      ...(typeof shown.label === "string" ? { label: shown.label } : {}),
    }
  } catch {
    return { needsAuth: false }
  }
}

const EMAIL_LABEL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/**
 * The host's MCP OAuth credential stores no email in `metadata`. Its connection label is the verified address the host
 * signed in with, so use that when the shape carries no identity, and never for a label that is only an alias.
 */
function withConnectionIdentity(signIn: SignIn | undefined, label: string | undefined): SignIn | undefined {
  if (signIn === undefined || signIn.email !== undefined) return signIn
  const email = label?.trim()
  if (email === undefined || email === "" || email.length > 320 || !EMAIL_LABEL.test(email)) return signIn
  return { ...signIn, email }
}

/** An interactive or broker account's connection for status; never a token or a client secret. */
export function integrationConnection(
  ctx: Plugin.Context,
  ids: ReadonlyMap<string, string>,
  config?: PluginConfig,
): (account: string, signal?: AbortSignal, sessionID?: string) => Promise<ConnectionView> {
  const lifetime = new Lifecycle()
  const broker = createBrokerCredentialCache({
    endpointFor: (account) => config?.accounts[account]?.brokerEndpoint ?? config?.connectorTokenEndpoint,
  })
  return async (account, signal, sessionID) => {
    const profile = config?.accounts[account]
    if (profile?.mode === "broker") {
      const endpoint = profile.brokerEndpoint ?? config?.connectorTokenEndpoint
      try {
        const cred = await lifetime.wait(
          (settled) => broker(account, profile, settled, sessionID !== undefined && sessionID !== "" ? { sessionID } : undefined),
          signal,
        )
        const access = typeof profile.access === "string" ? profile.access : Object.values(profile.access).includes("write") ? "write" : "read"
        return {
          connected: true,
          needsAuth: false,
          signIn: {
            access,
            grantedScopes: [...cred.grantedScopes],
            ...(cred.email ? { email: cred.email } : {}),
            ...(cred.domain ? { domain: cred.domain } : {}),
          },
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : ""
        const nextStep = nextStepFromError(error)
        if (!hasHostBroker(endpoint) && message.startsWith("AUTH_REQUIRED:")) {
          const id = ids.get(account)
          const connection = id ? await lifetime.wait(() => ctx.integration.connection.active(id), signal) : undefined
          if (connection) {
            const display = connection.type === "credential" ? await lifetime.wait(() => connectionDisplay(ctx, id!, connection.id), signal) : { needsAuth: false, label: undefined }
            const needsAuth = connection.type === "credential" && display.needsAuth
            let credential: Credential.Value | undefined
            try {
              credential = await lifetime.wait(() => ctx.integration.connection.resolve(connection), signal)
            } catch {
              return { connected: true, needsAuth: true, ...(nextStep ? { nextStep } : {}) }
            }
            if (credential?.type === "oauth" && hasPersistedBrokerSecret(credential)) {
              return {
                connected: false,
                needsAuth: true,
                nextStep: "Authorise Google Workspace in your workspace connector settings and try again.",
              }
            }
            const signIn = credential?.type === "oauth" ? withConnectionIdentity(readSignIn(credential.metadata), display.label) : undefined
            return {
              connected: true,
              needsAuth,
              ...(signIn
                ? {
                    signIn: {
                      access: signIn.access,
                      ...(signIn.clientSource ? { clientSource: signIn.clientSource } : {}),
                      grantedScopes: signIn.grantedScopes,
                      ...(signIn.email ? { email: signIn.email } : {}),
                      ...(signIn.domain ? { domain: signIn.domain } : {}),
                    },
                  }
                : {}),
            }
          }
        }
        return {
          connected: false,
          needsAuth: message.startsWith("AUTH_REQUIRED:"),
          ...(nextStep ? { nextStep } : {}),
        }
      }
    }
    const id = ids.get(account)
    if (!id) return { connected: false, needsAuth: false }
    const connection = await lifetime.wait(() => ctx.integration.connection.active(id), signal)
    if (!connection) return { connected: false, needsAuth: false }
    const display = connection.type === "credential" ? await lifetime.wait(() => connectionDisplay(ctx, id, connection.id), signal) : { needsAuth: false, label: undefined }
    const needsAuth = connection.type === "credential" && display.needsAuth
    let credential: Credential.Value | undefined
    try {
      credential = await lifetime.wait(() => ctx.integration.connection.resolve(connection), signal)
    } catch {
      return { connected: true, needsAuth: true }
    }
    const signIn = credential?.type === "oauth" ? withConnectionIdentity(readSignIn(credential.metadata), display.label) : undefined
    return {
      connected: true,
      needsAuth,
      ...(signIn
        ? {
            signIn: {
              access: signIn.access,
              ...(signIn.clientSource ? { clientSource: signIn.clientSource } : {}),
              grantedScopes: signIn.grantedScopes,
              ...(signIn.email ? { email: signIn.email } : {}),
              ...(signIn.domain ? { domain: signIn.domain } : {}),
            },
          }
        : {}),
    }
  }
}

/**
 * Revoke one account alias's Google OAuth credential and mark only that alias's connection as needing sign-in.
 */
export async function revokeAccountConnection(
  ctx: Pick<Plugin.Context, "integration">,
  config: PluginConfig,
  ids: ReadonlyMap<string, string>,
  alias: string,
  signal?: AbortSignal,
): Promise<void> {
  const profile = config.accounts[alias]
  if (profile === undefined || profile.mode !== "interactive") return
  const integrationID = ids.get(alias) ?? integrationIdFor(alias)
  const connection = await ctx.integration.connection.active(integrationID).catch(() => undefined)
  if (!connection) return
  const resolved = await ctx.integration.connection.resolve(connection).catch(() => undefined)
  if (resolved?.type === "oauth") {
    await revokeGoogle({ credential: resolved as OAuthCredential, signal })
  }
  await ctx.integration.connection
    .status({
      integrationID,
      connection,
      status: {
        status: "needs_auth",
        message: `Google Workspace sign-in revoked for '${alias}'. Sign in again.`,
      },
    })
    .catch(() => undefined)
}

/**
 * Report sign-in problems on the account's active connection, so the host shows them natively (`needs_auth`), and clear
 * them after the next good call. Only transitions reach the host; reports for one account run in order, and a failed
 * report is retried on the next observation.
 */
export function integrationAuthReporter(
  ctx: Plugin.Context,
  config: PluginConfig,
  ids: ReadonlyMap<string, string>,
): (account: string, state: AuthState, signal?: AbortSignal) => Promise<void> {
  const tracker = new AuthStateTracker()
  const lifetime = new Lifecycle()
  const queues = new Map<string, Promise<void>>()
  return (account, state, signal) => {
    if (signal?.aborted) return Promise.resolve()
    const integrationID = ids.get(account)
    if (!integrationID || config.accounts[account]?.mode !== "interactive" || !tracker.update(account, state)) return Promise.resolve()
    const report = async (): Promise<void> => {
      try {
        if (signal?.aborted) return
        const connection = await lifetime.wait(() => ctx.integration.connection.active(integrationID), signal)
        if (signal?.aborted) return
        if (!connection) {
          tracker.forget(account)
          return
        }
        await lifetime.wait(
          () =>
            ctx.integration.connection.status({
              integrationID,
              connection,
              status: state.status === "ok" ? undefined : { status: "needs_auth", message: state.message },
            }),
          signal,
        )
      } catch {
        tracker.forget(account)
      }
    }
    const next = (queues.get(account) ?? Promise.resolve()).then(report)
    queues.set(account, next)
    return next
  }
}

export { integrationIds, integrationNames }
