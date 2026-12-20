import { afterEach, describe, expect, it } from "vitest"
import type { MethodCall } from "@we-the-rebel-alliance/plugin-contract/register"
import { schemaHandler } from "../../src/handlers/schema.js"
import { parseSchemaOutput } from "../../src/provider/domain/schema.js"
import type { Runtime } from "../../src/provider/index.js"
import { account, testRuntime } from "../support/config.js"
import { expectJsonClean } from "../support/json.js"

const base = {
  httpMethod: "GET",
  path: "gmail/v1/users/{userId}/profile",
  scopes: ["https://www.googleapis.com/auth/gmail.readonly"],
  parameterOrder: ["userId"],
  parameters: { userId: { type: "string", location: "path", required: true } },
}

const call = (overrides: Partial<MethodCall> = {}): MethodCall =>
  ({
    sessionID: "session",
    agent: "build",
    messageID: "message",
    id: "call",
    signal: new AbortController().signal,
    progress: async () => undefined,
    account: "personal",
    door: "tool",
    traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
    bus: { name: "gws", emit: async () => ({ ok: true }) as const },
    unguardedAgents: async () => ({ ok: true, agents: [] }) as const,
    ...overrides,
  }) as MethodCall

describe("parseSchemaOutput", () => {
  it("omits requestBody and response when gws does not return them", () => {
    const parsed = parseSchemaOutput("gmail.users.getProfile", JSON.stringify(base), "")
    expect(parsed).toEqual({ ...base, id: "gmail.users.getProfile" })
    expect(Object.hasOwn(parsed, "requestBody")).toBe(false)
    expect(Object.hasOwn(parsed, "response")).toBe(false)
    expectJsonClean(parsed)
  })

  it("keeps requestBody and response when present, including an explicit null", () => {
    const requestBody = { type: "object", properties: { raw: { type: "string" } } }
    const response = { type: "object", properties: { id: { type: "string" } } }
    const present = parseSchemaOutput("gmail.users.messages.send", JSON.stringify({ ...base, requestBody, response }), "")
    expect(present.requestBody).toEqual(requestBody)
    expect(present.response).toEqual(response)
    expect(Object.hasOwn(present, "requestBody")).toBe(true)
    expect(Object.hasOwn(present, "response")).toBe(true)
    expectJsonClean(present)

    const explicitNull = parseSchemaOutput("gmail.users.getProfile", JSON.stringify({ ...base, requestBody: null, response: null }), "")
    expect(Object.hasOwn(explicitNull, "requestBody")).toBe(true)
    expect(Object.hasOwn(explicitNull, "response")).toBe(true)
    expect(explicitNull.requestBody).toBeNull()
    expect(explicitNull.response).toBeNull()
    expectJsonClean(explicitNull)
  })
})

describe("schema handler", () => {
  const runtimes: Runtime[] = []
  afterEach(async () => {
    for (const runtime of runtimes.splice(0)) await runtime.close()
  })

  it("describes a method on the fake gws without requestBody or response keys", async () => {
    const runtime = await testRuntime({ accounts: { personal: account({ services: ["gmail"] }) } })
    runtimes.push(runtime)
    const answer = (await schemaHandler(runtime).run({ operation: "gmail.users.getProfile" }, call())) as {
      ok: boolean
      account: string
      schema: Record<string, unknown>
    }
    expect(answer).toMatchObject({ ok: true, account: "personal" })
    expect(answer.schema).toMatchObject({ id: "gmail.users.getProfile", httpMethod: "GET" })
    expect(Object.hasOwn(answer.schema, "requestBody")).toBe(false)
    expect(Object.hasOwn(answer.schema, "response")).toBe(false)
    expectJsonClean(answer)
  })
})
