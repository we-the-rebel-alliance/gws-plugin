import { createHash, createPrivateKey, createPublicKey } from "node:crypto"
import type { RegisterContext } from "@we-the-rebel-alliance/plugin-contract/register"

/**
 * A host context for the contract's real `register`, as a test drives it: the tool editor keeps every registered tool, the
 * RPC registration keeps every registered handler so a test calls one through the envelope a host sends, the session and
 * agent policies are empty, the permission gate passes, and the RPC call context turns a `failed` answer into the
 * rejection a host sees. Nothing here reaches OpenCode.
 */

export interface RegisteredHost {
  /** The plugin's tools, by method name, as `register` added them. */
  readonly tools: Map<string, { execute(input: unknown, context: unknown): Promise<{ output: unknown; content: string }> }>
  /** The plugin's RPC handlers, by method name, which verify a commit's grant as the register does. */
  readonly rpc: Map<string, (raw: Record<string, unknown>, call: unknown) => Promise<unknown>>
  /** Every permission action the register asserted, in order, with the ask's metadata and save. */
  readonly requested: { action: string; resources: readonly string[]; metadata?: unknown; save?: readonly string[] }[]
  /** Every bus nudge the register emitted, in order. */
  readonly emitted: { event: string; data: unknown }[]
  readonly context: RegisterContext
  /** One RPC call's answer, as a host's `call` gives it: the handler's answer, or a rejection carrying the refusal. */
  call(method: string, raw: Record<string, unknown>, options?: { sessionID?: string; signal?: AbortSignal }): Promise<unknown>
}

/** A fresh host context, with a fresh tool map, RPC map and permission log. */
export function registerHost(options: { sessionID?: string; agent?: string; permissions?: readonly { readonly action: string; readonly resource: string; readonly effect: "allow" | "deny" | "ask" }[]; permissionAssert?: (input: unknown) => Promise<void> | void } = {}): RegisteredHost {
  const tools: RegisteredHost["tools"] = new Map()
  const rpc = new Map<string, (raw: Record<string, unknown>, call: unknown) => Promise<unknown>>()
  const requested: RegisteredHost["requested"] = []
  const emitted: RegisteredHost["emitted"] = []
  const agent = options.agent ?? "build"
  const permissions = options.permissions ?? []
  const context = {
    options: { access: "ask-changes", accounts: { work: {}, personal: {} } },
    agent: {
      transform: async () => ({ dispose: async () => undefined }),
      list: async () => ({ data: [{ id: agent, permissions }] }),
      get: async () => ({ data: { permissions } }),
    },
    tool: {
      transform: async (callback: (editor: unknown) => void) => {
        callback({
          namespace: () => undefined,
          add: (tool: { name: string } & { execute(input: unknown, context: unknown): Promise<{ output: unknown; content: string }> }) => void tools.set(tool.name, tool),
          list: () => [],
          update: () => undefined,
        })
        return { dispose: async () => undefined }
      },
    },
    session: {
      get: async () => ({ agent, permissions }),
    },
    permission: {
      assert: async (input: { readonly action: string; readonly resources: readonly string[]; readonly metadata?: unknown; readonly save?: readonly string[] }) => {
        requested.push({
          action: input.action,
          resources: input.resources,
          ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
          ...(input.save === undefined ? {} : { save: input.save }),
        })
        await options.permissionAssert?.(input)
      },
      hook: async () => ({ dispose: async () => undefined }),
    },
    rpc: {
      register: async (_definition: unknown, handlers: Record<string, (raw: Record<string, unknown>, call: unknown) => Promise<unknown>>) => {
        for (const [name, handler] of Object.entries(handlers)) rpc.set(name, handler)
        return {
          events: {
            emit: async (event: string, data: unknown) => {
              emitted.push({ event, data })
            },
          },
          dispose: async () => undefined,
        }
      },
    },
  } as unknown as RegisterContext

  const call: RegisteredHost["call"] = async (method, raw, callOptions = {}) => {
    const handler = rpc.get(method)
    if (handler === undefined) throw new Error(`register gave no RPC handler ${method}`)
    const signal = callOptions.signal ?? new AbortController().signal
    // The register returns the host's `failed` answer instead of throwing; a host's RPC rejects with it.
    const answered = await handler({ sessionID: callOptions.sessionID ?? options.sessionID ?? "ses_unit", ...raw }, {
      signal,
      error: (_type: string, message: string, data: { readonly code: string; readonly next: string }) =>
        Object.assign(new Error(message), { code: data.code, data }),
    })
    if (answered instanceof Error && Object.hasOwn(answered, "code")) throw answered
    return answered
  }

  return { tools, rpc, requested, emitted, context, call }
}

/** The call context a tool executor takes, as OpenCode builds it. `account` is what a handler reads from its call. */
export function toolContext(method: string, options: { sessionID?: string; agent?: string; account?: string } = {}) {
  return {
    sessionID: options.sessionID ?? "ses_unit",
    agent: options.agent ?? "build",
    messageID: "msg_unit",
    id: `call_${method}`,
    signal: new AbortController().signal,
    progress: async () => undefined,
    account: options.account ?? "work",
    bus: { emit: async () => ({ ok: true }) },
  }
}

/** An Ed25519 key pair derived from a fixed phrase, so a test signs and verifies the same bytes every run. */
export function fixtureKey(phrase = "gws act door key"): { privatePem: string; publicPem: string } {
  const der = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), createHash("sha256").update(phrase).digest()])
  const privateKey = createPrivateKey({ key: der, format: "der", type: "pkcs8" })
  return { privatePem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(), publicPem: createPublicKey(privateKey).export({ type: "spki", format: "pem" }).toString() }
}

/** A grant store that spends each jti once, as a durable store does. */
export function grantLedger(): { held: Set<string>; store: { consume(claims: { jti: string }): Promise<boolean> } } {
  const held = new Set<string>()
  return {
    held,
    store: {
      async consume(claims) {
        if (held.has(claims.jti)) return false
        held.add(claims.jti)
        return true
      },
    },
  }
}
