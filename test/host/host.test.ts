import { createHost } from "@we-the-rebel-alliance/plugin-contract/kit"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { installFakeGwscli } from "../support/fake.js"

const root = join(import.meta.dirname, "..", "..")
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
  capabilities: { plugin: { name: string; summary: string } }
}

describe("OpenCode 2.6.4 host", () => {
  it("loads the built bundle and answers status and account refusals", async () => {
    const run = await createHost({
      directory: root,
      version: "2.6.4",
      pluginId: pkg.capabilities.plugin.name,
      options: { accounts: { work: {}, personal: {} }, audit: { enabled: false } },
    })
    try {
      expect(run.refusal).toBeUndefined()
      expect(run.failure).toBeUndefined()
      expect(run.definition?.id).toBe("gws")
      expect(run.namespace?.description).toBe(pkg.capabilities.plugin.summary)
      expect(run.tools).toHaveLength(67)
      expect(run.rpc?.id).toBe("gws")
      expect([...(run.rpc?.events ?? [])]).toEqual(["changed"])
      const status = await run.call("status", {})
      expect(status.ok).toBe(true)
      if (status.ok) {
        expect(status.output).toMatchObject({ name: "gws", host: { version: "2.6.4", range: ">=2.5.1 <2.7.0", tested: ["2.6.4"] } })
        expect((status.output as { accounts: unknown[] }).accounts).toHaveLength(2)
      }
      const missing = await run.call("read", { operation: "gmail.search_threads" })
      expect(missing).toMatchObject({ ok: false, code: "ACCOUNT_REQUIRED" })
      const unknown = await run.call("read", { account: "nobodyhere", operation: "gmail.search_threads" })
      expect(unknown).toMatchObject({ ok: false, code: "ACCOUNT_UNKNOWN" })
      const probe = await run.call("probe", { account: "work" })
      expect(probe).toMatchObject({ ok: false, code: "NEEDS_SIGN_IN" })
    } finally {
      await run.close()
    }
  })

  it("reads through the synthetic fake gwscli with an environment token", async () => {
    const fake = installFakeGwscli()
    const log = join(fake.directory, "host-calls.jsonl")
    writeFileSync(log, "")
    process.env["GWS_HOST_VALUE"] = "synthetic"
    process.env["FAKE_GWSCLI_LOG"] = log
    try {
      const run = await createHost({
        directory: root,
        version: "2.6.4",
        pluginId: pkg.capabilities.plugin.name,
        options: {
          accounts: { work: { mode: "access_token", enabledServices: ["gmail", "drive"], tokenEnv: "GWS_HOST_VALUE" } },
          audit: { enabled: false },
          binary: { path: fake.binary },
        },
      })
      try {
        expect(run.refusal).toBeUndefined()
        expect(run.failure).toBeUndefined()
        const answer = await run.call("read", { account: "work", operation: "gmail.search_threads", input: { query: "synthetic" } })
        expect(answer.ok, answer.ok ? "" : `${answer.code}: ${answer.message}`).toBe(true)
        if (answer.ok) expect(answer.output).toMatchObject({ ok: true, account: "work", operation: "gmail.search_threads" })
        const planned = await run.call("plan_write", { account: "work", operation: "drive.create_file", input: { title: "Synthetic" } })
        expect(planned.ok, planned.ok ? "" : `${planned.code}: ${planned.message}`).toBe(true)
        if (planned.ok) expect((planned.output as { method: string }).method).toBe("commit_write")
      } finally {
        await run.close()
      }
    } finally {
      delete process.env["GWS_HOST_VALUE"]
      delete process.env["FAKE_GWSCLI_LOG"]
      fake.cleanup()
    }
  })
})
