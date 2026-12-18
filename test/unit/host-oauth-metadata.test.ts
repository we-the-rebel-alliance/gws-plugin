import { describe, expect, it, vi } from "vitest"
import type { Credential, Plugin } from "@opencode/plugin"
import type { MethodCall } from "@we-the-rebel-alliance/plugin-contract/register"
import { integrationConnection, integrationTokenProvider } from "../../src/accounts.js"
import { readSignIn, renewableSignIn, signInMetadata } from "../../src/provider/auth/credential.js"
import { refreshGoogle } from "../../src/provider/auth/google.js"
import { accountSignInStatus } from "../../src/provider/auth/status.js"
import { loadConfig } from "../../src/provider/domain/config.js"
import { probeHandler } from "../../src/handlers/probe.js"
import { TEST_CLIENT, testRuntime } from "../support/config.js"

const GMAIL_READONLY = "https://www.googleapis.com/auth/gmail.readonly"
const USERINFO_EMAIL = "https://www.googleapis.com/auth/userinfo.email"

/** Sanitized copy of the host's MCP OAuth credential metadata shape, with no real client or token. */
const HOST_OAUTH_METADATA = {
  serverUrl: "https://gmailmcp.googleapis.com/mcp/v1",
  tokenType: "Bearer",
  scope: `${GMAIL_READONLY} ${USERINFO_EMAIL}`,
  issuer: "https://accounts.google.com",
  discovery: {
    authorizationServer: "https://accounts.google.com/",
    resource: "https://gmailmcp.googleapis.com/mcp/v1",
  },
  client: {
    client_id: TEST_CLIENT.clientId,
    client_secret: TEST_CLIENT.clientSecret,
  },
}

const options = { accounts: { default: { mode: "interactive", enabledServices: ["gmail"] } } }

function hostCredential(metadata: Record<string, unknown> = structuredClone(HOST_OAUTH_METADATA)): Credential.OAuth {
  return {
    type: "oauth",
    methodID: "google" as Credential.OAuth["methodID"],
    refresh: "refresh-token-host",
    access: "access-token-host",
    expires: Date.now() + 3_600_000,
    metadata,
  }
}

function hostContext(credential: Credential.OAuth = hostCredential(), label = "ada@example.com"): Plugin.Context {
  return {
    integration: {
      get: async () => ({
        data: {
          id: "mcp_gws",
          name: "Google Workspace",
          methods: [{ id: "google", type: "oauth", label: "Sign in with Google" }],
          connections: [{ type: "credential", id: "cred-host", label, method: "oauth" }],
        },
      }),
      connection: {
        active: async () => ({ type: "credential", id: "cred-host" }),
        resolve: async () => credential,
      },
    },
  } as unknown as Plugin.Context
}

const ids = new Map([["default", "mcp_gws"]])

