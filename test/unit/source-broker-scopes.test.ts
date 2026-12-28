import { readFileSync } from "node:fs"
import { DEFAULT_CONNECTOR_TOKEN_SYMBOL } from "@we-the-rebel-alliance/plugin-contract/credentials"
import { describe, expect, it } from "vitest"
import { Accounts, type CallContext } from "../../src/provider/accounts.js"
import { Audit } from "../../src/provider/audit.js"
import { createBrokerCredentialCache } from "../../src/provider/auth/broker.js"
import { loadConfig } from "../../src/provider/domain/config.js"
import { acceptedScopes, EVENT_SOURCE_READ_SCOPES, grants } from "../../src/provider/domain/scopes.js"
import { pluginPaths } from "../../src/provider/process/paths.js"
import { calendarEvents } from "../../src/provider/sources/calendar-events.js"
import { chatEvents } from "../../src/provider/sources/chat-events.js"
import { driveEvents } from "../../src/provider/sources/drive-events.js"
import { gmailEvents } from "../../src/provider/sources/gmail-events.js"
import type { SourceRuntime } from "../../src/provider/sources/read.js"

const NOW = Date.parse("2026-12-28T12:00:00.000Z")

interface CapturedCall {
  readonly kind: string
  readonly sessionID?: string
  readonly scopes?: readonly string[]
  readonly scope?: string
}

async function withMockBridge<T>(
  fn: (calls: CapturedCall[]) => Promise<T>,
): Promise<T> {
  const sym = Symbol.for(DEFAULT_CONNECTOR_TOKEN_SYMBOL)
  const store = globalThis as unknown as Record<symbol, unknown>
  const previous = store[sym]
  const calls: CapturedCall[] = []
  let seq = 0
  store[sym] = async (
    kind: string,
    req?: { readonly sessionID?: string; readonly scopes?: readonly string[]; readonly scope?: string },
  ) => {
    seq += 1
    calls.push({
      kind,
      ...(req?.sessionID === undefined ? {} : { sessionID: req.sessionID }),
      ...(req?.scopes === undefined ? {} : { scopes: [...req.scopes] }),
      ...(req?.scope === undefined ? {} : { scope: req.scope }),
    })
    return {
      accessToken: `tok-${seq}`,
      expiresAt: Date.now() + 3_600_000,
      grantedScopes: req?.scopes === undefined ? [] : [...req.scopes],
      email: "owner@example.test",
      domain: "example.test",
    }
  }
  try {
    return await fn(calls)
  } finally {
    if (previous === undefined) delete store[sym]
    else store[sym] = previous
  }
}

function makeAccounts(env: Record<string, string> = {}) {
  const config = loadConfig(
    {
      accounts: {
        work: {
          mode: "broker",
          access: "write",
        },
      },
    },
    env,
  )
  const audit = new Audit({ enabled: false, path: "/tmp/gws-test-audit.jsonl" }, "0.0.0-beta.11")
  const controller = new AbortController()
  const accounts = new Accounts({
    config,
    options: { pluginVersion: "0.0.0-beta.11", env },
    binary: "",
    version: "unknown",
    requireBinary: () => "",
    binaryFor: async () => "",
    workDir: "/tmp",
    paths: pluginPaths(),
    audit,
    signal: controller.signal,
    assertActive: () => undefined,
    wait: (start, signal) => start(signal ?? controller.signal),
    visibleServices: () => new Set(["gmail", "calendar", "drive", "chat"]),
  })
  return { config, accounts }
}

