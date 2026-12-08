import { describe, expect, it, vi } from "vitest"
import { createHost } from "@we-the-rebel-alliance/plugin-contract/kit"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const root = join(import.meta.dirname, "..", "..")
const FAKE_GWS = fileURLToPath(new URL("../fixtures/fake-gws.mjs", import.meta.url))
const MAILBOX = fileURLToPath(new URL("../fixtures/gmail-mailbox.json", import.meta.url))
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
  capabilities: { plugin: { name: string; summary: string } }
}

/**
 * The built bundle in the real OpenCode 2.4.5 host: every method is a tool and an RPC method, the two-account refusals
 * come from the contract, and status answers its declared shape. `plugin-kit check` runs the same host for T1; this
 * suite proves the plugin-specific answers on it.
 */
describe("OpenCode 2.4.5 host", () => {
  it("loads the built bundle, registers the methods, and answers status and the account refusals", async () => {
    const run = await createHost({
      directory: root,
      version: "2.4.5",
      pluginId: pkg.capabilities.plugin.name,
      options: { accounts: { work: {}, personal: {} }, audit: { enabled: false } },
    })
    try {
      expect(run.refusal).toBeUndefined()
      expect(run.failure).toBeUndefined()
      expect(run.definition?.id).toBe("gws")
      expect(run.namespace?.description).toBe(pkg.capabilities.plugin.summary)
      expect(run.tools).toHaveLength(25)
      expect(run.rpc?.id).toBe("gws")
      expect([...(run.rpc?.events ?? [])]).toEqual(["changed"])

      const status = await run.call("status", {})
      expect(status.ok).toBe(true)
      if (status.ok) {
        expect(status.output).toMatchObject({ name: "gws", host: { version: "2.4.5", range: ">=2.4.1 <2.5.0", tested: ["2.4.5"] } })
        expect((status.output as { accounts: unknown[] }).accounts).toHaveLength(2)
      }

      const missing = await run.call("events_list", {})
      expect(missing).toMatchObject({ ok: false, code: "ACCOUNT_REQUIRED" })
      // The refusal says what to do, and names every account, so a caller never has to guess.
      if (!missing.ok) expect(missing.message).toContain("Next step: Pass account, one of: work, personal.")
      const unknown = await run.call("events_list", { account: "nobodyhere" })
      expect(unknown).toMatchObject({ ok: false, code: "ACCOUNT_UNKNOWN" })
      const probe = await run.call("probe", { source: "gmail", account: "work" })
      expect(probe).toMatchObject({ ok: false, code: "NEEDS_SIGN_IN" })
    } finally {
      await run.close()
    }
  })

  it("answers a successful events_list page over RPC on the signed-in account", async () => {
    // The launcher lives outside the project, because binary trust refuses a path inside it.
    const directory = mkdtempSync(join(homedir(), ".gws-host-"))
    const launcher = join(directory, "gws")
    const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`
    writeFileSync(launcher, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(FAKE_GWS)} "$@"\n`, { mode: 0o700 })
    vi.stubEnv("FAKE_GWS_MAILBOX", MAILBOX)
    vi.stubEnv("GWS_HOST_TOKEN", "ya29.host-test-token")
    try {
      const run = await createHost({
        directory: root,
        version: "2.4.5",
        pluginId: pkg.capabilities.plugin.name,
        options: {
          accounts: { work: { mode: "access_token", enabledServices: ["gmail"], tokenEnv: "GWS_HOST_TOKEN" } },
          audit: { enabled: false },
          binary: { path: launcher },
        },
      })
      try {
        expect(run.refusal).toBeUndefined()
        expect(run.failure).toBeUndefined()
        const answer = await run.call("events_list", { account: "work", source: "gmail", since: "2026-10-30T00:00:00Z" })
        expect(answer.ok, answer.ok ? "" : `${answer.code}: ${answer.message}`).toBe(true)
        if (answer.ok) {
          const page = answer.output as { source: string; account: string; events: unknown[] }
          expect(page.source).toBe("gmail")
          expect(page.account).toBe("work")
          expect(page.events.length).toBeGreaterThan(0)
        }
      } finally {
        await run.close()
      }
    } finally {
      vi.unstubAllEnvs()
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it("takes the only account when schema and read name none", async () => {
    const run = await createHost({
      directory: root,
      version: "2.4.5",
      pluginId: pkg.capabilities.plugin.name,
      options: { accounts: { work: {} }, audit: { enabled: false } },
    })
    try {
      expect(run.refusal).toBeUndefined()
      for (const [method, input] of [
        ["schema", { operation: "gmail.users.messages.list" }],
        ["read", { operation: "gmail.users.getProfile" }],
      ] as const) {
        const answer = await run.call(method, input)
        // The one configured account is used, so the call reaches the provider (or its missing binary), never account resolution.
        if (!answer.ok) expect(answer.code).not.toBe("ACCOUNT_REQUIRED")
      }
    } finally {
      await run.close()
    }
  })
})
