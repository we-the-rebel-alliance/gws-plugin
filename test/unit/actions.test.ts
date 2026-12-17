import { generateKeyPairSync, randomUUID } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, vi } from "vitest"
import type { AgentLike, PermissionRule } from "@we-the-rebel-alliance/plugin-contract/access"
import { act, type ActHost } from "@we-the-rebel-alliance/plugin-contract/act"
import { signGrant } from "@we-the-rebel-alliance/plugin-contract/grant"
import { readInstalledManifest } from "@we-the-rebel-alliance/plugin-contract/manifest"
import { register, type RegisterContext } from "@we-the-rebel-alliance/plugin-contract/register"
import { createHandlers } from "../../src/handlers/index.js"
import { manifest } from "../../src/manifest.js"
import { account, testRuntime } from "../support/config.js"

const root = new URL("../../", import.meta.url).pathname
const installed = readInstalledManifest(root)
if (!installed.ok) throw new Error(installed.problems.join("; "))

const ACCOUNT = "work"
const CONSUMER = "consumer:test"
const KID = "host_test"

const inputs: Readonly<Record<string, Record<string, unknown>>> = {
  "gws.mail.reply": { threadId: "18f0a1b2c3d4e5f6", body: "Thanks, I will look today." },
  "gws.mail.archive": { threadId: "18f0a1b2c3d4e5f6" },
  "gws.write": { operation: "drive.files.create", body: { mimeType: "text/plain", parents: ["root"] } },
  "gws.send": { operation: "chat.spaces.messages.create", params: { parent: "spaces/AAAA" }, body: { text: "Running five minutes late." } },
  "gws.share": { operation: "drive.permissions.create", params: { fileId: "file-1" }, body: { role: "reader", type: "domain", domain: "example.test" } },
  "gws.delete": { operation: "drive.files.delete", params: { fileId: "file-1" } },
  "gws.export": { operation: "drive.files.export", params: { fileId: "file-1", mimeType: "text/plain" } },
  "gws.admin": { operation: "drive.files.generateCseToken", reason: "Rotate the key the audit export uses." },
  "gws.revoke": {},
}

