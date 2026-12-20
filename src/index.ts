import { Plugin } from "@opencode/plugin"
import { assertHost, register } from "@we-the-rebel-alliance/plugin-contract/register"
import { integrationAuthReporter, integrationConnection, integrationTokenProvider, registerMcpAccounts, revokeAccountConnection } from "./accounts.js"
import { registerCommands } from "./commands.js"
import { createHandlers, type StatusState } from "./handlers/index.js"
import { manifest, packageVersion } from "./manifest.js"
import { loadConfig } from "./provider/domain/config.js"
import { integrationIds } from "./provider/auth/google.js"
import { GmailMcpStateTracker } from "./provider/auth/mcp-state.js"
import { Runtime } from "./provider/index.js"
import { registerSkills } from "./skills.js"

/**
 * The plugin's one `register` call: the host gate, the provider, one Gmail MCP server per alias, and every method
 * through the contract's doors. No module registers a tool, an RPC id or a permission rule itself.
 */
export default Plugin.define({
  id: manifest.plugin.name,
  async setup(ctx) {
    assertHost(ctx, manifest)
    const config = loadConfig(ctx.options)
    // Filled as OpenCode creates each alias's MCP server integration; the provider reads the same map.
    const integrations = new Map<string, string>()
    // Shared live MCP server state: setup's poller and events refresh it, the runtime and status read it.
    const mcpState = new GmailMcpStateTracker(integrationIds(config.accounts))
    const reportAuthState = integrationAuthReporter(ctx, config, integrations)
    const runtime = await Runtime.create(config, {
      pluginVersion: packageVersion,
      projectDirectory: ctx.location.directory,
      integrationIds: integrations,
      tokenProvider: integrationTokenProvider(ctx, config, integrations),
      connection: integrationConnection(ctx, integrations, config),
      onAuthState: reportAuthState,
      mcpStatus: (alias) => mcpState.status(alias),
    })

    let skillsRegistration: Awaited<ReturnType<typeof registerSkills>> | undefined
    let commandsRegistration: Awaited<ReturnType<typeof registerCommands>> | undefined
    let accounts: Awaited<ReturnType<typeof registerMcpAccounts>> | undefined
    let registration: Awaited<ReturnType<typeof register>> | undefined
    try {
      skillsRegistration = await registerSkills(ctx)
      commandsRegistration = await registerCommands(ctx, runtime)
      accounts = await registerMcpAccounts(ctx, {
        manifest,
        config,
        integrations,
        mcpState,
        onSignedIn: (alias) => {
          // Clearing the integration's own needs_auth state is the whole job: the host owns the connection record and
          // the audit catalogue has no sign-in event, so nothing is emitted here. A failed clear is not a failed
          // sign-in, and the callback that carries the token must never see it.
          void reportAuthState(alias, { status: "ok" }).catch(() => undefined)
        },
      })
      const state: StatusState = {
        hostVersion: ctx.app.version,
        accountProblems: [...accounts.problems()],
      }
      registration = await register(
        ctx,
        manifest,
        createHandlers({
          runtime,
          manifest,
          version: packageVersion,
          state,
          revokeAccount: (alias, signal) => revokeAccountConnection(ctx, config, integrations, alias, signal),
        }),
        {
          telemetry: { version: packageVersion },
        },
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
