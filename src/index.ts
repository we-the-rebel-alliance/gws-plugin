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
      const isAllAutoBroker = (accountsMap: Readonly<Record<string, { readonly autoBroker?: boolean }>>): boolean => {
        const profiles = Object.values(accountsMap)
        return profiles.length > 0 && profiles.every((profile) => profile.autoBroker === true)
      }
      let allAutoBroker = isAllAutoBroker(config.accounts)
      let gateChangeSeq = 0
      let toolsActivationPending = false
      let pendingToolsActivate: Promise<void> | undefined
      const connectedSessions = new Set<string>()
      const activateToolsNow = (): Promise<void> => {
        toolsActivationPending = true
        const activation = Promise.resolve(registration?.setConnected?.(true))
          .then(() => {
            toolsActivationPending = false
          })
          .catch(() => {
            toolsActivationPending = true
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
          const nextAllAutoBroker = isAllAutoBroker(nextAccounts)
          const gateChanged = nextAllAutoBroker !== allAutoBroker
          allAutoBroker = nextAllAutoBroker
          activeRuntime.syncAccounts(nextAccounts, nextIds)
          if (gateChanged) {
            gateChangeSeq += 1
            // Activate tools immediately when leaving all-auto-broker mode, even if an auto-broker account errors.
            if (!allAutoBroker) void activateToolsNow()
            skillsSync?.sync()
          }
        },
        onProblemsChanged: (problems) => {
          accountProblems.splice(0, accountProblems.length, ...problems)
        },
        onAccountRemoved: async (alias) => {
          connectedSessions.clear()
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
            connectedSessions.clear()
            reportAuthState.forget(alias)
            try {
              await revokeAccountConnection(ctx, config, integrations, alias, signal)
            } finally {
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
          removeAccount: async (input) => activeAccounts.remove(input),
          onAccountStates: (states, sessionID) => {
            if (!allAutoBroker) {
              if (toolsActivationPending) return activateToolsNow()
              return
            }
            if (hasConnectedAccount(states)) {
              if (sessionID !== undefined) connectedSessions.add(sessionID)
              return skillsSync?.applyStatuses(states)
            }
            if (states.some((entry) => entry.state === "error")) {
              return skillsSync?.applyStatuses(states)
            }
            if (sessionID !== undefined) {
              connectedSessions.delete(sessionID)
              // Do not let a disconnected session tear down globally active tools/skills for another connected session.
              if (connectedSessions.size > 0) return
            }
            return skillsSync?.applyStatuses(states)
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
