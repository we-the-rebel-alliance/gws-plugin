import type { Credential, Plugin } from "@opencode/plugin"
import {
  type AccountProfile as ContractAccountProfile,
  type AccountStorage,
  createDynamicAccountsManager,
  type DynamicAccountAddInput,
  type DynamicAccountAddOutput,
  type DynamicAccountRemoveInput,
  type DynamicAccountRemoveOutput,
  type DynamicAccountsManager,
  registerAccounts,
  type AccountsRegistration,
} from "@we-the-rebel-alliance/plugin-contract/accounts"
import type { Manifest } from "@we-the-rebel-alliance/plugin-contract/manifest"
import { brokerEndpointFor, createBrokerCredentialCache, hasHostBroker } from "./provider/auth/broker.js"
import type { ConnectionView } from "./provider/auth/status.js"
import { readSignIn, renewableSignIn, signInClient, type SignIn } from "./provider/auth/credential.js"
import { googleIntegration, type GoogleIntegrationDefinition } from "./provider/auth/integration.js"
import { integrationIdFor, integrationIds, revokeGoogle, type OAuthCredential } from "./provider/auth/google.js"
import type { AccountCredential } from "./provider/accounts.js"
import { AuthStateTracker, type AuthState } from "./provider/domain/auth-state.js"
import { resolveDynamicProfile } from "./provider/domain/config.js"
import { Lifecycle } from "./provider/domain/lifecycle.js"
import { GwsError } from "./provider/errors.js"
import type { AccountProfile, PluginConfig } from "./provider/domain/types.js"

/**
 * Host wiring for the `integration` account mechanism (contract §5): one OpenCode integration per alias holds the
 * credentials. The plugin installs its Google OAuth method on each interactive alias's integration; the gwscli child
 * receives the access token through GWSCLI_OAUTH_TOKEN and never writes it to disk.
 */

function rethrow(error: unknown): never {
  throw error
}

function toHostCredential(credential: { type: "oauth"; methodID: string; refresh: string; access: string; expires: number; metadata?: Record<string, unknown> }): Credential.OAuth {
  return credential as Credential.OAuth
}

function connectionResolver(ctx: Plugin.Context, lifetime: Lifecycle) {
  return async (integrationID: string, signal?: AbortSignal): Promise<Credential.OAuth | undefined> => {
    const connection = await lifetime.wait(() => ctx.integration.connection.active(integrationID), signal)
    if (signal?.aborted || !connection) return undefined
    const credential = await lifetime.wait(() => ctx.integration.connection.resolve(connection), signal)
    return credential?.type === "oauth" ? credential : undefined
  }
}

