/**
 * The plugin's slash commands: `/gws-install`. A command is a host surface, not a contract method: it posts a synthetic
 * message into the session and never calls a Google API. The person typed it, so it may download the binary even at
 * read-only or ask-changes.
 */
import type { Plugin } from "@opencode/plugin"
import type { Runtime } from "./provider/index.js"

/** The context the command registration needs: the command transform and the session synthetic message door. */
export type CommandContext = Pick<Plugin.Context, "command" | "session">

export const INSTALL_COMMAND = {
  name: "gws-install",
  description: "Google Workspace: download and verify the gws binary for this platform",
} as const

export async function registerCommands(
  ctx: CommandContext,
  runtime: Pick<Runtime, "install">,
): Promise<Awaited<ReturnType<Plugin.Context["command"]["transform"]>>> {
  return ctx.command.transform((editor) => {
    editor.add({
      ...INSTALL_COMMAND,
      execute: async ({ sessionID }) => {
        let text: string
        let description: string
        try {
          const installed = await runtime.install()
          text = `${installed.version} is installed and verified at ${installed.path}.`
          description = "gws installed"
        } catch (error) {
          text = error instanceof Error ? error.message : String(error)
          description = "gws not installed"
        }
        await ctx.session.synthetic({ sessionID, text, description, resume: false })
      },
    })
  })
}
