import { Plugin } from "@opencode/plugin"
import { createQuietSurface, hasConnectedAccount, type QuietSurface } from "@we-the-rebel-alliance/plugin-contract/accounts"
import { assertHost, register } from "@we-the-rebel-alliance/plugin-contract/register"
import {
  createIntegrationAccounts,
  integrationAuthReporter,
  integrationConnection,
  integrationTokenProvider,
  revokeAccountConnection,
  type IntegrationAccounts,
} from "./accounts.js"
import { sessionApproval } from "./approval.js"
import { registerCommands } from "./commands.js"
import { createHandlers, type StatusState } from "./handlers/index.js"
import { manifest, packageVersion } from "./manifest.js"
import { loadConfig } from "./provider/domain/config.js"
import type { AccountProfile } from "./provider/domain/types.js"
import { hasHostBroker } from "./provider/auth/broker-detect.js"
import { integrationIds } from "./provider/auth/google.js"
import { Runtime } from "./provider/index.js"
import { readSkills, registerSkills } from "./skills.js"
import { createSkillsSync, type SkillsSync } from "./skills-sync.js"

/**
 * The plugin's one `register` call: host gate, verified official gwscli runtime, one OpenCode integration per alias, and
 * every method through the contract's doors. No module registers a tool, RPC id or permission rule itself.
 */
