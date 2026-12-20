import { createServer, type Server } from "node:http"
import { afterEach, describe, expect, it } from "vitest"
import type { Plugin } from "@opencode/plugin"
import { authFactory } from "../../src/accounts.js"
import type { GoogleOAuthAuthorization } from "../../src/provider/auth/google.js"
import type { AccountProfile } from "../../src/provider/domain/types.js"
import { TEST_CLIENT, testConfig } from "../support/config.js"

/**
 * The sign-in lifecycle above `authorizeGoogle`: the observer the host's completed sign-in calls, the flows
 * `dispose` has to end, and what two attempts on one explicit fixed `callbackPort` do to each other.
 *
 * The observer matters because the host has already stored the credential by the time it runs: it may clear the
 * integration's `needs_auth` state, and it must never be able to fail a sign-in that worked. The fixed port matters
 * because two accounts can name the same one, and the OS allows exactly one listener on it: the later attempt has to
 * supersede the earlier one rather than collide with `EADDRINUSE`.
 */

const closers: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const close of closers.splice(0)) await close()
})

async function listen(server: Server, port = 0): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    server.once("error", reject)
    server.listen(port, "127.0.0.1", () => {
      const address = server.address()
      if (address && typeof address !== "string") resolve(address.port)
      else reject(new Error("no port"))
    })
  })
}

async function close(server: Server): Promise<void> {
  if (!server.listening) return
  await new Promise<void>((resolve) => server.close(() => resolve()))
}

/** A port nothing is listening on now. */
async function freePort(): Promise<number> {
  const server = createServer()
  const port = await listen(server)
  await close(server)
  return port
}

/** True when the port can be bound now, so the listener let go of it. */
async function portIsFree(port: number): Promise<boolean> {
  const server = createServer()
  try {
    await listen(server, port)
    return true
  } catch {
    return false
  } finally {
    await close(server)
  }
}

/** A host's connection door with no stored connection, so a re-sign-in has no previous client to reuse. */
function host(): Plugin.Context {
  return {
    integration: {
      connection: {
        active: async () => undefined,
        resolve: async () => undefined,
        status: async () => undefined,
      },
    },
  } as unknown as Plugin.Context
}

/** A token endpoint that answers one successful exchange, and counts what it was asked. */
interface TokenStub {
  readonly requests: URLSearchParams[]
  restore: () => void
}

/**
 * Replace the one network hop a test cannot take: Google's token endpoint. The sign-in's own loopback traffic still
 * goes through the real `fetch`, so the callback path is exercised end to end.
 */
