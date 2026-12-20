import { describe, expect, it } from "vitest"
import { loadConfig } from "../../src/provider/domain/config.js"

describe("plugin configuration", () => {
  it("defaults to one interactive account with all nine services", () => {
    const config = loadConfig({}, {})
    expect(Object.keys(config.accounts)).toEqual(["default"])
    expect(config.accounts["default"]?.mode).toBe("interactive")
    expect(config.accounts["default"]?.enabledServices).toHaveLength(9)
    expect(config.access).toBe("all")
    expect(config.audit.enabled).toBe(true)
    expect(config.execution.allowedReadRoots).toEqual([])
  })

  it("accepts all four account modes and applies the top-level broker endpoint", () => {
    const config = loadConfig(
      {
        accounts: {
          work: { mode: "interactive", enabledServices: ["gmail"], access: "write" },
          scripted: { mode: "access_token", enabledServices: ["drive"], tokenEnv: "GWS_TEST_VALUE" },
          delegated: {
            mode: "service_account",
            enabledServices: ["gmail"],
            credentialsFileEnv: "GWS_TEST_KEY",
            subject: "person@example.test",
            access: "read",
          },
          pooled: { mode: "broker", enabledServices: ["calendar"] },
        },
        connectorTokenEndpoint: "https://broker.example.test/token",
      },
      {},
    )
    expect(config.accounts["work"]?.oauthClient).toBeUndefined()
    expect(config.accounts["scripted"]?.tokenEnv).toBe("GWS_TEST_VALUE")
    expect(config.accounts["delegated"]?.subject).toBe("person@example.test")
    expect(config.accounts["delegated"]?.access).toBe("read")
    expect(config.accounts["pooled"]?.brokerEndpoint).toBe("https://broker.example.test/token")
  })

  it("rejects unknown services and invalid local roots", () => {
    expect(() => loadConfig({ services: ["unknown"] }, {})).toThrow(/OPTIONS_INVALID/)
    expect(() => loadConfig({ accounts: { work: { enabledServices: ["keep"] } } }, {})).toThrow(/OPTIONS_INVALID/)
    expect(() => loadConfig({ execution: { allowedReadRoots: ["relative"] } }, {})).toThrow(/OPTIONS_INVALID/)
  })
})
