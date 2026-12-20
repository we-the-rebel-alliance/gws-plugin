import { describe, expect, it } from "vitest"
import { registerCommands, type CommandContext } from "../../src/commands.js"
import { GwsError } from "../../src/provider/domain/errors.js"

interface AddedCommand {
  name: string
  description?: string
  execute: (input: { sessionID: string }) => Promise<void>
}

function fakeContext() {
  const commands: AddedCommand[] = []
  const synthetic: Array<Record<string, unknown>> = []
  let disposed = 0
  const ctx = {
    command: {
      transform: async (callback: (editor: { add: (definition: AddedCommand) => void }) => void) => {
        callback({ add: (definition) => commands.push(definition) })
        return { dispose: async () => { disposed += 1 } }
      },
    },
    session: {
      synthetic: async (input: Record<string, unknown>) => {
        synthetic.push(input)
      },
    },
  } as unknown as CommandContext
  return { ctx, commands, synthetic, disposed: () => disposed }
}

describe("/gws-install command", () => {
  it("prints the verified version and path from runtime.install", async () => {
    const fake = fakeContext()
    const registration = await registerCommands(fake.ctx, {
      install: async () => ({ path: "/cache/native/v0.0.11/gws/linux-x64-gnu/gws", version: "gws 0.22.5" }),
    })
    expect(fake.commands).toHaveLength(1)
    expect(fake.commands[0]).toMatchObject({ name: "gws-install" })
    expect(fake.commands[0]!.description).toMatch(/download and verify/)
    await fake.commands[0]!.execute({ sessionID: "ses_install" })
    expect(fake.synthetic).toEqual([
      {
        sessionID: "ses_install",
        text: "gws 0.22.5 is installed and verified at /cache/native/v0.0.11/gws/linux-x64-gnu/gws.",
        description: "gws installed",
        resume: false,
      },
    ])
    await registration.dispose()
    expect(fake.disposed()).toBe(1)
  })

  it("prints the refusal message when runtime.install fails", async () => {
    const fake = fakeContext()
    const refusal = new GwsError("GWS_UNAVAILABLE", "gws is not installed yet, and automatic download is disabled at access \"read-only\"", {
      next: 'Run /gws-install, which downloads and verifies it, or set "binary.path" to an absolute path to a gws 0.22.5 executable.',
      keepCase: true,
    })
    await registerCommands(fake.ctx, {
      install: async () => {
        throw refusal
      },
    })
    await fake.commands[0]!.execute({ sessionID: "ses_install" })
    expect(fake.synthetic).toEqual([
      {
        sessionID: "ses_install",
        text: refusal.message,
        description: "gws not installed",
        resume: false,
      },
    ])
  })
})