/** The auth method installed on one alias's OpenCode integration. Headless modes register no local sign-in form. */
function authFactory(
  ctx: Plugin.Context,
  config: PluginConfig,
  staticAccounts: Readonly<Record<string, AccountProfile>>,
  options: { readonly onSignedIn?: (alias: string) => void; readonly activeFlows?: Set<() => Promise<void>> } = {},
): (account: { readonly alias: string; readonly profile?: Readonly<Record<string, unknown>> }, integrationID: string) => readonly { readonly integrationID: string; readonly [key: string]: unknown }[] {
  const lifetime = new Lifecycle()
  const resolve = connectionResolver(ctx, lifetime)
  return (account, integrationID) => {
    let profile: AccountProfile | undefined = Object.hasOwn(staticAccounts, account.alias) ? staticAccounts[account.alias] : undefined
    if (profile === undefined) {
      const policyConfig = { ...config, accounts: staticAccounts }
      try {
        profile = resolveDynamicProfile(account.alias, account.profile === undefined ? {} : account.profile, policyConfig)
      } catch {
        return []
      }
    }
    if (profile.mode !== "interactive") return []
    const definition: GoogleIntegrationDefinition = googleIntegration(account.alias, profile, integrationID, {
      pluginClient: config.oauthClient,
      redirect: config.redirect,
      previous: async () => {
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
              try {
                options.onSignedIn?.(account.alias)
              } catch {
                // An observer must never reject a sign-in that already stored its credential.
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

export interface IntegrationAccounts {
  readonly integrations: Map<string, string>
  registration(): AccountsRegistration | undefined
  profiles(): readonly ContractAccountProfile[]
  problems(): readonly string[]
  sync(): Promise<AccountsRegistration>
  add(input?: DynamicAccountAddInput): Promise<DynamicAccountAddOutput>
  remove(input: DynamicAccountRemoveInput): Promise<DynamicAccountRemoveOutput>
  dispose(): Promise<void>
}

function hostStorageOf(ctx: Plugin.Context): AccountStorage | undefined {
  const candidate = (ctx as { readonly storage?: unknown }).storage
  if (typeof candidate !== "object" || candidate === null) return undefined
  const record = candidate as { get?: unknown; set?: unknown }
  if (typeof record.get !== "function" || typeof record.set !== "function") return undefined
  return candidate as AccountStorage
}

function strictAddOutput(value: DynamicAccountAddOutput): DynamicAccountAddOutput {
  return {
    alias: value.alias,
    name: value.name,
    addedAt: value.addedAt,
    ...(value.label === undefined ? {} : { label: value.label }),
    ...(value.ownerId === undefined ? {} : { ownerId: value.ownerId }),
    problems: [...value.problems],
  }
}

function strictRemoveOutput(value: DynamicAccountRemoveOutput): DynamicAccountRemoveOutput {
  return {
    alias: value.alias,
    name: value.name,
    removed: true,
    problems: [...value.problems],
  }
}

function applyProfilesToLiveState(
  profiles: readonly ContractAccountProfile[],
  staticAccounts: Readonly<Record<string, AccountProfile>>,
  config: PluginConfig,
  integrations: Map<string, string>,
  onSync?: (accounts: Record<string, AccountProfile>, ids: ReadonlyMap<string, string>) => void,
): readonly string[] {
  const nextAccounts: Record<string, AccountProfile> = {}
  const problems: string[] = []
  const policyConfig = { ...config, accounts: staticAccounts }
  for (const entry of profiles) {
    const staticProfile = Object.hasOwn(staticAccounts, entry.alias) ? staticAccounts[entry.alias] : undefined
    if (staticProfile !== undefined) {
      nextAccounts[entry.alias] = staticProfile
      continue
    }
    try {
      nextAccounts[entry.alias] = resolveDynamicProfile(entry.alias, entry.profile, policyConfig)
    } catch (error) {
      problems.push(`accounts: dynamic account '${entry.alias}' skipped: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  const nextIds = integrationIds(nextAccounts)
  integrations.clear()
  for (const [alias, id] of nextIds) integrations.set(alias, id)
  config.accounts = nextAccounts
  onSync?.(nextAccounts, integrations)
  return problems
}

/**
 * Create the integration accounts controller using `createDynamicAccountsManager` when the host provides
 * `ctx.storage`. Call `profiles()` inside `register(..., { getAccounts })` BEFORE calling `sync()`.
 */
export function createIntegrationAccounts(
  ctx: Plugin.Context,
  request: {
    readonly manifest: Manifest
    readonly config: PluginConfig
    readonly integrations: Map<string, string>
    readonly onSignedIn?: (alias: string) => void
    readonly onSyncAccounts?: (accounts: Record<string, AccountProfile>, ids: ReadonlyMap<string, string>) => void
    readonly onAccountRemoved?: (alias: string) => void | Promise<void>
    readonly onProblemsChanged?: (problems: readonly string[]) => void
  },
): IntegrationAccounts {
  const staticAccounts: Record<string, AccountProfile> = { ...request.config.accounts }
  const activeFlows = new Set<() => Promise<void>>()
  const storage = hostStorageOf(ctx)
  const auth = authFactory(ctx, request.config, staticAccounts, {
    ...(request.onSignedIn === undefined ? {} : { onSignedIn: request.onSignedIn }),
    activeFlows,
  })
  // The contract's dynamic-account rights inheritance reads the top-level `access` option as if it were an
  // account grant level. This plugin's top-level `access` is the permission mode (`all`, `ask-changes`, `read-only`)
  // while an account's `access` is the Google scope grant (`read`, `write`), so hide the plugin mode from the
  // manager and pass each added profile's resolved account access explicitly below.
  const rawOptions = ctx.options as Readonly<Record<string, unknown>> | undefined
  const managerOptions = rawOptions === undefined ? undefined : Object.fromEntries(Object.entries(rawOptions).filter(([key]) => key !== "access"))
  const manager: DynamicAccountsManager | undefined =
    storage === undefined
      ? undefined
      : createDynamicAccountsManager(
          {
            integration: ctx.integration,
            mcp: ctx.mcp,
            storage,
          },
          {
            manifest: request.manifest,
            ...(managerOptions === undefined ? {} : { options: managerOptions }),
            auth,
          },
        )
  let lastRegistration: AccountsRegistration | undefined
  let lastProblems: string[] = []
  let disposed = false
  let queue: Promise<void> = Promise.resolve()
  const runSerialized = <T>(work: () => Promise<T>): Promise<T> => {
    const next = queue.then(work, work)
    queue = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }
  const setProblems = (problems: readonly string[]) => {
    lastProblems = [...problems]
    request.onProblemsChanged?.(lastProblems)
  }
  const staticProfiles = (): readonly ContractAccountProfile[] =>
    Object.keys(staticAccounts).map((alias) => ({ alias, profile: {} }))

  const syncLive = (reg: AccountsRegistration): AccountsRegistration => {
    lastRegistration = reg
    const profileProblems =
      manager === undefined
        ? []
        : applyProfilesToLiveState(manager.profiles(), staticAccounts, request.config, request.integrations, request.onSyncAccounts)
    setProblems([...reg.problems, ...profileProblems])
    return { ...reg, problems: [...lastProblems] }
  }

  return {
    integrations: request.integrations,
    registration: () => lastRegistration,
    profiles: () => (manager === undefined ? staticProfiles() : manager.profiles()),
    problems: () => lastProblems,
    sync() {
      return runSerialized(async () => {
        if (disposed) {
          throw new GwsError("UNAVAILABLE", "the account controller has already been disposed", {
            next: "Reload the plugin and try again.",
          })
        }
        const reg =
          manager !== undefined
            ? await manager.sync()
            : await registerAccounts(ctx, {
                manifest: request.manifest,
                options: ctx.options as Readonly<Record<string, unknown>> | undefined,
                auth,
              })
        if (disposed) return reg
        return syncLive(reg)
      })
    },
    add(input) {
      return runSerialized(async () => {
        if (disposed) {
          throw new GwsError("UNAVAILABLE", "the account controller has already been disposed", {
            next: "Reload the plugin and try again.",
          })
        }
        if (manager === undefined) {
          throw new GwsError("UNSUPPORTED", "this host does not provide persistent storage for dynamic accounts", {
            next: "Configure accounts under options.accounts in opencode.json and reload.",
          })
        }
        if (input?.alias === "default") {
          throw new GwsError("ACCOUNT_INVALID", "account alias 'default' is reserved", {
            next: "Omit alias to generate one, or choose a non-default alias.",
          })
        }
        const probeAlias = input?.alias !== undefined ? input.alias : "a000000000000"
        const policyConfig = { ...request.config, accounts: staticAccounts }
        const resolvedProfile = resolveDynamicProfile(probeAlias, input?.profile === undefined ? {} : input.profile, policyConfig)
        const rawInput = input === undefined ? {} : (input as Record<string, unknown>)
        const rawProfile =
          typeof rawInput["profile"] === "object" && rawInput["profile"] !== null && !Array.isArray(rawInput["profile"])
            ? (rawInput["profile"] as Record<string, unknown>)
            : {}
        const managerInput = { ...rawInput, profile: { ...rawProfile, access: resolvedProfile.access } }
        const result = await manager.add(managerInput as Parameters<DynamicAccountsManager["add"]>[0])
        if (!result.ok) {
          throw new GwsError(result.code, result.what, { next: result.next })
        }
        if (disposed) return strictAddOutput({ ...result.value, problems: [...result.value.problems] })
        const profileProblems = applyProfilesToLiveState(
          manager.profiles(),
          staticAccounts,
          request.config,
          request.integrations,
          request.onSyncAccounts,
        )
        setProblems([...result.value.problems, ...profileProblems])
        return strictAddOutput({ ...result.value, problems: lastProblems })
      })
    },
    remove(input) {
      return runSerialized(async () => {
        if (disposed) {
          throw new GwsError("UNAVAILABLE", "the account controller has already been disposed", {
            next: "Reload the plugin and try again.",
          })
        }
        if (manager === undefined) {
          throw new GwsError("UNSUPPORTED", "this host does not provide persistent storage for dynamic accounts", {
            next: "Remove static accounts from options.accounts in opencode.json and reload.",
          })
        }
        const result = await manager.remove(input)
        if (!result.ok) {
          throw new GwsError(result.code, result.what, { next: result.next })
        }
        if (disposed) return strictRemoveOutput({ ...result.value, problems: [...result.value.problems] })
        const profileProblems = applyProfilesToLiveState(
          manager.profiles(),
          staticAccounts,
          request.config,
          request.integrations,
          request.onSyncAccounts,
        )
        setProblems([...result.value.problems, ...profileProblems])
        await request.onAccountRemoved?.(result.value.alias)
        return strictRemoveOutput({ ...result.value, problems: lastProblems })
      })
    },
    async dispose() {
      disposed = true
      await queue
      await Promise.allSettled([...activeFlows].map((cancel) => cancel()))
      activeFlows.clear()
    },
  }
}

/** Register the integration mechanism and attach the plugin's Google sign-in to each interactive integration. */
export async function registerIntegrationAccounts(
  ctx: Plugin.Context,
  request: {
    readonly manifest: Manifest
    readonly config: PluginConfig
    readonly onSignedIn?: (alias: string) => void
  },
): Promise<IntegrationAccounts> {
  const controller = createIntegrationAccounts(ctx, {
    ...request,
    integrations: integrationIds(request.config.accounts),
  })
  await controller.sync()
  return controller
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

/**
 * Resolve an interactive or broker account's access token at call time. The token goes only into the gwscli child
 * environment; it is never written to disk or returned to the model.
 */
export function integrationTokenProvider(
  ctx: Plugin.Context,
  config: PluginConfig,
  ids: ReadonlyMap<string, string>,
): {
  (account: string, signal?: AbortSignal, options?: { readonly forceRefresh?: boolean; readonly sessionID?: string }): Promise<AccountCredential | undefined>
  invalidate(account: string): void
} {
  const lifetime = new Lifecycle()
  const resolve = connectionResolver(ctx, lifetime)
  const broker = createBrokerCredentialCache({
    endpointFor: (account) => brokerEndpointFor(config.accounts[account], config.connectorTokenEndpoint),
  })
  const provider = async (
    account: string,
    signal?: AbortSignal,
    callOptions?: { readonly forceRefresh?: boolean; readonly sessionID?: string },
  ): Promise<AccountCredential | undefined> => {
    if (signal?.aborted) return undefined
    const profile = config.accounts[account]
    if (!profile) return undefined
    if (profile.mode === "broker") {
      const endpoint = brokerEndpointFor(profile, config.connectorTokenEndpoint)
      try {
        const cred = await lifetime.wait((settled) => broker(account, profile, settled, callOptions), signal)
        return { access: cred.access, grantedScopes: cred.grantedScopes }
      } catch (error) {
        if (signal?.aborted) throw error
        const message = error instanceof Error ? error.message : ""
        if (!hasHostBroker(endpoint) && message.startsWith("AUTH_REQUIRED:")) {
          // A host may expose a broker-shaped integration credential without storing its secrets; never accept one
          // with a persisted refresh token or client secret.
          const id = ids.get(account)
          const credential = id ? await resolve(id, signal) : undefined
          if (signal?.aborted) return undefined
          if (credential) {
            if (hasPersistedBrokerSecret(credential)) {
              throw new Error(`AUTH_REQUIRED: '${account}' is configured in broker mode and refuses persisted OAuth client secrets or refresh tokens. Next step: Authorise Google Workspace in your workspace connector settings and try again.`)
            }
            const signIn = readSignIn(credential.metadata)
            return { access: credential.access, grantedScopes: signIn?.grantedScopes ?? [] }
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
    return { access: credential.access, grantedScopes: signIn?.grantedScopes ?? [] }
  }
  return Object.assign(provider, {
    invalidate(account: string) {
      broker.invalidate(account)
    },
  })
}

async function connectionDisplay(ctx: Plugin.Context, integrationID: string, connectionID: string): Promise<{ readonly needsAuth: boolean; readonly label?: string }> {
  try {
    const { data } = await ctx.integration.get({ integrationID })
    const shown = data.connections?.find((item) => item.type === "credential" && item.id === connectionID)
    if (shown?.type !== "credential") return { needsAuth: false }
    return { needsAuth: shown.status?.status === "needs_auth", ...(typeof shown.label === "string" ? { label: shown.label } : {}) }
  } catch {
    return { needsAuth: false }
  }
}

const EMAIL_LABEL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

function withConnectionIdentity(signIn: SignIn | undefined, label: string | undefined): SignIn | undefined {
  if (signIn === undefined || signIn.email !== undefined) return signIn
  const email = label?.trim()
  if (email === undefined || email === "" || email.length > 320 || !EMAIL_LABEL.test(email)) return signIn
  return { ...signIn, email }
}

/** An interactive account's connection for status; never a token or a client secret. */
export function integrationConnection(
  ctx: Plugin.Context,
  ids: ReadonlyMap<string, string>,
): (account: string, signal?: AbortSignal, sessionID?: string) => Promise<ConnectionView> {
  const lifetime = new Lifecycle()
  return async (account, signal) => {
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

/** Revoke one interactive alias's Google OAuth credential and mark only that alias's connection as needing sign-in. */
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
  if (resolved?.type === "oauth") await revokeGoogle({ credential: resolved as OAuthCredential, signal })
  await ctx.integration.connection
    .status({
      integrationID,
      connection,
      status: { status: "needs_auth", message: `Google Workspace sign-in revoked for '${alias}'. Sign in again.` },
    })
    .catch(() => undefined)
}

/** Report sign-in problems on the interactive account's active connection, only on state transitions. */
export function integrationAuthReporter(
  ctx: Plugin.Context,
  config: PluginConfig,
  ids: ReadonlyMap<string, string>,
): {
  (account: string, state: AuthState, signal?: AbortSignal): Promise<void>
  forget(account: string): void
} {
  const tracker = new AuthStateTracker()
  const lifetime = new Lifecycle()
  const queues = new Map<string, Promise<void>>()
  const generations = new Map<string, number>()
  const reportState = (account: string, state: AuthState, signal?: AbortSignal): Promise<void> => {
    if (signal?.aborted) return Promise.resolve()
    const integrationID = ids.get(account)
    if (!integrationID || config.accounts[account]?.mode !== "interactive" || !tracker.update(account, state)) return Promise.resolve()
    const generation = generations.get(account) ?? 0
    const report = async (): Promise<void> => {
      try {
        if (signal?.aborted || generation !== (generations.get(account) ?? 0)) return
        const connection = await lifetime.wait(() => ctx.integration.connection.active(integrationID), signal)
        if (signal?.aborted || generation !== (generations.get(account) ?? 0)) return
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
        if (generation === (generations.get(account) ?? 0)) tracker.forget(account)
      }
    }
    const next = (queues.get(account) ?? Promise.resolve()).then(report)
    queues.set(account, next)
    void next.finally(() => {
      if (queues.get(account) === next) queues.delete(account)
    })
    return next
  }
  return Object.assign(reportState, {
    forget(account: string) {
      generations.set(account, (generations.get(account) ?? 0) + 1)
      tracker.forget(account)
    },
  })
}
