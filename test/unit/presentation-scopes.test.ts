import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { read as contractRead, type ReadHost } from "@we-the-rebel-alliance/plugin-contract/read"
import type { ReadPolicySelection } from "@we-the-rebel-alliance/plugin-contract/read-policy"
import { createHost } from "@we-the-rebel-alliance/plugin-contract/kit"
import { readInstalledManifest } from "@we-the-rebel-alliance/plugin-contract/manifest"
import { connectionPage, connectionView, parsePresentation } from "@we-the-rebel-alliance/plugin-contract/presentation"
import { manifest } from "../../src/manifest.js"
import { requestedScopes, scopeUrl, serviceScopes, shortScope } from "../../src/provider/domain/scopes.js"
import { normalizeCalendarId } from "../../src/provider/sources/calendar.js"
import { installFakeGwscli } from "../support/fake.js"

const root = join(import.meta.dirname, "..", "..")
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { capabilities: unknown }
const rawPresentation = JSON.parse(readFileSync(join(root, "presentation.v1.json"), "utf8")) as unknown
const presentation = parsePresentation(rawPresentation, pkg.capabilities)
const fake = installFakeGwscli()
const writeRoot = mkdtempSync(join(tmpdir(), "gws-params-"))

afterAll(() => {
  fake.cleanup()
  rmSync(writeRoot, { recursive: true, force: true })
})

const SERVICES = ["calendar", "chat", "docs", "drive", "gmail", "people", "sheets", "slides", "tasks"]

describe("scopes and branded presentation", () => {
  it("describes every requested scope specifically, with no generic placeholder", () => {
    const descriptions = presentation.connection?.scopeDescriptions ?? {}
    const requested = new Set(["openid", "https://www.googleapis.com/auth/userinfo.email", "https://www.googleapis.com/auth/userinfo.profile"])
    for (const service of SERVICES) for (const scope of serviceScopes(service).write) requested.add(scope)
    expect(requested.size).toBe(38)
    for (const scope of requested) {
      expect(descriptions[scope], `description for ${scope}`).toBeTruthy()
      expect(descriptions[scope], `description for ${scope}`).not.toBe("Access Google Workspace for this permission.")
      expect(descriptions[scope]!.length).toBeLessThanOrEqual(240)
    }
    // Read-only requested scopes are a strict subset of write scopes, and identity scopes are always requested.
    const read = requestedScopes(SERVICES, "read")
    const write = requestedScopes(SERVICES, "write")
    expect(read).toContain("openid")
    expect(read).toContain("https://www.googleapis.com/auth/gmail.readonly")
    expect(read).not.toContain("https://www.googleapis.com/auth/gmail.send")
    expect(write).toContain("https://www.googleapis.com/auth/gmail.send")
    expect(new Set(read).size).toBe(read.length)
    expect(new Set(write).size).toBe(write.length)
    for (const scope of read) expect(write).toContain(scope)
  })

  it("formats short scope names cleanly and expands them back to URLs", () => {
    expect(shortScope("https://www.googleapis.com/auth/gmail.readonly")).toBe("gmail.readonly")
    expect(shortScope("https://www.googleapis.com/auth/drive.file")).toBe("drive.file")
    expect(shortScope("openid")).toBe("openid")
    expect(shortScope("https://example.test/custom.scope")).toBe("https://example.test/custom.scope")
    expect(scopeUrl("gmail.readonly")).toBe("https://www.googleapis.com/auth/gmail.readonly")
    expect(scopeUrl("openid")).toBe("openid")
    expect(() => scopeUrl("not a scope")).toThrow(/not an OAuth scope/)
    const descriptions = presentation.connection?.scopeDescriptions ?? {}
    expect(Object.keys(descriptions)).toHaveLength(38)
    for (const scope of [
      "https://www.googleapis.com/auth/calendar.events.readonly",
      "https://www.googleapis.com/auth/chat.memberships.readonly",
      "https://www.googleapis.com/auth/chat.messages.readonly",
      "https://www.googleapis.com/auth/chat.spaces.readonly",
      "https://www.googleapis.com/auth/chat.users.readstate",
      "https://www.googleapis.com/auth/chat.users.readstate.readonly",
      "https://www.googleapis.com/auth/chat.users.spacesettings",
    ]) {
      expect(descriptions[scope], scope).toBeTruthy()
      expect(descriptions[scope], scope).not.toBe("Access Google Workspace for this permission.")
    }
  })

  it("renders neutral and alternate-brand screens and fails closed on a wrong account", () => {
    const cases = JSON.parse(readFileSync(join(root, "fixtures", "presentation", "cases.json"), "utf8")) as {
      cases: { name: string; view: { stage: string; accessCount: number; scopes: string[] }; html: string }[]
    }
    expect(cases.cases.map((entry) => entry.name)).toEqual(["neutral", "brand-acme", "brand-globex", "wrong-account"])
    const neutral = cases.cases.find((entry) => entry.name === "neutral")!
    expect(neutral.view.stage).toBe("review")
    expect(neutral.view.accessCount).toBe(38)
    const wrong = cases.cases.find((entry) => entry.name === "wrong-account")!
    expect(wrong.view.stage).toBe("failed")
    const html = Object.fromEntries(cases.cases.map((entry) => [entry.name, readFileSync(join(root, "fixtures", "presentation", entry.html), "utf8")]))
    expect(html["neutral"]).not.toContain("Acme Workspace")
    expect(html["neutral"]).not.toContain("Globex Cloud")
    expect(html["brand-acme"]).toContain("Acme Workspace")
    expect(html["brand-globex"]).toContain("Globex Cloud")
    expect(html["wrong-account"]).toContain("Connection failed")

    const providerIcon = ""
    const base = { presentation, providerIcon, stage: "review" as const, scopes: neutral.view.scopes }
    const branded = connectionPage({ ...base, brand: { name: "Sample <script> host", accent: "#3454bc" } })
    expect(branded).toContain("Sample &lt;script&gt; host")
    expect(branded).not.toContain("<script>")
    const target = { host: "host.example", subject: "ana.silva@example.test", workspace: "example.test", provider: "gws", alias: "work", attempt: "attempt-1" }
    expect(
      connectionView({
        ...base,
        stage: "connected",
        target,
        observation: { state: "ready", grantedScopes: neutral.view.scopes, target },
      }).stage,
    ).toBe("connected")
    expect(
      connectionView({
        ...base,
        stage: "connected",
        target,
        observation: { state: "ready", grantedScopes: neutral.view.scopes, target: { ...target, subject: "sam.okafor@example.test" } },
      }).stage,
    ).toBe("failed")
    // Alias changes and missing scopes are distinct: a callback for another alias fails closed, and a reduced grant
    // shows only what was verified rather than the requested list.
    expect(
      connectionView({
        ...base,
        stage: "connected",
        target,
        observation: { state: "ready", grantedScopes: neutral.view.scopes, target: { ...target, alias: "personal" } },
      }).stage,
    ).toBe("failed")
    const reduced = connectionView({
      ...base,
      stage: "connected",
      target,
      observation: { state: "ready", grantedScopes: ["https://www.googleapis.com/auth/gmail.readonly"], target },
    })
    expect(reduced.stage).toBe("connected")
    expect(reduced.access).toEqual([
      {
        scope: "https://www.googleapis.com/auth/gmail.readonly",
        description: presentation.connection?.scopeDescriptions?.["https://www.googleapis.com/auth/gmail.readonly"],
      },
    ])
    expect(presentation.connection?.setup).toEqual({ kind: "provider_registration", audience: "admin" })
    expect(presentation.connection?.accountLabel).toBe("Google account")
    expect(presentation.connection?.instructions).toContain("Use this client for an AI-powered agent")
  })
})