function stubTokenExchange(): TokenStub {
  const requests: URLSearchParams[] = []
  const real = globalThis.fetch
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
    if (url.startsWith("https://oauth2.googleapis.com/token")) {
      requests.push(new URLSearchParams(String(init?.body ?? "")))
      return new Response(JSON.stringify({ ["access_token"]: "access-1", ["refresh_token"]: "refresh-1", expires_in: 3600 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    }
    return await real(input as never, init)
  }) as typeof globalThis.fetch
  return { requests, restore: () => { globalThis.fetch = real } }
}

const stateOf = (authorization: GoogleOAuthAuthorization) => new URL(authorization.url).searchParams.get("state") ?? ""

/** What the host's browser does: send Google's redirect back to the local listener. */
async function replay(port: number, path: string, params: Record<string, string>): Promise<Response> {
  const target = new URL(`http://127.0.0.1:${port}${path}`)
  for (const [key, value] of Object.entries(params)) target.searchParams.set(key, value)
  return await fetch(target, { redirect: "manual" })
}

/** One interactive account on a fixed loopback port, and the plugin's sign-in method for it. */
function methodFor(
  alias: string,
  callbackPort: number,
  options: { onSignedIn?: (alias: string) => void; activeFlows?: Set<() => Promise<void>> } = {},
) {
  const profile: AccountProfile = {
    mode: "interactive",
    enabledServices: ["gmail"],
    access: "read",
    scopes: [],
    redirect: { callbackPort },
  }
  const config = testConfig({ accounts: { [alias]: { mode: "interactive", enabledServices: ["gmail"], callbackPort } } })
  const factory = authFactory(host(), { ...config, accounts: { ...config.accounts, [alias]: profile } }, {
    ...(options.onSignedIn === undefined ? {} : { onSignedIn: options.onSignedIn }),
    ...(options.activeFlows === undefined ? {} : { activeFlows: options.activeFlows }),
  })
  const methods = factory({ alias }, `mcp_gws-${alias}`)
  const method = methods[0] as unknown as { authorize: (answer: Record<string, unknown>) => Promise<GoogleOAuthAuthorization> } | undefined
  if (method === undefined) throw new Error("authFactory built no method")
  // The token endpoint is the one network hop a test replaces; everything else is real.
  return { authorize: (answer: Record<string, unknown>) => method.authorize(answer), method }
}

describe("the sign-in observer", () => {
  it("offers a local Google form only on the interactive account alongside a managed account", () => {
    const config = testConfig({ accounts: { personal: { mode: "interactive" }, work: { mode: "broker" } } })
    const factory = authFactory(host(), config)
    expect(factory({ alias: "work" }, "mcp_gws-work")).toEqual([])
    const methods = factory({ alias: "personal" }, "mcp_gws-personal")
    expect(methods).toHaveLength(1)
    expect(methods[0]?.integrationID).toBe("mcp_gws-personal")
    expect(methods[0]?.authorize).toBeTypeOf("function")
    expect(JSON.stringify(methods[0]?.method)).not.toMatch(/OpenCode/i)
  })

  it("fires once on a completed sign-in and never on a cancelled one", async () => {
    const tokens = stubTokenExchange()
    closers.push(async () => tokens.restore())
    const port = await freePort()
    const seen: string[] = []
    const signIn = methodFor("personal", port, { onSignedIn: (alias) => seen.push(alias) })

    // Cancelled: the observer must not see an alias, because no credential was ever produced.
    const cancelled = await signIn.authorize({ ...TEST_CLIENT, access: "read" })
    const abandoned = cancelled.callback.catch((error: Error) => error)
    await cancelled.cancel()
    expect((await abandoned) as Error).toMatchObject({ message: expect.stringContaining("cancelled") })
    expect(seen).toEqual([])

    // Completed: exactly one observer call for the one alias.
    const completed = await signIn.authorize({ ...TEST_CLIENT, access: "read" })
    const answer = replay(port, "/", { code: "auth-code", state: stateOf(completed) })
    expect((await answer).status).toBe(200)
    expect(await completed.callback).toMatchObject({ access: "access-1", refresh: "refresh-1" })
    expect(seen).toEqual(["personal"])
  })

  it("never fails a completed sign-in when the observer throws", async () => {
    const tokens = stubTokenExchange()
    closers.push(async () => tokens.restore())
    const port = await freePort()
    let calls = 0
    const signIn = methodFor("personal", port, {
      onSignedIn: () => {
        calls += 1
        throw new Error("the observer blew up")
      },
    })

    const completed = await signIn.authorize({ ...TEST_CLIENT, access: "read" })
    expect((await replay(port, "/", { code: "auth-code", state: stateOf(completed) })).status).toBe(200)
    // The host's callback carries the token: an observer error cannot take it away.
    await expect(completed.callback).resolves.toMatchObject({ access: "access-1", refresh: "refresh-1" })
    expect(calls).toBe(1)
  })
})

describe("cancelling a pending flow", () => {
  it("ends the attempt and frees the loopback port", async () => {
    const tokens = stubTokenExchange()
    closers.push(async () => tokens.restore())
    const port = await freePort()
    const flows = new Set<() => Promise<void>>()
    const signIn = methodFor("personal", port, { activeFlows: flows })

    const authorization = await signIn.authorize({ ...TEST_CLIENT, access: "read" })
    expect(flows.size).toBe(1)
    expect(await portIsFree(port)).toBe(false)

    const settled = authorization.callback.catch((error: Error) => error)
    // What `registerMcpAccounts().dispose()` does: cancel every flow still in flight.
    for (const cancel of [...flows]) await cancel()
    expect((await settled) as Error).toMatchObject({ message: expect.stringContaining("cancelled") })
    expect(flows.size).toBe(0)
    await expect.poll(() => portIsFree(port), { timeout: 5_000 }).toBe(true)

    // A sign-in started after the cancel works on the same port, so the port really is free.
    const again = await signIn.authorize({ ...TEST_CLIENT, access: "read" })
    expect((await replay(port, "/", { code: "auth-code", state: stateOf(again) })).status).toBe(200)
    await expect(again.callback).resolves.toMatchObject({ access: "access-1" })
  })
})

describe("one explicit fixed callbackPort shared by two attempts", () => {
  it("cancels the earlier attempt, lets the later one bind and complete, and releases the port", async () => {
    const tokens = stubTokenExchange()
    closers.push(async () => tokens.restore())
    const port = await freePort()
    const seen: string[] = []
    const first = methodFor("work", port, { onSignedIn: (alias) => seen.push(alias) })
    const second = methodFor("personal", port, { onSignedIn: (alias) => seen.push(alias) })

    const earlier = await first.authorize({ ...TEST_CLIENT, access: "read" })
    // The key is the port, not the account: the OS allows one listener, so the later attempt has to supersede the
    // earlier one. Without that the second listen would fail with EADDRINUSE and the person could not sign in at all.
    const earlierSettled = earlier.callback.catch((error: Error) => error)
    const later = await second.authorize({ ...TEST_CLIENT, access: "read" })

    expect((await earlierSettled) as Error).toMatchObject({ message: expect.stringContaining("cancelled") })
    expect((await replay(port, "/", { code: "auth-code", state: stateOf(later) })).status).toBe(200)
    await expect(later.callback).resolves.toMatchObject({ access: "access-1" })
    // Only the attempt that completed told the observer about its alias.
    expect(seen).toEqual(["personal"])

    await expect.poll(() => portIsFree(port), { timeout: 5_000 }).toBe(true)
  })
})