type Tool = {
  readonly name: string
  execute(input: unknown, context: { sessionID: string; agent: string; messageID: string; id: string; signal: AbortSignal; progress: (update: Readonly<Record<string, unknown>>) => Promise<void> }): Promise<{ output: unknown; content: string }>
}
type RpcHandler = (input: unknown, context: { signal: AbortSignal; error: (type: "failed", message: string, data: { code: string; next: string }) => unknown }) => Promise<unknown>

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

  it("runs every class action through register, a signed grant and the contract's act", async () => {
    const data = mkdtempSync(join(tmpdir(), "gws-actions-data-"))
    vi.stubEnv("XDG_DATA_HOME", data)
    const runtime = await testRuntime({
      admin: { enabled: true },
      access: "all",
      accounts: { work: account({ services: ["gmail", "drive", "chat", "calendar"] }), personal: account({ services: ["gmail", "drive", "chat", "calendar"] }) },
    })
    try {
      const agents: AgentLike[] = [{ id: "build", permissions: [] }]
      const tools: Tool[] = []
      let rpcHandlers: Record<string, RpcHandler> = {}
      const context: RegisterContext = {
        options: {
          admin: { enabled: true },
          access: "all",
          accounts: { work: account({ services: ["gmail", "drive", "chat", "calendar"] }), personal: account({ services: ["gmail", "drive", "chat", "calendar"] }) },
        },
        agent: {
          async list() {
            return { data: agents }
          },
          async get(input) {
            return { data: { permissions: agents.find((agent) => agent.id === input.agentID)?.permissions ?? [] } }
          },
          async transform(callback) {
            callback({
              list: () => agents,
              update(id, update) {
                const found = agents.findIndex((agent) => agent.id === id)
                if (found === -1) return
                const changed = { id: agents[found]!.id, permissions: [...agents[found]!.permissions] as PermissionRule[] }
                update(changed)
                agents[found] = changed
              },
            })
            return { dispose: async () => undefined }
          },
        },
        session: {
          async get() {
            return { agent: "build", permissions: agents[0]?.permissions ?? [] }
          },
        },
        permission: {
          async assert() {
            return undefined
          },
          async hook() {
            return { dispose: async () => undefined }
          },
        },
        tool: {
          async transform(callback) {
            callback({
              namespace: () => undefined,
              add: (tool: Tool) => tools.push(tool),
            })
            return { dispose: async () => undefined }
          },
        },
        rpc: {
          async register(_definition, handlers) {
            rpcHandlers = handlers as unknown as Record<string, RpcHandler>
            return { events: { emit: async () => undefined }, dispose: async () => undefined }
          },
        },
      }
      const { privateKey, publicKey } = generateKeyPairSync("ed25519")
      const handlers = createHandlers({ runtime, manifest: installed.value.manifest, version: installed.value.version, state: { hostVersion: "2.5.1", accountProblems: [] } })
      const registration = await register(context, installed.value.manifest, handlers, {
        grant: {
          keys: { keys: { [KID]: publicKey } },
          audience: installed.value.package,
          store: { consume: async () => true },
          now: () => Math.floor(Date.now() / 1000),
        },
      })
      try {
        let sessions = 0
        const host: ActHost = {
          async openSession() {
            // The contract opens one fenced session for the preview and another for the commit.
            return { sessionID: `session-${sessions++}`, close: async () => undefined }
          },
          async status() {
            return { accounts: [{ alias: "work" }, { alias: "personal" }] }
          },
          async call(request) {
            const handler = rpcHandlers[request.method]
            if (handler === undefined) throw new Error(`no RPC method ${request.method}`)
            return handler(
              {
                sessionID: request.sessionID,
                input: request.input,
                ...(request.grant === undefined ? {} : { grant: request.grant }),
                ...(request.consumer === undefined ? {} : { consumer: request.consumer }),
              },
              {
                signal: new AbortController().signal,
                error: (_type, message, data) => {
                  const error = new Error(message) as Error & { data?: { code: string; next: string } }
                  error.data = data
                  return error
                },
              },
            )
          },
        }
        for (const action of manifest.actions.filter((entry) => !entry.id.startsWith("gws.mail."))) {
          const grant = { consumer: CONSUMER, action: action.id, account: ACCOUNT, manifestHash: installed.value.hash }
          const preview = await act(host, { installed: installed.value, action: action.id, grant, consumer: CONSUMER, phase: "preview", input: inputs[action.id] })
          expect(preview.ok, `${action.id} previews: ${preview.ok ? "" : preview.failure.message}`).toBe(true)
          if (!preview.ok || preview.phase !== "preview") continue
          const now = Math.floor(Date.now() / 1000)
          const grantToken = signGrant({
            key: privateKey,
            kid: KID,
            audience: installed.value.package,
            consumer: CONSUMER,
            capability: `gws.${action.commit}`,
            account: ACCOUNT,
            act: action.id,
            input: { planId: preview.preview.planId },
            manifest: installed.value.hash,
            iat: now,
            exp: now + 60,
            jti: randomUUID(),
            cfm: true,
          })
          const commit = await act(host, { installed: installed.value, action: action.id, grant, consumer: CONSUMER, phase: "commit", planId: preview.preview.planId, grantToken })
          expect(commit.ok, `${action.id} commits: ${commit.ok ? "" : commit.failure.message}`).toBe(true)
          if (commit.ok && commit.phase === "commit") expect(commit.result.trust).toBe("untrusted")
        }
        const tool = (name: string): Tool => {
          const found = tools.find((entry) => entry.name === name)
          if (found === undefined) throw new Error(`no tool ${name}`)
          return found
        }
        const toolCall = (sessionID: string) => ({ sessionID, agent: "build", messageID: "message", id: "call", signal: new AbortController().signal, progress: async () => undefined })
        const planned = await tool("plan_write").execute({ ...inputs["gws.write"]!, account: ACCOUNT }, toolCall("tool-session"))
        const planId = (planned.output as { planId: string }).planId
        const committed = await tool("write").execute({ planId }, toolCall("tool-session"))
        expect(committed.output).toMatchObject({ ok: true, category: "write" })
        const second = await tool("plan_write").execute({ ...inputs["gws.write"]!, account: ACCOUNT }, toolCall("tool-session-2"))
        const secondPlan = (second.output as { planId: string }).planId
        await expect(tool("write").execute({ planId: secondPlan }, toolCall("other-session"))).rejects.toThrow(/PLAN_INVALID/)
      } finally {
        await registration.dispose()
      }
    } finally {
      await runtime.close()
      vi.unstubAllEnvs()
      rmSync(data, { recursive: true, force: true })
    }
  })
})