describe("source declarations and exact scope-bound selectors", () => {
  it("keeps all ten sources personal, classified, free and scoped as declared", () => {
    expect(manifest.sources).toHaveLength(10)
    for (const source of manifest.sources) {
      expect(source.private).toBe(true)
      expect(source.category).toBeTruthy()
      expect(source.operations.length).toBeGreaterThan(0)
      expect(source.cost.class).toBe("free")
      // Every advertised signal is a real changed-bus emitter; file snapshots advertise none.
      if (source.id === "gws.image" || source.id === "gws.doc" || source.id === "gws.people") expect(source.signals).toBeUndefined()
      else expect(source.signals).toEqual(["bus"])
      expect(manifest.methods[source.method]?.class).toBe("read")
    }
    const today = manifest.sources.find((source) => source.id === "gws.calendar.today")
    expect(today?.kind).toBe("snapshot")
    if (today?.kind !== "snapshot") return
    expect(today.scope?.keys).toEqual([expect.objectContaining({ key: "calendar", kind: "scalar" })])
    expect(today.params?.["calendarId"]).toMatchObject({ type: "string", default: "primary", binding: { kind: "scope", key: "calendar" } })
    expect(today.params?.["calendarId"]).not.toHaveProperty("me")
    const image = manifest.sources.find((source) => source.id === "gws.image")
    expect(image?.kind).toBe("snapshot")
    if (image?.kind !== "snapshot") return
    expect(image.scope?.keys).toEqual([expect.objectContaining({ key: "file", kind: "scalar" })])
    expect(image.params?.["fileId"]).toMatchObject({ type: "string", required: true, binding: { kind: "scope", key: "file" } })
    expect(image.params?.["fileId"]).not.toHaveProperty("me")
    const doc = manifest.sources.find((source) => source.id === "gws.doc")
    expect(doc?.kind).toBe("snapshot")
    if (doc?.kind !== "snapshot") return
    expect(doc.output).toBe("note")
    expect(doc.scope?.keys).toEqual([expect.objectContaining({ key: "file", kind: "scalar" })])
    expect(doc.params?.["fileId"]).toMatchObject({ type: "string", required: true, binding: { kind: "scope", key: "file" } })
  })

  it("reads primary by default through the installed manifest and refuses $me or a changed calendar", async () => {
    expect(normalizeCalendarId(undefined)).toBe("primary")
    expect(normalizeCalendarId("mailto:ana.silva@example.test")).toBe("ana.silva@example.test")
    expect(normalizeCalendarId("primary")).toBe("primary")
    expect(() => normalizeCalendarId("$me")).toThrowError(/INPUT_INVALID/)
    expect(() => normalizeCalendarId("two calendars")).toThrowError(/INPUT_INVALID/)
    expect(() => normalizeCalendarId("")).toThrowError(/INPUT_INVALID/)

    const installed = readInstalledManifest(root)
    expect(installed.ok).toBe(true)
    if (!installed.ok) return
    const run = await createHost({
      directory: root,
      version: "2.6.7",
      pluginId: "gws",
      options: {
        access: "all",
        accounts: { work: { mode: "access_token", enabledServices: ["calendar", "drive"], tokenEnv: "HOME" } },
        audit: { enabled: false },
        binary: { path: fake.binary },
      },
    })
    try {
      expect(run.failure).toBeUndefined()
      let selection: ReadPolicySelection = { kind: "restricted", values: { calendar: "primary" } }
      const host: ReadHost = {
        policy: {
          authority: {
            async resolve(query) {
              return {
                ok: true,
                evidence: {
                  principal: "principal:test",
                  consumer: query.consumer,
                  tenant: "tenant:test",
                  destination: { id: "personal-test", kind: "personal", authorized: true },
                  bindingId: "binding-test",
                  plugin: query.plugin,
                  package: query.package,
                  version: query.version,
                  source: query.source,
                  account: query.account,
                  manifestHash: query.manifestHash,
                  consentHash: query.consentHash ?? `sha256:${"b".repeat(64)}`,
                  packageHash: `sha256:${"c".repeat(64)}`,
                  grantId: query.grantId,
                  grantRevision: 1,
                  selection,
                },
              }
            },
          },
        },
        async openSession({ rules }) {
          const sessionID = await run.session(rules)
          return { sessionID, async close() {} }
        },
        async status() {
          return { accounts: [{ alias: "work", state: "ready" }] }
        },
        async call(request) {
          const answer = await run.call(request.method, request.input, { sessionID: request.sessionID })
          if (!answer.ok) throw new Error(`${answer.code}: ${answer.message}`)
          return answer.output
        },
      }
      const grant = { consumer: "consumer:test", source: "gws.calendar.today", account: "work", manifestHash: installed.value.hash }
      const context = { now: new Date(), timeZone: "Europe/London", me: "mailto:ana.silva@example.test" }
      const outcome = await contractRead(host, {
        installed: installed.value,
        source: "gws.calendar.today",
        grant,
        consumer: "consumer:test",
        policy: { grantId: "grant-today", selection },
        context,
      })
      expect(outcome.ok, outcome.ok ? "" : outcome.failure.message).toBe(true)
      if (outcome.ok && outcome.kind === "snapshot") {
        expect(outcome.snapshot.trust).toBe("untrusted")
        expect(outcome.snapshot.data).toHaveProperty("items")
      }
      const refusedMe = await contractRead(host, {
        installed: installed.value,
        source: "gws.calendar.today",
        grant,
        consumer: "consumer:test",
        policy: { grantId: "grant-today", selection },
        params: { calendarId: "$me" },
        context,
      })
      expect(refusedMe.ok).toBe(false)
      if (!refusedMe.ok) expect(refusedMe.failure.message).toMatch(/\$me/)
      const changed = await contractRead(host, {
        installed: installed.value,
        source: "gws.calendar.today",
        grant,
        consumer: "consumer:test",
        policy: { grantId: "grant-today", selection },
        params: { calendarId: "team@example.test" },
        context,
      })
      expect(changed.ok).toBe(false)
      if (!changed.ok) expect(changed.failure.code).toBe("PERMISSION_DENIED")

      selection = { kind: "restricted", values: { file: "file-example" } }
      const image = await contractRead(host, {
        installed: installed.value,
        source: "gws.image",
        grant: { consumer: "consumer:test", source: "gws.image", account: "work", manifestHash: installed.value.hash },
        consumer: "consumer:test",
        policy: { grantId: "grant-image", selection },
        params: { fileId: "file-example" },
        context,
      })
      expect(image.ok, image.ok ? "" : image.failure.message).toBe(true)
      if (image.ok && image.kind === "snapshot") expect(String(image.snapshot.data["dataUri"])).toMatch(/^data:image\/png;base64,/)
    } finally {
      await run.close()
    }
  })
})
