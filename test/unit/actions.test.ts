import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import { act, type ActHost } from "@we-the-rebel-alliance/plugin-contract/act"
import { readInstalledManifest } from "@we-the-rebel-alliance/plugin-contract/manifest"
import type { MethodCall } from "@we-the-rebel-alliance/plugin-contract/register"
import { createHandlers } from "../../src/handlers/index.js"
import { manifest } from "../../src/manifest.js"
import { account, testRuntime } from "../support/config.js"

const root = new URL("../../", import.meta.url).pathname
const installed = readInstalledManifest(root)
if (!installed.ok) throw new Error(installed.problems.join("; "))

const ACCOUNT = "work"
const CONSUMER = "consumer:test"

const inputs: Readonly<Record<string, Record<string, unknown>>> = {
  "gws.mail.reply": { threadId: "18f0a1b2c3d4e5f6", body: "Thanks, I will look today." },
  "gws.mail.archive": { threadId: "18f0a1b2c3d4e5f6" },
  "gws.write": { operation: "drive.files.create", body: { mimeType: "text/plain", parents: ["root"] } },
  "gws.send": { operation: "chat.spaces.messages.create", params: { parent: "spaces/AAAA" }, body: { text: "Running five minutes late." } },
  "gws.share": { operation: "drive.permissions.create", params: { fileId: "file-1" }, body: { role: "reader", type: "domain", domain: "example.test" } },
  "gws.delete": { operation: "drive.files.delete", params: { fileId: "file-1" } },
  "gws.export": { operation: "drive.files.export", params: { fileId: "file-1", mimeType: "text/plain" } },
  "gws.admin": { operation: "drive.files.generateCseToken", reason: "Rotate the key the audit export uses." },
}

const call = (overrides: Partial<MethodCall> = {}): MethodCall =>
  ({
    sessionID: "session",
    agent: "build",
    messageID: "message",
    id: "call",
    signal: new AbortController().signal,
    progress: async () => undefined,
    account: ACCOUNT,
    door: "tool",
    bus: { name: "gws", emit: async () => ({ ok: true }) as const },
    unguardedAgents: async () => ({ ok: true, agents: [] }) as const,
    ...overrides,
  }) as MethodCall

/** A host over the recorded fixture: every preview and commit answer is the one the fixture holds. */
function fixtureHost(): ActHost {
  const fixture = JSON.parse(readFileSync("fixtures/conformance.json", "utf8")) as {
    accounts: { aliases: string[] }
    actions: Array<{ id: string; preview: { answer: Record<string, unknown> }; commit: { answer: Record<string, unknown> } }>
  }
  return {
    async openSession() {
      return { sessionID: "session", close: async () => undefined }
    },
    async status() {
      return { accounts: fixture.accounts.aliases.map((alias) => ({ alias })) }
    },
    async call(request) {
      const action = fixture.actions.find((entry) => manifest.actions.some((declared) => declared.id === entry.id && (declared.preview === request.method || declared.commit === request.method)))
      if (action === undefined) throw new Error(`no fixture answer for ${request.method}`)
      if (request.method === manifest.actions.find((entry) => entry.id === action.id)?.preview) {
        return { ...action.preview.answer, planId: `plan-${action.id}`, method: manifest.actions.find((entry) => entry.id === action.id)?.commit }
      }
      return action.commit.answer
    },
  }
}

describe("the action route", () => {
  it("previews and commits every recorded action through the contract's act", async () => {
    const host = fixtureHost()
    for (const action of manifest.actions) {
      const grant = { consumer: CONSUMER, action: action.id, account: ACCOUNT, manifestHash: installed.value.hash }
      const preview = await act(host, { installed: installed.value, action: action.id, grant, consumer: CONSUMER, phase: "preview", input: inputs[action.id] })
      expect(preview.ok, `${action.id} previews: ${preview.ok ? "" : preview.failure.message}`).toBe(true)
      if (!preview.ok || preview.phase !== "preview") continue
      const commit = await act(host, { installed: installed.value, action: action.id, grant, consumer: CONSUMER, phase: "commit", planId: preview.preview.planId, grantToken: "x" })
      expect(commit.ok, `${action.id} commits: ${commit.ok ? "" : commit.failure.message}`).toBe(true)
      if (commit.ok && commit.phase === "commit") expect(commit.result.trust).toBe("untrusted")
    }
  })

  it("has the class commits answer the action route with the action's output", async () => {
    const runtime = await testRuntime({
      admin: { enabled: true },
      accounts: { work: account({ services: ["gmail", "drive", "chat", "calendar"] }), personal: account({ services: ["gmail", "drive", "chat", "calendar"] }) },
    })
    try {
      const handlers = createHandlers({ runtime, manifest: installed.value.manifest, version: installed.value.version, state: { hostVersion: "2.4.1", accountProblems: [] } })
      const plans = new Map<string, Record<string, unknown>>()
      let minted = 0
      let sessions = 0
      const host: ActHost = {
        async openSession() {
          // `act` opens one fenced session for the preview and another for the commit, as the real host does.
          return { sessionID: `session-${sessions++}`, close: async () => undefined }
        },
        async status() {
          return { accounts: [{ alias: "work" }, { alias: "personal" }] }
        },
        async call(request) {
          expect(request.package).toBe(installed.value.package)
          if (request.method.startsWith("plan_")) {
            const answer = (await handlers[request.method as keyof typeof handlers].run(request.input, call({ sessionID: request.sessionID, account: String(request.input["account"] ?? ACCOUNT) }))) as Record<string, unknown>
            const action = manifest.actions.find((entry) => entry.preview === request.method)
            if (action === undefined) throw new Error(`no action previews with ${request.method}`)
            const planId = `plan-${minted++}`
            plans.set(planId, answer)
            return { ...answer, planId, method: action.commit }
          }
          const plan = plans.get(String(request.input["planId"]))
          if (plan === undefined) throw new Error(`no plan for ${String(request.input["planId"])}`)
          return handlers[request.method as keyof typeof handlers].run({}, call({ sessionID: request.sessionID, account: ACCOUNT, door: "rpc", plan }))
        },
      }
      for (const action of manifest.actions.filter((entry) => !entry.id.startsWith("gws.mail."))) {
        const grant = { consumer: CONSUMER, action: action.id, account: ACCOUNT, manifestHash: installed.value.hash }
        const preview = await act(host, { installed: installed.value, action: action.id, grant, consumer: CONSUMER, phase: "preview", input: inputs[action.id] })
        expect(preview.ok, `${action.id} previews: ${preview.ok ? "" : preview.failure.message}`).toBe(true)
        if (!preview.ok || preview.phase !== "preview") continue
        const commit = await act(host, { installed: installed.value, action: action.id, grant, consumer: CONSUMER, phase: "commit", planId: preview.preview.planId, grantToken: "x" })
        expect(commit.ok, `${action.id} commits: ${commit.ok ? "" : commit.failure.message}`).toBe(true)
        if (commit.ok && commit.phase === "commit") expect(commit.result.trust).toBe("untrusted")
      }
      // An agent's tool call from another session still cannot spend a plan it did not make.
      const preview = (await handlers.plan_write.run({ ...inputs["gws.write"]! }, call({ sessionID: "session-agent", account: ACCOUNT }))) as Record<string, unknown>
      await expect(handlers.write.run({}, call({ sessionID: "session-other", door: "tool", plan: preview }))).rejects.toThrow(/PLAN_INVALID/)
    } finally {
      await runtime.close()
    }
  })
})