describe("per-source read-only broker scopes", () => {
  it("passes only each source's exact read-only scopes and preserves sessionID in ownerOf and read", async () => {
    const cases: {
      name: "gmail" | "calendar" | "drive" | "chat"
      expected: readonly string[]
      run: (runtime: SourceRuntime, ctx: CallContext) => Promise<unknown>
      answer: (operation: string) => Record<string, unknown>
    }[] = [
      {
        name: "gmail",
        expected: ["https://www.googleapis.com/auth/gmail.readonly"],
        run: (runtime, ctx) => gmailEvents(runtime, "work", { source: "gmail", since: NOW - 3_600_000, limit: 10 }, ctx, NOW),
        answer: () => ({ threads: [] }),
      },
      {
        name: "calendar",
        expected: ["https://www.googleapis.com/auth/calendar.readonly"],
        run: (runtime, ctx) => calendarEvents(runtime, "work", { source: "calendar", since: NOW - 3_600_000, limit: 10 }, ctx, NOW),
        answer: (op) => (op === "calendar.list_calendars" ? { calendars: [{ id: "primary", accessRole: "owner", primary: true }] } : { items: [] }),
      },
      {
        name: "drive",
        expected: ["https://www.googleapis.com/auth/drive.readonly"],
        run: (runtime, ctx) => driveEvents(runtime, "work", { source: "drive", since: NOW - 3_600_000, limit: 10 }, ctx, NOW),
        answer: () => ({ files: [] }),
      },
      {
        name: "chat",
        expected: [
          "https://www.googleapis.com/auth/chat.memberships.readonly",
          "https://www.googleapis.com/auth/chat.messages.readonly",
          "https://www.googleapis.com/auth/chat.spaces.readonly",
        ],
        run: (runtime, ctx) => chatEvents(runtime, "work", { source: "chat", since: NOW - 3_600_000, limit: 10 }, ctx, NOW),
        answer: () => ({ spaces: [] }),
      },
    ]

    for (const testCase of cases) {
      await withMockBridge(async (calls) => {
        const { accounts, config } = makeAccounts()
        const seenReadScopes: (readonly string[] | undefined)[] = []
        const seenReadSessions: string[] = []
        const runtime: SourceRuntime = {
          ownerOf: (account, ctx) => accounts.ownerOf(account, ctx),
          async read(account, request, ctx) {
            seenReadScopes.push(ctx.brokerScopes)
            seenReadSessions.push(ctx.sessionId)
            await accounts.credential(account, config.accounts[account]!, ctx)
            return {
              ok: true,
              account,
              operation: request.operation,
              service: testCase.name,
              data: testCase.answer(request.operation),
              trust: "untrusted",
            }
          },
        }
        const sessionId = `sess-${testCase.name}`
        await testCase.run(runtime, { sessionId, agentId: "agent-1" })

        expect(seenReadSessions.every((sid) => sid === sessionId), testCase.name).toBe(true)
        expect(seenReadScopes.length, testCase.name).toBeGreaterThan(0)
        for (const scoped of seenReadScopes) {
          expect([...(scoped ?? [])].sort(), testCase.name).toEqual([...testCase.expected].sort())
        }
        expect(calls.length, testCase.name).toBe(1) // ownerOf + read share the exact scoped cache entry for this source+session
        expect(calls[0]?.sessionID, testCase.name).toBe(sessionId)
        expect(calls[0]?.scopes, testCase.name).toEqual(testCase.expected)
        expect(calls[0]?.scope, testCase.name).toBe(testCase.expected.join(" "))
      })
    }
  })

  it("isolates cached broker tokens by requested scopes while keeping conversation defaults intact", async () => {
    await withMockBridge(async (calls) => {
      const { config } = makeAccounts()
      const profile = config.accounts["work"]!
      const cache = createBrokerCredentialCache()

      const conv = await cache("work", profile, undefined, { sessionID: "s1" })
      const gmail = await cache("work", profile, undefined, { sessionID: "s1", scopes: EVENT_SOURCE_READ_SCOPES.gmail })
      const gmailAgain = await cache("work", profile, undefined, { sessionID: "s1", scopes: EVENT_SOURCE_READ_SCOPES.gmail })
      const calendar = await cache("work", profile, undefined, { sessionID: "s1", scopes: EVENT_SOURCE_READ_SCOPES.calendar })
      const chat = await cache("work", profile, undefined, { sessionID: "s1", scopes: [...EVENT_SOURCE_READ_SCOPES.chat].reverse() })
      const chatAgain = await cache("work", profile, undefined, { sessionID: "s1", scopes: EVENT_SOURCE_READ_SCOPES.chat })

      expect(conv.access).toBe("tok-1")
      expect(gmail.access).toBe("tok-2")
      expect(gmailAgain.access).toBe("tok-2")
      expect(calendar.access).toBe("tok-3")
      expect(chat.access).toBe("tok-4")
      expect(chatAgain.access).toBe("tok-4")
      expect(calls).toHaveLength(4)

      // Default (unscoped) call still requests the profile's full configured scopes (including write scopes).
      expect(calls[0]?.scopes?.some((scope) => scope.endsWith("/gmail.modify") || scope.endsWith("/gmail.send"))).toBe(true)
      expect(calls[1]?.scopes).toEqual(["https://www.googleapis.com/auth/gmail.readonly"])
      expect(calls[2]?.scopes).toEqual(["https://www.googleapis.com/auth/calendar.readonly"])
      expect(calls[3]?.scopes).toEqual([
        "https://www.googleapis.com/auth/chat.memberships.readonly",
        "https://www.googleapis.com/auth/chat.messages.readonly",
        "https://www.googleapis.com/auth/chat.spaces.readonly",
      ])

      // Session-level invalidate clears both unscoped and scoped entries for s1 only.
      const other = await cache("work", profile, undefined, { sessionID: "s2", scopes: EVENT_SOURCE_READ_SCOPES.gmail })
      cache.invalidate("work", "s1")
      const convRefreshed = await cache("work", profile, undefined, { sessionID: "s1" })
      const gmailRefreshed = await cache("work", profile, undefined, { sessionID: "s1", scopes: EVENT_SOURCE_READ_SCOPES.gmail })
      const otherStillCached = await cache("work", profile, undefined, { sessionID: "s2", scopes: EVENT_SOURCE_READ_SCOPES.gmail })

      expect(convRefreshed.access).not.toBe(conv.access)
      expect(gmailRefreshed.access).not.toBe(gmail.access)
      expect(otherStillCached.access).toBe(other.access)
    })
  })

  it("cross-checks EVENT_SOURCE_READ_SCOPES against manifest/generated.json and keeps chat scopes under 256 chars", () => {
    const catalogue = JSON.parse(readFileSync(new URL("../../manifest/generated.json", import.meta.url), "utf8")) as {
      commands: { id: string; category: string; scopes: string[] }[]
    }
    const sourceOps: Record<keyof typeof EVENT_SOURCE_READ_SCOPES, readonly string[]> = {
      gmail: ["gmail.search_threads", "gmail.get_thread"],
      calendar: ["calendar.list_calendars", "calendar.list_events"],
      drive: ["drive.search_files"],
      chat: ["chat.search_conversations", "chat.list_messages"],
    }
    for (const [source, ops] of Object.entries(sourceOps) as [keyof typeof EVENT_SOURCE_READ_SCOPES, readonly string[]][]) {
      const scopes = EVENT_SOURCE_READ_SCOPES[source]
      expect(scopes.join(" ").length, source).toBeLessThan(256)
      for (const scope of scopes) {
        expect(scope.endsWith(".readonly"), `${source}:${scope}`).toBe(true)
      }
      for (const op of ops) {
        const command = catalogue.commands.find((entry) => entry.id === op)
        expect(command, op).toBeDefined()
        expect(command!.category, op).toBe("read")
        expect(grants(acceptedScopes(op), scopes), `${source}:${op}`).toBe(true)
        if (op === "chat.search_conversations") {
          for (const required of command!.scopes) {
            expect(scopes, `${op}:${required}`).toContain(required)
          }
        }
      }
    }
  })

  it("isolates per-scope invalidation, alias-wide invalidation, forceRefresh, concurrency, sibling accounts and blank scopes", async () => {
    await withMockBridge(async (calls) => {
      const { config } = makeAccounts()
      const profile = config.accounts["work"]!
      const cache = createBrokerCredentialCache()

      // Per-scope invalidation evicts only the named scope tuple.
      const g1 = await cache("work", profile, undefined, { sessionID: "s1", scopes: EVENT_SOURCE_READ_SCOPES.gmail })
      const c1 = await cache("work", profile, undefined, { sessionID: "s1", scopes: EVENT_SOURCE_READ_SCOPES.calendar })
      cache.invalidate("work", "s1", EVENT_SOURCE_READ_SCOPES.gmail)
      const g2 = await cache("work", profile, undefined, { sessionID: "s1", scopes: EVENT_SOURCE_READ_SCOPES.gmail })
      const c2 = await cache("work", profile, undefined, { sessionID: "s1", scopes: EVENT_SOURCE_READ_SCOPES.calendar })
      expect(g2.access).not.toBe(g1.access)
      expect(c2.access).toBe(c1.access)

      // forceRefresh isolates to the targeted scope only.
      const g3 = await cache("work", profile, undefined, { sessionID: "s1", scopes: EVENT_SOURCE_READ_SCOPES.gmail, forceRefresh: true })
      const c3 = await cache("work", profile, undefined, { sessionID: "s1", scopes: EVENT_SOURCE_READ_SCOPES.calendar })
      expect(g3.access).not.toBe(g2.access)
      expect(c3.access).toBe(c2.access)

      // Sibling alias invalidation and alias-wide invalidation stay isolated from other aliases.
      const sib = await cache("personal", profile, undefined, { sessionID: "s1", scopes: EVENT_SOURCE_READ_SCOPES.gmail })
      cache.invalidate("work")
      const g4 = await cache("work", profile, undefined, { sessionID: "s1", scopes: EVENT_SOURCE_READ_SCOPES.gmail })
      const sibAfter = await cache("personal", profile, undefined, { sessionID: "s1", scopes: EVENT_SOURCE_READ_SCOPES.gmail })
      expect(g4.access).not.toBe(g3.access)
      expect(sibAfter.access).toBe(sib.access)

      // Concurrent distinct scopes on the same (alias, sessionID) never collide.
      const [driveCred, chatCred] = await Promise.all([
        cache("work", profile, undefined, { sessionID: "s-conc", scopes: EVENT_SOURCE_READ_SCOPES.drive }),
        cache("work", profile, undefined, { sessionID: "s-conc", scopes: EVENT_SOURCE_READ_SCOPES.chat }),
      ])
      expect(driveCred.access).not.toBe(chatCred.access)

      // Empty or whitespace-only scopes fall back to the default profile scopes.
      const beforeBlank = calls.length
      await cache("work", profile, undefined, { sessionID: "s-blank", scopes: ["", "   "] })
      expect(calls[beforeBlank]?.scopes?.some((scope) => scope.endsWith("/gmail.modify") || scope.endsWith("/gmail.send"))).toBe(true)

      // Keys containing delimiters or NUL bytes in sessionID never collide across sessions or invalidation.
      const a1 = await cache("work", profile, undefined, { sessionID: "s\0a", scopes: EVENT_SOURCE_READ_SCOPES.gmail })
      const a2 = await cache("work", profile, undefined, { sessionID: "s\",a", scopes: EVENT_SOURCE_READ_SCOPES.gmail })
      expect(a1.access).not.toBe(a2.access)
      cache.invalidate("work", "s\0a")
      const a1After = await cache("work", profile, undefined, { sessionID: "s\0a", scopes: EVENT_SOURCE_READ_SCOPES.gmail })
      const a2After = await cache("work", profile, undefined, { sessionID: "s\",a", scopes: EVENT_SOURCE_READ_SCOPES.gmail })
      expect(a1After.access).not.toBe(a1.access)
      expect(a2After.access).toBe(a2.access)
    })
  })
})
