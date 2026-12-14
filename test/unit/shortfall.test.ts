import { describe, expect, it } from "vitest"
import { shortfallFor, statusShortfalls } from "../../src/provider/auth/shortfall.js"
import { requestedScopes } from "../../src/provider/domain/scopes.js"
import { manifest } from "../../src/manifest.js"
import { account, testConfig } from "../support/config.js"

const profile = (options: Parameters<typeof account>[0] = {}) => testConfig({ accounts: { personal: account(options) } }).accounts.personal!

describe("a shortfall", () => {
  it("offers a sign-in with write when a write scope is missing", () => {
    const calendar = profile({ services: ["calendar"] })
    expect(shortfallFor("calendar.events.insert", calendar, requestedScopes(["calendar"], "read"))).toEqual({
      what: "Google Calendar: change your events",
      fix: "sign_in",
      signIn: { access: "write" },
    })
  })

  it("offers a sign-in with read when a read scope is missing", () => {
    const calendar = profile({ services: ["calendar"] })
    expect(shortfallFor("calendar.events.list", calendar, [])).toEqual({
      what: "Google Calendar: read your events",
      fix: "sign_in",
      signIn: { access: "read" },
    })
  })

  it("says settings when a per-service access map keeps the scope outside what a sign-in asks for", () => {
    const narrowed = profile({ services: ["gmail", "calendar"], access: { gmail: "write" } })
    expect(shortfallFor("calendar.events.insert", narrowed, requestedScopes(["gmail", "calendar"], { gmail: "write" }))).toEqual({
      what: "Google Calendar: change your events",
      fix: "settings",
    })
  })

  it("says settings when access is explicitly read, an on-demand scope is missing, or the service is not enabled", () => {
    const readOnly = profile({ services: ["calendar"], access: "read" })
    expect(shortfallFor("calendar.events.insert", readOnly, requestedScopes(["calendar"], "read"))).toMatchObject({ what: "Google Calendar: change your events", fix: "settings" })
    const drive = profile({ services: ["drive"] })
    expect(shortfallFor("drive.apps.list", drive, requestedScopes(["drive"], "read"))).toEqual({ what: "Google Drive: read your files", fix: "settings" })
    const gmailOnly = profile({ services: ["gmail"] })
    expect(shortfallFor("calendar.events.list", gmailOnly, requestedScopes(["gmail"], "read"))).toEqual({ what: "Google Calendar: read your events", fix: "settings" })
  })

  it("says none for a scope only an app's credentials hold, and provider_admin for one a Workspace admin must allow", () => {
    const chat = profile({ services: ["chat"], access: "write" })
    expect(shortfallFor("chat.spaces.messages.attachments.get", chat, requestedScopes(["chat"], "write"))).toEqual({
      what: "Google Chat: read your messages",
      fix: "none",
    })
    const keep = profile({ services: ["gmail", "keep"], access: "write" })
    expect(shortfallFor("keep.notes.list", keep, requestedScopes(["gmail", "keep"], "write"))).toEqual({
      what: "Google Keep: read your notes",
      fix: "provider_admin",
    })
  })

  it("is absent once the grant covers the operation", () => {
    const calendar = profile({ services: ["calendar"] })
    expect(shortfallFor("calendar.events.insert", calendar, requestedScopes(["calendar"], "write"))).toBeUndefined()
  })

  it("maps broker missing scopes to provider_admin instead of sign_in", () => {
    const broker = testConfig({
      accounts: { corp: { mode: "broker", enabledServices: ["calendar"], access: "write" } },
    }).accounts.corp!
    expect(shortfallFor("calendar.events.insert", broker, requestedScopes(["calendar"], "read"))).toEqual({
      what: "Google Calendar: change your events",
      fix: "provider_admin",
    })
  })
})

describe("status shortfalls", () => {
  it("lists one for each thing a ready account cannot do yet, against the declared methods", () => {
    const calendar = profile({ services: ["gmail", "calendar"] })
    const shortfalls = statusShortfalls(manifest, calendar, requestedScopes(["gmail", "calendar"], "read"))
    expect(shortfalls).toEqual(
      expect.arrayContaining([
        { what: "Google Calendar: change your events", fix: "sign_in", signIn: { access: "write" } },
        { what: "Google Drive: change your files", fix: "settings" },
      ]),
    )
    expect(shortfalls.some((entry) => entry.what === "Gmail: read your mail")).toBe(false)
  })

  it("keeps a settings shortfall when the account's per-service map narrows Read and write", () => {
    const narrowed = profile({ services: ["gmail", "calendar"], access: { gmail: "write" } })
    const shortfalls = statusShortfalls(manifest, narrowed, requestedScopes(["gmail", "calendar"], { gmail: "write" }))
    expect(shortfalls).toEqual(expect.arrayContaining([{ what: "Google Calendar: change your events", fix: "settings" }]))
    expect(shortfalls.some((entry) => entry.what === "Gmail: send your mail")).toBe(false)
  })
})
