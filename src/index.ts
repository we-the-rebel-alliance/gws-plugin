import { Plugin } from "@opencode/plugin"
import { createQuietSurface, hasConnectedAccount, type QuietSurface } from "@we-the-rebel-alliance/plugin-contract/accounts"
import { assertHost, register } from "@we-the-rebel-alliance/plugin-contract/register"
import { integrationAuthReporter, integrationConnection, integrationTokenProvider, registerIntegrationAccounts, revokeAccountConnection } from "./accounts.js"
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
    let skillSurface: QuietSurface | undefined
    let skillsSync: SkillsSync | undefined
    let runtime: Runtime | undefined
    const fetchAccountStatuses = async (): Promise<readonly { readonly state: "ready" | "needs_sign_in" | "error" }[] | undefined> => {
      if (runtime === undefined) return undefined
      try {
        const view = await runtime.status(undefined)
        return view.accounts.map((account) => ({
          state: account.brokerError === true ? "error" : account.needsAuth === true || !account.connected ? "needs_sign_in" : "ready",
        }))
      } catch {
        return undefined
      }
    }
    runtime = await Runtime.create(config, {
      pluginVersion: packageVersion,
      projectDirectory: ctx.location.directory,
      integrationIds: integrations,
      tokenProvider: integrationTokenProvider(ctx, config, integrations),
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
    let accounts: Awaited<ReturnType<typeof registerIntegrationAccounts>> | undefined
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
      skillsSync = createSkillsSync({
        initialConnected,
        fetchStatuses: fetchAccountStatuses,
        setConnected: (connected) => activeSurface.setConnected(connected),
      })
      commandsRegistration = await registerCommands(ctx, runtime)
      accounts = await registerIntegrationAccounts(ctx, {
        manifest,
        config,
        onSignedIn: (alias) => {
          const token = skillsSync?.observeSignedIn(alias)
          void reportAuthState(alias, { status: "ok" })
            .catch(() => undefined)
            .finally(() => token?.commit())
        },
      })
      const state: StatusState = {
        hostVersion: ctx.app.version,
        accountProblems: [...accounts.problems()],
      }
      registration = await hostRegister(
        ctx,
        manifest,
        createHandlers({
          runtime,
          manifest,
          version: packageVersion,
          state,
          revokeAccount: async (alias, signal) => {
            await revokeAccountConnection(ctx, config, integrations, alias, signal)
            await runtime.purgeAccount(alias)
            skillsSync?.onRevoked(alias)
          },
        }),
        { telemetry: { version: packageVersion } },
      )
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
