import { Plugin } from "@opencode/plugin"
import { assertHost, register } from "@we-the-rebel-alliance/plugin-contract/register"
import { integrationAuthReporter, integrationConnection, integrationTokenProvider, registerIntegrationAccounts, revokeAccountConnection } from "./accounts.js"
import { sessionApproval } from "./approval.js"
import { registerCommands } from "./commands.js"
import { createHandlers, type StatusState } from "./handlers/index.js"
import { manifest, packageVersion } from "./manifest.js"
import { loadConfig } from "./provider/domain/config.js"
import { integrationIds } from "./provider/auth/google.js"
import { Runtime } from "./provider/index.js"
import { registerSkills } from "./skills.js"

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
    const runtime = await Runtime.create(config, {
      pluginVersion: packageVersion,
      projectDirectory: ctx.location.directory,
      integrationIds: integrations,
      tokenProvider: integrationTokenProvider(ctx, config, integrations),
      connection: integrationConnection(ctx, integrations),
      onAuthState: reportAuthState,
      approval: sessionApproval(ctx),
    })

    let skillsRegistration: Awaited<ReturnType<typeof registerSkills>> | undefined
    let commandsRegistration: Awaited<ReturnType<typeof registerCommands>> | undefined
    let accounts: Awaited<ReturnType<typeof registerIntegrationAccounts>> | undefined
    let registration: Awaited<ReturnType<typeof register>> | undefined
    try {
      skillsRegistration = await registerSkills(ctx)
      commandsRegistration = await registerCommands(ctx, runtime)
      accounts = await registerIntegrationAccounts(ctx, {
        manifest,
        config,
        onSignedIn: (alias) => {
          void reportAuthState(alias, { status: "ok" }).catch(() => undefined)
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
          },
        }),
        { telemetry: { version: packageVersion } },
      )
      runtime.audit.emit({ event: "plugin.loaded", outcome: "success" })
      return async () => {
        await commandsRegistration?.dispose().catch(() => undefined)
        await skillsRegistration?.dispose().catch(() => undefined)
        await registration?.dispose().catch(() => undefined)
        await accounts?.dispose().catch(() => undefined)
        await runtime.close()
      }
    } catch (error) {
      await commandsRegistration?.dispose().catch(() => undefined)
      await skillsRegistration?.dispose().catch(() => undefined)
      await registration?.dispose().catch(() => undefined)
      await accounts?.dispose().catch(() => undefined)
      await runtime.close()
      throw error
    }
  },
})
