import { createHash } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { randomUUID } from "node:crypto"
import { afterAll, beforeEach, describe, expect, it } from "vitest"
import { register } from "@we-the-rebel-alliance/plugin-contract/register"
import { createHandlers } from "../../src/handlers/index.js"
import { manifest, packageVersion } from "../../src/manifest.js"
import { offersWrite, signInForm, signInScopes } from "../../src/provider/auth/form.js"
import { loadConfig } from "../../src/provider/domain/config.js"
import { requestedScopes, serviceScopes } from "../../src/provider/domain/scopes.js"
import { Runtime } from "../../src/provider/index.js"
import { installFakeGwscli } from "../support/fake.js"
import { grantLedger, registerHost } from "../support/register-host.js"

/**
 * Two synthetic interactive aliases prove account selection, owner and scope readback, expiry and revocation without
 * falling through to the other alias. The provider is the synthetic fake gwscli with hashed synthetic tokens only.
 */

const fake = installFakeGwscli()
const scratch = mkdtempSync(join(tmpdir(), "gws-account-isolation-"))
const logPath = join(fake.directory, "account-calls.jsonl")
const statePath = join(fake.directory, "account-state.jsonl")
const ALLOW = [{ action: "*", resource: "*", effect: "allow" as const }]
const SERVICES = ["gmail", "calendar", "chat", "drive", "docs", "sheets", "slides", "tasks", "people"]
const TOKENS = { work: "synthetic-work-account-token", personal: "synthetic-personal-account-token" } as const
const tagOf = (token: string) => createHash("sha256").update(token).digest("hex").slice(0, 12)

function logs(): { argv: string[]; tokenTag?: string | null }[] {
  if (!existsSync(logPath)) return []
  const text = readFileSync(logPath, "utf8").trim()
  return text === "" ? [] : text.split("\n").map((line) => JSON.parse(line) as { argv: string[]; tokenTag?: string | null })
}

function effects(): { operation: string; tokenTag?: string | null; flags?: Record<string, unknown> }[] {
  if (!existsSync(statePath)) return []
  const text = readFileSync(statePath, "utf8").trim()
  return text === "" ? [] : text.split("\n").map((line) => JSON.parse(line) as { operation: string; tokenTag?: string | null; flags?: Record<string, unknown> })
}

type LiveAccount = { connected: boolean; token?: string; grantedScopes: string[]; email: string; access: "read" | "write" }

async function world(initialLive: Record<string, LiveAccount>) {
  const live = new Map<string, LiveAccount>(Object.entries(initialLive))
  const revoked: string[] = []
  const config = loadConfig(
    {
      accounts: {
        work: { mode: "interactive", enabledServices: SERVICES, access: "write", domains: ["example.test"] },
        personal: { mode: "interactive", enabledServices: ["gmail"], access: "read", domains: ["example.test"] },
      },
      binary: { path: fake.binary },
      audit: { enabled: false },
      execution: { allowedReadRoots: [scratch], allowedWriteRoots: [scratch] },
    },
    {},
  )
  const runtime = await Runtime.create(config, {
    pluginVersion: packageVersion,
    projectDirectory: "/home/example/project",
    env: { FAKE_GWSCLI_LOG: logPath, FAKE_GWSCLI_STATE: statePath },
    tokenProvider: async (account) => {
      const held = live.get(account)
      return held?.connected && held.token !== undefined ? { access: held.token, grantedScopes: held.grantedScopes } : undefined
    },
    connection: async (account) => {
      const held = live.get(account)
      if (held === undefined || !held.connected) return { connected: false, needsAuth: true }
      return { connected: true, needsAuth: false, signIn: { access: held.access, grantedScopes: held.grantedScopes, email: held.email } }
    },
    approval: async () => "ALLOW_ONCE",
  })
  const handlers = createHandlers({
    runtime,
    manifest,
    version: packageVersion,
    state: { hostVersion: "2.6.7", accountProblems: [] },
    revokeAccount: async (alias) => {
      revoked.push(alias)
      const held = live.get(alias)
      if (held !== undefined) live.set(alias, { ...held, connected: false, token: undefined })
      await runtime.purgeAccount(alias)
    },
  })
  const host = registerHost({ permissions: ALLOW })
  const ledger = grantLedger()
  const registration = await register(host.context, manifest, handlers, {
    execution: { path: join(scratch, `journal-${randomUUID()}.sqlite`) },
    telemetry: { path: join(scratch, "events.jsonl"), version: packageVersion },
    grant: { keys: { keys: {} }, audience: "@we-the-rebel-alliance/gws-plugin", store: ledger.store },
  })
  return {
    host,
    runtime,
    live,
    revoked,
    call: (method: string, input: Record<string, unknown>) => host.call(method, { input, consumer: "consumer:test" }),
    async close() {
      await registration.dispose()
      await runtime.close()
    },
  }
}