describe("host MCP OAuth credential metadata", () => {
  it("reads the host shape into sign-in metadata without changing the stored object or exposing the secret", () => {
    const stored = structuredClone(HOST_OAUTH_METADATA)
    const signIn = readSignIn(stored)
    expect(signIn).toEqual({
      clientId: TEST_CLIENT.clientId,
      clientSource: "pasted",
      access: "read",
      requestedScopes: [GMAIL_READONLY, USERINFO_EMAIL],
      grantedScopes: [GMAIL_READONLY, USERINFO_EMAIL],
    })
    expect(signIn).not.toHaveProperty("clientSecret")
    expect(stored).toEqual(HOST_OAUTH_METADATA)

    expect(renewableSignIn(stored)).toEqual({
      clientId: TEST_CLIENT.clientId,
      clientSecret: TEST_CLIENT.clientSecret,
      clientSource: "pasted",
      access: "read",
      requestedScopes: [GMAIL_READONLY, USERINFO_EMAIL],
      grantedScopes: [GMAIL_READONLY, USERINFO_EMAIL],
    })
    expect(readSignIn({ clientId: "not-valid" })).toBeUndefined()
    expect(renewableSignIn({ clientId: TEST_CLIENT.clientId })).toBeUndefined()
  })

  it("keeps the plugin's own flat sign-in metadata unchanged", () => {
    const metadata = signInMetadata({
      client: { client: TEST_CLIENT, source: "pasted" },
      access: "read",
      requestedScopes: [GMAIL_READONLY],
      grantedScopes: [GMAIL_READONLY],
      identity: { email: "ada@example.com", domain: "example.com" },
    })
    expect(readSignIn(metadata)).toEqual({
      clientId: TEST_CLIENT.clientId,
      clientSource: "pasted",
      access: "read",
      requestedScopes: [GMAIL_READONLY],
      grantedScopes: [GMAIL_READONLY],
      email: "ada@example.com",
      domain: "example.com",
    })
    expect(renewableSignIn(metadata)).toEqual(metadata)
  })

  it("renews with the stored client credentials and keeps the grant in the plugin's metadata shape", async () => {
    const fetchSpy = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const body = new URLSearchParams(String(init?.body))
      expect(body.get("grant_type")).toBe("refresh_token")
      expect(body.get("refresh_token")).toBe("refresh-token-host")
      expect(body.get("client_id")).toBe(TEST_CLIENT.clientId)
      expect(body.get("client_secret")).toBe(TEST_CLIENT.clientSecret)
      return new Response(JSON.stringify({ ["access_token"]: "access-token-2", expires_in: 900, scope: GMAIL_READONLY }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    }) as unknown as typeof globalThis.fetch

    const refreshed = await refreshGoogle({
      alias: "default",
      name: "Google Workspace",
      credential: hostCredential(),
      options: { fetch: fetchSpy, now: () => 1_000_000 },
    })
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(refreshed).toMatchObject({
      type: "oauth",
      methodID: "google",
      access: "access-token-2",
      refresh: "refresh-token-host",
      expires: 1_900_000,
    })
    expect(refreshed.metadata).toEqual({
      clientId: TEST_CLIENT.clientId,
      clientSecret: TEST_CLIENT.clientSecret,
      clientSource: "pasted",
      access: "read",
      requestedScopes: [GMAIL_READONLY, USERINFO_EMAIL],
      grantedScopes: [GMAIL_READONLY],
    })
  })

  it("uses the host connection label for identity, and reports connected status and a passing probe", async () => {
    const ctx = hostContext()
    const config = loadConfig(options)
    const connection = await integrationConnection(ctx, ids, config)("default")
    expect(connection).toEqual({
      connected: true,
      needsAuth: false,
      signIn: {
        access: "read",
        clientSource: "pasted",
        grantedScopes: [GMAIL_READONLY, USERINFO_EMAIL],
        email: "ada@example.com",
      },
    })

    const view = accountSignInStatus({
      alias: "default",
      name: "Google Workspace",
      integrationID: "mcp_gws",
      profile: config.accounts.default!,
      connection,
    })
    expect(view).toMatchObject({
      connected: true,
      access: "read",
      email: "ada@example.com",
      grantedScopes: [GMAIL_READONLY, USERINFO_EMAIL],
    })

    const provided = await integrationTokenProvider(ctx, config, ids)("default")
    expect(provided).toEqual({
      access: "access-token-host",
      grantedScopes: [GMAIL_READONLY, USERINFO_EMAIL],
    })

    const runtime = await testRuntime(options, {
      tokenProvider: integrationTokenProvider(ctx, config, ids),
      connection: integrationConnection(ctx, ids, config),
    })
    try {
      const status = await runtime.status()
      expect(status.accounts.find((account) => account.alias === "default")).toMatchObject({
        connected: true,
        access: "read",
        email: "ada@example.com",
      })
      const probed = (await probeHandler(() => runtime.status()).run({ source: "gmail" }, { account: "default" } as MethodCall)) as Record<string, unknown>
      expect(probed).toMatchObject({
        source: "gmail",
        account: "default",
        owner: { id: "mailto:ada@example.com", label: "ada@example.com" },
        trust: "untrusted",
      })
      expect(probed["scopes"]).toEqual([GMAIL_READONLY])
    } finally {
      await runtime.close()
    }
  })

  it("does not turn an alias label into an email address", async () => {
    const config = loadConfig(options)
    const connection = await integrationConnection(hostContext(hostCredential(), "default"), ids, config)("default")
    expect(connection.signIn).toEqual({
      access: "read",
      clientSource: "pasted",
      grantedScopes: [GMAIL_READONLY, USERINFO_EMAIL],
    })
  })
})