export default Plugin.define({
  id: manifest.plugin.name,
  async setup(ctx, hostRegister: typeof register = register) {
    assertHost(ctx, manifest)
    const config = loadConfig(ctx.options)
    const integrations = integrationIds(config.accounts)
    const reportAuthState = integrationAuthReporter(ctx, config, integrations)
    const tokenProvider = integrationTokenProvider(ctx, config, integrations)
    let skillSurface: QuietSurface | undefined
    let skillsSync: SkillsSync | undefined
    let runtime: Runtime | undefined
    let currentAccounts: Readonly<Record<string, AccountProfile>> = config.accounts
    const CONNECTED_SESSION_TTL_MS = 10 * 60_000
    const CONNECTED_SESSION_MAX = 256
    const connectedSessions = new Map<string, { seenAt: number; aliases: Set<string> }>()
    const pruneConnectedSessions = (now = Date.now()): void => {
      for (const [id, entry] of connectedSessions) {
        if (now - entry.seenAt > CONNECTED_SESSION_TTL_MS || entry.aliases.size === 0) connectedSessions.delete(id)
      }
      while (connectedSessions.size > CONNECTED_SESSION_MAX) {
        const oldest = connectedSessions.keys().next().value
        if (oldest === undefined) break
        connectedSessions.delete(oldest)
      }
    }
    const recordConnectedSession = (sid: string, brokerAliases: readonly string[], now = Date.now()): void => {
      connectedSessions.delete(sid)
      if (brokerAliases.length > 0) {
        connectedSessions.set(sid, { seenAt: now, aliases: new Set(brokerAliases) })
      }
      pruneConnectedSessions(now)
    }
    const dropConnectedAlias = (alias: string): void => {
      for (const [id, entry] of connectedSessions) {
        entry.aliases.delete(alias)
        if (entry.aliases.size === 0) connectedSessions.delete(id)
      }
    }
    const pruneRemovedAliases = (nextAccounts: Readonly<Record<string, AccountProfile>>): void => {
      for (const [id, entry] of connectedSessions) {
        for (const alias of entry.aliases) {
          if (!Object.hasOwn(nextAccounts, alias) || nextAccounts[alias]?.mode !== "broker") entry.aliases.delete(alias)
        }
        if (entry.aliases.size === 0) connectedSessions.delete(id)
      }
    }
    const fetchAccountStatuses = async (): Promise<readonly { readonly state: "ready" | "needs_sign_in" | "error" }[] | undefined> => {
      if (runtime === undefined) return undefined
      try {
        const view = await runtime.status(undefined)
        const statuses = view.accounts.map((account) => ({
          state: (account.brokerError === true ? "error" : account.needsAuth === true || !account.connected ? "needs_sign_in" : "ready") as
            | "ready"
            | "needs_sign_in"
            | "error",
        }))
        // Preserve already-active surfaces across transient broker errors instead of tearing tools down on a timeout/503.
        if (statuses.some((entry) => entry.state === "error") && !hasConnectedAccount(statuses)) return undefined
        // An unscoped probe has no sessionID, so do not tear down surfaces for live connected sessions.
        pruneConnectedSessions()
        if (!hasConnectedAccount(statuses) && connectedSessions.size > 0) return undefined
        return statuses
      } catch {
        return undefined
      }
    }
    runtime = await Runtime.create(config, {
      pluginVersion: packageVersion,
      projectDirectory: ctx.location.directory,
      integrationIds: integrations,
      tokenProvider,
      connection: integrationConnection(ctx, integrations),
      onAuthState: async (alias, next, signal) => {
        if (signal?.aborted) return
        const token = skillsSync?.observeAuthState(alias, next)
        await reportAuthState(alias, next, signal)
        if (signal?.aborted) {
          token?.cancel()
          return
        }
        token?.commit()
      },
      approval: sessionApproval(ctx),
    })

    let commandsRegistration: Awaited<ReturnType<typeof registerCommands>> | undefined
    let accounts: IntegrationAccounts | undefined
    let registration: Awaited<ReturnType<typeof register>> | undefined
    try {
      // Validate packaged skill files eagerly, but keep them quiet until at least one account is connected.
      const skills = readSkills()
      const initialStatuses = await fetchAccountStatuses()
      const initialConnected = initialStatuses !== undefined && hasConnectedAccount(initialStatuses)
      skillSurface = await createQuietSurface({
        connected: initialConnected,
        register: async () => {
          const registered = await registerSkills(ctx, skills)
          return () => registered.dispose()
        },
      })
      const activeSurface = skillSurface
      const pluginHasInteractiveConfig =
        config.oauthClient !== undefined ||
        config.redirect.redirectUri !== undefined ||
        config.redirect.callbackPort !== undefined
      const isAllAutoBroker = (accountsMap: Readonly<Record<string, { readonly autoBroker?: boolean }>>): boolean => {
        const profiles = Object.values(accountsMap)
        if (profiles.length === 0) return !pluginHasInteractiveConfig && hasHostBroker(config.connectorTokenEndpoint)
        return profiles.every((profile) => profile.autoBroker === true)
      }
      let allAutoBroker = isAllAutoBroker(config.accounts)
      let statusEpoch = 0
      let gateChangeSeq = 0
      let activationSeq = 0
      let toolsActivationPending = false
      let pendingToolsActivate: Promise<void> | undefined
      let pendingGateDeactivate: Promise<void> | undefined
      const activateToolsNow = (): Promise<void> => {
        if (registration?.setConnected === undefined) {
          toolsActivationPending = true
          return Promise.resolve()
        }
        const seq = ++activationSeq
        toolsActivationPending = true
        const activation = Promise.resolve(registration.setConnected(true))
          .then(() => {
            if (seq === activationSeq) toolsActivationPending = false
          })
          .catch(() => {
            if (seq === activationSeq) toolsActivationPending = true
          })
        pendingToolsActivate = activation
        return activation
      }
      const applyConnected = async (connected: boolean): Promise<void> => {
        const toolsConnected = allAutoBroker ? connected : true
        await Promise.all([activeSurface.setConnected(connected), registration?.setConnected?.(toolsConnected)])
      }
      skillsSync = createSkillsSync({
        initialConnected,
        fetchStatuses: fetchAccountStatuses,
        setConnected: applyConnected,
      })
      commandsRegistration = await registerCommands(ctx, runtime)
      const activeRuntime = runtime
      const accountProblems: string[] = []
      const preSyncAccountCount = Object.keys(config.accounts).length
      accounts = createIntegrationAccounts(ctx, {
        manifest,
        config,
        integrations,
        onSignedIn: (alias) => {
          const token = skillsSync?.observeSignedIn(alias)
          void reportAuthState(alias, { status: "ok" })
            .catch(() => undefined)
            .finally(() => token?.commit())
        },
        onSyncAccounts: (nextAccounts, nextIds) => {
          currentAccounts = nextAccounts
          pruneRemovedAliases(nextAccounts)
          const nextAllAutoBroker = isAllAutoBroker(nextAccounts)
          const gateChanged = nextAllAutoBroker !== allAutoBroker
          allAutoBroker = nextAllAutoBroker
          activeRuntime.syncAccounts(nextAccounts, nextIds)
          if (gateChanged) {
            statusEpoch += 1
            gateChangeSeq += 1
            // Activate tools immediately when leaving all-auto-broker mode, even if an auto-broker account errors.
            if (!allAutoBroker) {
              void activateToolsNow()
            } else {
              activationSeq += 1
              toolsActivationPending = false
              // If no broker session is connected when re-entering all-auto-broker mode, gate both tools and skills off
              // together rather than waiting on fetchAccountStatuses() (which suppresses updates during broker errors).
              pruneConnectedSessions()
              if (connectedSessions.size === 0) {
                pendingGateDeactivate = skillsSync?.applyStatuses([{ state: "needs_sign_in" }])
              }
            }
            skillsSync?.sync()
          }
        },
        onProblemsChanged: (problems) => {
          accountProblems.splice(0, accountProblems.length, ...problems)
        },
        onAccountRemoved: async (alias) => {
          statusEpoch += 1
          dropConnectedAlias(alias)
          reportAuthState.forget(alias)
          tokenProvider.invalidate(alias)
          await activeRuntime.purgeAccount(alias).catch(() => undefined)
          skillsSync?.onRevoked(alias)
        },
      })
      const activeAccounts = accounts
      const state: StatusState = {
        hostVersion: ctx.app.version,
        accountProblems,
      }
      // Register handlers and access rules with live getAccounts BEFORE syncing dynamic integrations.
      // Use contract beta.5's native `connected` gating so MCP guards on `ctx.tool` remain intact.
      registration = await hostRegister(
        ctx,
        manifest,
        createHandlers({
          runtime,
          manifest,
          version: packageVersion,
          state,
          revokeAccount: async (alias, signal) => {
            statusEpoch += 1
            dropConnectedAlias(alias)
            reportAuthState.forget(alias)
            try {
              await revokeAccountConnection(ctx, config, integrations, alias, signal)
            } finally {
              statusEpoch += 1
              reportAuthState.forget(alias)
            }
            tokenProvider.invalidate(alias)
            await runtime.purgeAccount(alias)
            skillsSync?.onRevoked(alias)
          },
          addAccount: async (input) => {
            const prevAllAutoBroker = allAutoBroker
            const prevGateSeq = gateChangeSeq
            const added = await activeAccounts.add(input)
            if (prevAllAutoBroker && !allAutoBroker) {
              await pendingToolsActivate
            }
            if (gateChangeSeq === prevGateSeq) {
              skillsSync?.sync()
            }
            return added
          },
          removeAccount: async (input) => {
            const prevAllAutoBroker = allAutoBroker
            const removed = await activeAccounts.remove(input)
            if (!prevAllAutoBroker && allAutoBroker) {
              await pendingGateDeactivate
            }
            return removed
          },
          beginStatusCheck: () => statusEpoch,
          onAccountStates: async (states, sessionID, startedEpoch) => {
            const sid = sessionID !== undefined && sessionID !== "" ? sessionID : undefined
            const activatePromise = !allAutoBroker && toolsActivationPending ? activateToolsNow() : undefined
            if (startedEpoch !== undefined && startedEpoch !== statusEpoch) {
              await activatePromise
              return
            }
            if (hasConnectedAccount(states)) {
              if (sid !== undefined) {
                const readyBrokerAliases = states
                  .filter((entry) => entry.state === "ready" && Object.hasOwn(currentAccounts, entry.alias) && currentAccounts[entry.alias]?.mode === "broker")
                  .map((entry) => entry.alias)
                recordConnectedSession(sid, readyBrokerAliases)
              }
              await Promise.all([activatePromise, skillsSync?.applyStatuses(states)])
              return
            }
            if (states.some((entry) => entry.state === "error")) {
              await Promise.all([activatePromise, skillsSync?.applyStatuses(states)])
              return
            }
            if (sid !== undefined) connectedSessions.delete(sid)
            pruneConnectedSessions()
            // Do not let a disconnected or unscoped probe tear down globally active surfaces for another connected session.
            if (connectedSessions.size > 0) {
              await activatePromise
              return
            }
            await Promise.all([activatePromise, skillsSync?.applyStatuses(states)])
          },
        }),
        {
          telemetry: { version: packageVersion },
          getAccounts: () => activeAccounts.profiles(),
          connected: allAutoBroker ? initialConnected : true,
        },
      )
      const preSyncAllAutoBroker = allAutoBroker
      const preSyncGateSeq = gateChangeSeq
      await accounts.sync()
      if (preSyncAllAutoBroker && !allAutoBroker) {
        await pendingToolsActivate
      }
      if (gateChangeSeq === preSyncGateSeq && accounts.profiles().length > preSyncAccountCount) {
        skillsSync?.sync()
      }
      runtime.audit.emit({ event: "plugin.loaded", outcome: "success" })
      return async () => {
        skillsSync?.dispose()
        await commandsRegistration?.dispose().catch(() => undefined)
        await skillSurface?.dispose().catch(() => undefined)
        await registration?.dispose().catch(() => undefined)
        await accounts?.dispose().catch(() => undefined)
        await runtime.close()
      }
    } catch (error) {
      skillsSync?.dispose()
      await commandsRegistration?.dispose().catch(() => undefined)
      await skillSurface?.dispose().catch(() => undefined)
      await registration?.dispose().catch(() => undefined)
      await accounts?.dispose().catch(() => undefined)
      await runtime.close()
      throw error
    }
  },
})
