import { readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { checkManifest, readInstalledManifest, type Manifest } from "@we-the-rebel-alliance/plugin-contract/manifest"
import {
  compileReadPolicySource,
  resolveReadPolicyParams,
  resolveSelection,
  type PolicyResult,
  type ReadPolicyManifestSource,
  type ReadPolicySelection,
  type ReadPolicySource,
} from "@we-the-rebel-alliance/plugin-contract/read-policy"
import { CALENDAR_TODAY_INPUT, IMAGE_INPUT } from "../../src/handlers/schemas.js"
import { GMAIL_DEFAULT_QUERY } from "../../src/provider/sources/gmail-events.js"

/**
 * The installed manifest and the v2 read-policy interface must agree on every source's exact scope keys and snapshot
 * parameters. Every value below is synthetic; these checks are offline and call no provider or host.
 */

const root = join(import.meta.dirname, "..", "..")
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { capabilities: unknown }
const checked = checkManifest(pkg.capabilities)
if (!checked.ok) throw new Error(`package.json capabilities are invalid: ${checked.problems.join("; ")}`)
const manifest: Manifest = checked.value
const context = { now: new Date("2026-12-22T10:00:00.000Z"), timeZone: "UTC", me: "mailto:ana.silva@example.test" }

function declared(id: string): ReadPolicyManifestSource {
  const source = manifest.sources.find((candidate) => candidate.id === id)
  if (source === undefined) throw new Error(`missing source ${id}`)
  return source as unknown as ReadPolicyManifestSource
}

function compiled(id: string): ReadPolicySource {
  const result = compileReadPolicySource(declared(id))
  if (!result.ok) throw new Error(`${id}: ${result.failure.message}`)
  return result.value
}

function restricted(values: Record<string, unknown>): { kind: "restricted"; values: Record<string, unknown> } {
  return { kind: "restricted", values }
}

function expectRefusal(result: PolicyResult<unknown>, code: string): void {
  expect(result.ok).toBe(false)
  if (result.ok) throw new Error("expected a refusal")
  expect(result.failure.code).toBe(code)
}

describe("read-policy declarations", () => {
  it("compiles every declared source with exact published scope keys and param bindings", () => {
    for (const source of manifest.sources) {
      const result = compileReadPolicySource(source as unknown as ReadPolicyManifestSource)
      expect(result.ok, result.ok ? "" : `${source.id}: ${result.failure.message}`).toBe(true)
    }

    const gmail = compiled("gws.gmail")
    expect(gmail.scope?.keys).toEqual([
      expect.objectContaining({
        key: "query",
        kind: "opaque",
        describe:
          'One exact Gmail search query, such as "in:inbox" or "label:work"; omitting the scope excludes spam, trash, drafts, Promotions and Social; Updates and Forums remain listed with their labels.',
      }),
      expect.objectContaining({ key: "order", kind: "scalar" }),
    ])
    expect(gmail.scope?.keys[0]?.describe ?? "").not.toContain("similar noise")
    expect(GMAIL_DEFAULT_QUERY).toBe("-in:spam -in:trash -in:drafts -category:promotions -category:social")
    expect(gmail.scope?.keys.every((key) => key.independent !== true)).toBe(true)

    const calendar = compiled("gws.calendar")
    expect(calendar.scope?.keys).toEqual([
      expect.objectContaining({ key: "calendars", kind: "set", cardinality: { min: 1, max: 64 } }),
    ])
    expect(calendar.scope?.keys[0]?.describe).toContain("host-authorised contractRead")
    expect(calendar.scope?.keys[0]?.independent).not.toBe(true)

    const drive = compiled("gws.drive")
    expect(drive.scope?.keys).toEqual([expect.objectContaining({ key: "query", kind: "opaque" })])
    expect(drive.scope?.keys[0]?.describe).toContain("host-authorised contractRead")

    for (const id of ["gws.chat", "gws.gmail.attention", "gws.tasks", "gws.people"]) {
      const source = compiled(id)
      expect(source.scope).toBeUndefined()
      expect(source.params).toBeUndefined()
    }

    const today = compiled("gws.calendar.today")
    expect(today.scope?.keys).toEqual([expect.objectContaining({ key: "calendar", kind: "scalar" })])
    expect(today.params?.["calendarId"]).toMatchObject({
      default: "primary",
      binding: { kind: "scope", key: "calendar" },
    })
    expect(today.params?.["calendarId"]?.me).toBeUndefined()

    const image = compiled("gws.image")
    expect(image.scope?.keys).toEqual([expect.objectContaining({ key: "file", kind: "scalar" })])
    expect(image.params?.["fileId"]).toMatchObject({
      required: true,
      binding: { kind: "scope", key: "file" },
    })
    expect(image.params?.["fileId"]?.default).toBeUndefined()
    expect(image.params?.["fileId"]?.me).toBeUndefined()
  })

  it("refuses a fixed-input collision in a declared snapshot source", () => {
    const today = declared("gws.calendar.today")
    const collision = compileReadPolicySource({
      ...today,
      params: {
        ...(today.params ?? {}),
        source: {
          schema: { type: "string" },
          binding: { kind: "scope", key: "calendar" },
        },
      },
    })
    expectRefusal(collision, "SCHEMA_VIOLATION")
    if (!collision.ok) expect(collision.failure.message).toContain("fixed input")
  })

  it("exposes the same declarations through the installed package manifest", () => {
    const installed = readInstalledManifest(root)
    expect(installed.ok).toBe(true)
    if (!installed.ok) return
    const today = installed.value.manifest.sources.find((source) => source.id === "gws.calendar.today")
    const calendarId = today?.kind === "snapshot" ? today.params?.["calendarId"] : undefined
    expect(calendarId).toMatchObject({
      type: "string",
      default: "primary",
      binding: { kind: "scope", key: "calendar" },
    })
    expect(calendarId?.describe).toContain("host-authorised contractRead")
    expect(calendarId?.describe).toContain("ordinary direct calls check only the input")
    expect(today?.scope?.keys).toEqual([expect.objectContaining({ key: "calendar", kind: "scalar" })])
    const image = installed.value.manifest.sources.find((source) => source.id === "gws.image")
    const fileId = image?.kind === "snapshot" ? image.params?.["fileId"] : undefined
    expect(fileId).toMatchObject({
      type: "string",
      required: true,
      binding: { kind: "scope", key: "file" },
    })
    expect(fileId?.describe).toContain("host-authorised contractRead")
    expect(fileId?.describe).toContain("ordinary direct calls check only the input")
  })

  it("states the contractRead grant rule only on that path and names Gmail's exact default exclusions", () => {
    const properties = (schema: typeof CALENDAR_TODAY_INPUT | typeof IMAGE_INPUT) =>
      schema.properties as Record<string, { description?: string }>
    const calendarId = properties(CALENDAR_TODAY_INPUT)["calendarId"]?.description ?? ""
    expect(calendarId).toContain("host-authorised contractRead")
    expect(calendarId).toContain("ordinary direct calls check only the input")
    expect(calendarId).not.toContain("email address the grant names")
    const fileId = properties(IMAGE_INPUT)["fileId"]?.description ?? ""
    expect(fileId).toContain("host-authorised contractRead")
    expect(fileId).toContain("ordinary direct calls check only the input")
    expect(fileId).not.toContain("the grant must name this exact file.")
    expect(properties(IMAGE_INPUT)["scope"]?.description).toContain("host-authorised contractRead")

    const gmailDescription = compiled("gws.gmail").scope?.keys.find((key) => key.key === "query")?.describe ?? ""
    expect(gmailDescription).toContain("omitting the scope excludes spam, trash, drafts, Promotions and Social")
    expect(gmailDescription).toContain("Updates and Forums remain listed with their labels")
    expect(gmailDescription).not.toContain("similar noise")
  })
})

describe("exact event scopes", () => {
  it("treats Gmail query and order as exact single values, with no subset or changed value", () => {
    const gmail = compiled("gws.gmail")
    const longQuery = `in:anywhere ${"label:work ".repeat(20)}`.trim()
    expect(longQuery.length).toBeGreaterThan(200)
    const grant = restricted({ query: longQuery, order: "newest" })
    const inherited = resolveSelection(gmail.scope, grant, undefined)
    expect(inherited.ok).toBe(true)
    if (inherited.ok) expect(inherited.value).toEqual(grant)
    const exact = resolveSelection(gmail.scope, grant, restricted({ query: longQuery, order: "newest" }))
    expect(exact.ok).toBe(true)
    expectRefusal(resolveSelection(gmail.scope, grant, restricted({ query: "in:inbox", order: "newest" })), "PERMISSION_DENIED")
    expectRefusal(resolveSelection(gmail.scope, grant, restricted({ query: longQuery, order: "oldest" })), "PERMISSION_DENIED")
    expectRefusal(resolveSelection(gmail.scope, grant, restricted({ query: longQuery })), "PERMISSION_DENIED")
    expectRefusal(resolveSelection(gmail.scope, grant, restricted({ query: longQuery, order: "newest", extra: "x" })), "SCHEMA_VIOLATION")
    expectRefusal(resolveSelection(gmail.scope, grant, restricted({ query: "", order: "newest" })), "SCHEMA_VIOLATION")
    expectRefusal(resolveSelection(gmail.scope, { kind: "whole" }, restricted({ query: longQuery, order: "newest" })), "PERMISSION_DENIED")
  })

  it("keeps Calendar's calendar set exact and non-independent, sorted and deduplicated", () => {
    const calendar = compiled("gws.calendar")
    const grant = restricted({ calendars: ["team@example.test", "primary", "primary"] })
    const inherited = resolveSelection(calendar.scope, grant, undefined)
    expect(inherited.ok).toBe(true)
    if (inherited.ok) expect(inherited.value).toEqual(restricted({ calendars: ["primary", "team@example.test"] }))
    expect(resolveSelection(calendar.scope, grant, restricted({ calendars: ["team@example.test", "primary"] })).ok).toBe(true)
    expectRefusal(resolveSelection(calendar.scope, grant, restricted({ calendars: ["primary"] })), "PERMISSION_DENIED")
    expectRefusal(resolveSelection(calendar.scope, grant, restricted({ calendars: ["other@example.test"] })), "PERMISSION_DENIED")
    expectRefusal(resolveSelection(calendar.scope, grant, restricted({ calendars: "primary" })), "SCHEMA_VIOLATION")
    expectRefusal(resolveSelection(calendar.scope, grant, restricted({ calendars: [] })), "SCHEMA_VIOLATION")
    const tooMany = Array.from({ length: 65 }, (_, index) => `calendar-${index}@example.test`)
    expectRefusal(resolveSelection(calendar.scope, restricted({ calendars: tooMany }), undefined), "SCHEMA_VIOLATION")
  })

  it("treats Drive's query as one exact opaque value and Chat as whole-account only", () => {
    const drive = compiled("gws.drive")
    const query = "mimeType = 'application/pdf' and trashed = false"
    const grant = restricted({ query })
    expect(resolveSelection(drive.scope, grant, restricted({ query })).ok).toBe(true)
    expectRefusal(resolveSelection(drive.scope, grant, restricted({ query: "mimeType = 'text/plain'" })), "PERMISSION_DENIED")
    expectRefusal(resolveSelection(drive.scope, grant, restricted({ query: "" })), "SCHEMA_VIOLATION")
    expectRefusal(resolveSelection(drive.scope, { kind: "whole" }, restricted({ query })), "PERMISSION_DENIED")

    const chat = compiled("gws.chat")
    expect(resolveSelection(chat.scope, { kind: "whole" }, undefined).ok).toBe(true)
    expectRefusal(resolveSelection(chat.scope, restricted({ query }), undefined), "PERMISSION_DENIED")
  })
})

describe("exact snapshot selectors", () => {
  it("binds calendar.today to primary by default or one exact granted calendar", () => {
    const today = compiled("gws.calendar.today")
    const primaryGrant = resolveSelection(today.scope, restricted({ calendar: "primary" }), undefined)
    expect(primaryGrant.ok).toBe(true)
    if (!primaryGrant.ok) return
    expect(primaryGrant.value).toEqual(restricted({ calendar: "primary" }))

    const defaults = resolveReadPolicyParams(today, primaryGrant.value, undefined, context)
    expect(defaults.ok).toBe(true)
    if (defaults.ok) expect(defaults.value).toEqual({ calendarId: "primary" })
    const explicitPrimary = resolveReadPolicyParams(today, primaryGrant.value, { calendarId: "primary" }, context)
    expect(explicitPrimary.ok).toBe(true)

    const otherGrant = resolveSelection(today.scope, restricted({ calendar: "team@example.test" }), undefined)
    expect(otherGrant.ok).toBe(true)
    if (otherGrant.ok) {
      const other = resolveReadPolicyParams(today, otherGrant.value, { calendarId: "team@example.test" }, context)
      expect(other.ok).toBe(true)
      if (other.ok) expect(other.value).toEqual({ calendarId: "team@example.test" })
      expectRefusal(resolveReadPolicyParams(today, otherGrant.value, { calendarId: "primary" }, context), "PERMISSION_DENIED")
    }
    expectRefusal(resolveReadPolicyParams(today, primaryGrant.value, { calendarId: "team@example.test" }, context), "PERMISSION_DENIED")
    expectRefusal(resolveReadPolicyParams(today, primaryGrant.value, { calendarId: "$me" }, context), "SCHEMA_VIOLATION")
    expectRefusal(resolveReadPolicyParams(today, primaryGrant.value, { calendarId: context.me }, context), "PERMISSION_DENIED")

    const ownerGrant = resolveSelection(today.scope, restricted({ calendar: context.me }), undefined)
    expect(ownerGrant.ok).toBe(true)
    if (ownerGrant.ok) expect(resolveReadPolicyParams(today, ownerGrant.value, { calendarId: context.me }, context).ok).toBe(true)

    const whole = resolveSelection(today.scope, { kind: "whole" }, undefined)
    expect(whole.ok).toBe(true)
    if (whole.ok) expectRefusal(resolveReadPolicyParams(today, whole.value, undefined, context), "PERMISSION_DENIED")
    expectRefusal(resolveSelection(today.scope, restricted({}), undefined), "SCHEMA_VIOLATION")
    expectRefusal(resolveSelection(today.scope, restricted({ calendar: "" }), undefined), "SCHEMA_VIOLATION")
    const wrongKey = resolveSelection(today.scope, restricted({ calendars: ["primary"] }), undefined)
    expectRefusal(wrongKey, "SCHEMA_VIOLATION")
  })

  it("binds image fileId to one exact granted file and requires the selector", () => {
    const image = compiled("gws.image")
    const grant = resolveSelection(image.scope, restricted({ file: "file-example" }), undefined)
    expect(grant.ok).toBe(true)
    if (!grant.ok) return
    expect(grant.value).toEqual(restricted({ file: "file-example" }))
    const read = resolveReadPolicyParams(image, grant.value, { fileId: "file-example" }, context)
    expect(read.ok).toBe(true)
    if (read.ok) expect(read.value).toEqual({ fileId: "file-example" })

    expectRefusal(resolveReadPolicyParams(image, grant.value, undefined, context), "SCHEMA_VIOLATION")
    expectRefusal(resolveReadPolicyParams(image, grant.value, {}, context), "SCHEMA_VIOLATION")
    expectRefusal(resolveReadPolicyParams(image, grant.value, { fileId: "file-other" }, context), "PERMISSION_DENIED")
    expectRefusal(resolveReadPolicyParams(image, grant.value, { fileId: "$me" }, context), "SCHEMA_VIOLATION")
    expectRefusal(resolveReadPolicyParams(image, { kind: "whole" } satisfies ReadPolicySelection, { fileId: "file-example" }, context), "PERMISSION_DENIED")
    expectRefusal(resolveSelection(image.scope, restricted({ file: "file-example" }), restricted({ file: "file-other" })), "PERMISSION_DENIED")
    expectRefusal(resolveSelection(image.scope, restricted({}), undefined), "SCHEMA_VIOLATION")
    expectRefusal(resolveSelection(image.scope, restricted({ wrong: "file-example" }), undefined), "SCHEMA_VIOLATION")
    expectRefusal(resolveSelection(image.scope, { kind: "whole" }, restricted({ file: "file-example" })), "PERMISSION_DENIED")
  })
})