const FULL_WRITE = requestedScopes(SERVICES, "write")
const PERSONAL_READ = requestedScopes(["gmail"], "read")

beforeEach(() => {
  rmSync(logPath, { force: true })
  rmSync(statePath, { force: true })
})

afterAll(() => {
  fake.cleanup()
  rmSync(scratch, { recursive: true, force: true })
})

describe("two-account selection, expiry and revocation", () => {
  it("reports each alias's owner and granted scopes, sends only the selected token, and never falls through after expiry or revoke", async () => {
    const plugin = await world({
      work: { connected: true, token: TOKENS.work, grantedScopes: FULL_WRITE, email: "work-owner@example.test", access: "write" },
      personal: { connected: true, token: TOKENS.personal, grantedScopes: PERSONAL_READ, email: "personal-owner@example.test", access: "read" },
    })
    try {
      const status = (await plugin.call("status", {})) as {
        accounts: { alias: string; state: string; owner?: { id: string; label: string } }[]
      }
      expect(status.accounts.map((entry) => [entry.alias, entry.state, entry.owner?.id])).toEqual([
        ["work", "ready", "mailto:work-owner@example.test"],
        ["personal", "ready", "mailto:personal-owner@example.test"],
      ])

      const workProbe = (await plugin.call("probe", { account: "work" })) as {
        account: string
        owner: { id: string }
        scopes: string[]
      }
      expect(workProbe).toMatchObject({ account: "work", owner: { id: "mailto:work-owner@example.test" } })
      expect(workProbe.scopes).toEqual([...FULL_WRITE])
      const personalProbe = (await plugin.call("probe", { account: "personal" })) as {
        account: string
        owner: { id: string }
        scopes: string[]
      }
      expect(personalProbe).toMatchObject({ account: "personal", owner: { id: "mailto:personal-owner@example.test" } })
      expect(personalProbe.scopes).toEqual([...PERSONAL_READ])

      const workRead = (await plugin.call("read", {
        account: "work",
        operation: "gmail.search_threads",
        input: { query: "in:inbox" },
      })) as { account: string }
      expect(workRead.account).toBe("work")
      expect(logs().at(-1)).toMatchObject({ tokenTag: tagOf(TOKENS.work) })

      const personalRead = (await plugin.call("read", {
        account: "personal",
        operation: "gmail.search_threads",
        input: { query: "in:inbox" },
      })) as { account: string }
      expect(personalRead.account).toBe("personal")
      expect(logs().at(-1)).toMatchObject({ tokenTag: tagOf(TOKENS.personal) })

      // Expire the selected work alias. Reads and commits for work must refuse without calling gwscli with personal's token.
      plugin.live.set("work", { ...plugin.live.get("work")!, connected: false, token: undefined })
      const beforeExpiry = logs().length
      await expect(
        plugin.call("read", { account: "work", operation: "gmail.search_threads", input: { query: "in:inbox" } }),
      ).rejects.toMatchObject({ code: "NEEDS_SIGN_IN" })
      expect(logs().length).toBe(beforeExpiry)
      const plan = (await plugin.call("plan_write", {
        account: "work",
        operation: "drive.create_file",
        input: { title: "Expired plan" },
      })) as { planId: string }
      await expect(plugin.call("commit_write", { planId: plan.planId })).rejects.toMatchObject({ code: "NEEDS_SIGN_IN" })
      expect(logs().length).toBe(beforeExpiry)
      expect(effects()).toEqual([])
      expect(logs().slice(beforeExpiry).some((entry) => entry.tokenTag === tagOf(TOKENS.personal))).toBe(false)

      // The personal sibling still works on its own token.
      await plugin.call("read", { account: "personal", operation: "gmail.search_threads", input: { query: "in:inbox" } })
      expect(logs().at(-1)).toMatchObject({ tokenTag: tagOf(TOKENS.personal) })

      // Revoke only work through plan_revoke and commit_revoke; work remains refused and personal remains independent.
      plugin.live.set("work", { ...plugin.live.get("work")!, connected: true, token: TOKENS.work })
      const revokePlan = (await plugin.call("plan_revoke", { account: "work" })) as {
        planId: string
        output: { account: string; revoked: boolean }
        changes: string[]
      }
      expect(revokePlan.output).toEqual({ account: "work", revoked: true })
      expect(revokePlan.changes.join(" ")).toContain('"work" only')
      const revokeCommit = (await plugin.call("commit_revoke", { planId: revokePlan.planId })) as {
        output: { account: string; revoked: boolean }
      }
      expect(revokeCommit.output).toEqual({ account: "work", revoked: true })
      expect(plugin.revoked).toEqual(["work"])
      // Replaying the revoke plan repeats the stored answer without revoking again.
      await expect(plugin.call("commit_revoke", { planId: revokePlan.planId })).resolves.toEqual(revokeCommit)
      expect(plugin.revoked).toEqual(["work"])

      const beforeRevokedRead = logs().length
      await expect(
        plugin.call("read", { account: "work", operation: "gmail.search_threads", input: { query: "in:inbox" } }),
      ).rejects.toMatchObject({ code: "NEEDS_SIGN_IN" })
      expect(logs().length).toBe(beforeRevokedRead)
      expect(logs().slice(beforeRevokedRead).some((entry) => entry.tokenTag === tagOf(TOKENS.personal))).toBe(false)
      await plugin.call("read", { account: "personal", operation: "gmail.search_threads", input: { query: "in:inbox" } })
      expect(logs().at(-1)).toMatchObject({ tokenTag: tagOf(TOKENS.personal) })
    } finally {
      await plugin.close()
    }
  })

  it("shows the selected rights and seven described sign-in fields without offering write above a read-only ceiling", () => {
    const readProfile = loadConfig(
      { accounts: { work: { mode: "interactive", enabledServices: ["gmail", "drive"], access: "read" } }, audit: { enabled: false } },
      {},
    ).accounts["work"]!
    const readForm = signInForm("work", readProfile, undefined)
    const access = readForm.find((field) => field.key === "access") as {
      description: string
      options: { value: string; label: string; description: string }[]
    }
    expect(readForm).toHaveLength(7)
    expect(readForm.map((field) => field.key)).toEqual([
      "clientId",
      "clientSecret",
      "access",
      "confirmWrite",
      "clientJson",
      "redirectUri",
      "callbackPort",
    ])
    for (const field of readForm) {
      expect(field.description?.trim(), field.key).toBeTruthy()
    }
    expect(offersWrite(readProfile)).toBe(false)
    expect(access.options.map((option) => option.value)).toEqual(["read"])
    expect(access.options[0]?.label).toBe("Read-only")
    expect(access.options[0]?.description).toBe(`Requests: ${signInScopes(readProfile, "read").join(" ")}`)
    const readScopes = signInScopes(readProfile, "read")
    expect(readScopes).toContain(serviceScopes("gmail").read[0])
    expect(readScopes).not.toContain(`${"https://www.googleapis.com/auth/"}gmail.send`)
    expect(readScopes).not.toContain(serviceScopes("drive").write[0])

    const writeProfile = loadConfig(
      { accounts: { work: { mode: "interactive", enabledServices: ["gmail", "drive"], access: "write" } }, audit: { enabled: false } },
      {},
    ).accounts["work"]!
    const writeForm = signInForm("work", writeProfile, undefined)
    expect(writeForm).toHaveLength(7)
    for (const field of writeForm) expect(field.description?.trim(), field.key).toBeTruthy()
    const writeAccess = writeForm.find((field) => field.key === "access") as {
      options: { value: string; label: string; description: string }[]
    }
    expect(writeAccess.options.map((option) => option.value)).toEqual(["read", "write"])
    expect(writeAccess.options[0]?.description).toBe(`Requests: ${signInScopes(writeProfile, "read").join(" ")}`)
    expect(writeAccess.options[1]?.label).toBe("Read and write")
    expect(writeAccess.options[1]?.description).toBe(`Requests: ${signInScopes(writeProfile, "write").join(" ")}`)
    const writeScopes = signInScopes(writeProfile, "write")
    expect(writeScopes).toContain(`${"https://www.googleapis.com/auth/"}gmail.send`)
    expect(writeScopes).toEqual([...requestedScopes(["gmail", "drive"], "write")])
    const confirm = writeForm.find((field) => field.key === "confirmWrite") as { title: string }
    expect(confirm.title).toMatch(/^I understand this grants write access to: /)
    expect(confirm.title).toContain("gmail.send")
    expect(confirm.title).toContain("drive.file")
  })
})
