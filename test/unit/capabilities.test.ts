import { describe, expect, it } from "vitest"
import { readInstalledManifest, sourceCategoryOf } from "@we-the-rebel-alliance/plugin-contract/manifest"
import { renderGeneratedDocs } from "@we-the-rebel-alliance/plugin-contract/conformance"
import { readFileSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { MAIL_ARCHIVE_INPUT, MAIL_ARCHIVE_OUTPUT, MAIL_REPLY_INPUT, MAIL_REPLY_OUTPUT, ACTION_INPUT, ACTION_OUTPUT } from "../../src/handlers/schemas.js"

const root = new URL("../../", import.meta.url).pathname

describe("capabilities", () => {
  const installed = readInstalledManifest(root)
  if (!installed.ok) throw new Error(installed.problems.join("; "))
  const manifest = installed.value.manifest

  it("is a valid v1 manifest for the gws package", () => {
    expect(manifest.plugin.name).toBe("gws")
    expect(installed.value.package).toBe("@we-the-rebel-alliance/gws-plugin")
    expect(manifest.plugin.summary.length).toBeLessThanOrEqual(300)
    expect(manifest.plugin.host).toEqual({ opencode: ">=2.4.5 <2.6.0", tested: ["2.5.1"] })
  })

  it("declares the 25 register methods and Google's 30 Gmail MCP tools", () => {
    const register = ["status", "catalog", "schema", "read", "events_list", "calendar_today", "gmail_attention", "images_read", "probe",
      "plan_write", "plan_send", "plan_share", "plan_delete", "plan_export", "plan_admin", "plan_reply_mail", "plan_archive_mail",
      "write", "send", "share", "delete", "export", "admin", "reply_mail", "archive_mail"]
    const tools = ["apply_sensitive_message_label", "apply_sensitive_thread_label", "create_draft", "create_filter",
      "create_label", "forward", "get_draft", "get_message", "get_thread", "label_message", "label_thread",
      "list_drafts", "list_filters", "list_labels", "mark_message_spam", "mark_thread_spam", "reply",
      "search_threads", "send_message", "trash_message", "trash_thread", "unlabel_message", "unlabel_thread",
      "unmark_message_spam", "unmark_thread_spam", "untrash_message", "untrash_thread", "update_draft",
      "update_label", "update_message_labels"]
    expect(Object.keys(manifest.methods).sort()).toEqual([...register, ...tools.map((tool) => `mcp:${tool}`)].sort())
    const byClass = Object.fromEntries(Object.entries(manifest.methods).map(([name, item]) => [name, item.class]))
    expect(byClass).toMatchObject({ status: "read", write: "write", send: "send", share: "share", delete: "delete", export: "export", admin: "admin" })
    for (const commit of ["write", "send", "share", "delete", "export", "admin"]) {
      expect(manifest.methods[commit]?.commits).toBe(`plan_${commit}`)
      expect(manifest.methods[`plan_${commit}`]?.plans).toBe(true)
    }
    expect(manifest.accounts?.via).toBe("mcp")
    for (const tool of tools) {
      const row = manifest.methods[`mcp:${tool}`]
      expect(row, tool).toBeDefined()
      if (row?.class === "read") {
        expect(row.effect, tool).toBeUndefined()
        continue
      }
      expect(row?.effect, tool).toBe("ask")
    }
    expect(manifest.methods["mcp:search_threads"]?.class).toBe("read")
  })

  it("declares the attention feed and the two mail actions, with one preview and one commit each", () => {
    const feed = manifest.sources.find((source) => source.id === "gws.gmail.attention")
    expect(feed).toMatchObject({
      kind: "snapshot",
      output: "inbox",
      method: "gmail_attention",
      input: { source: "gmail-attention" },
      service: { id: "gws.gmail", label: "Gmail" },
      operations: ["gmail.users.messages.list", "gmail.users.messages.get"],
      private: true,
      cost: { class: "free" },
      urlHosts: ["mail.google.com"],
    })
    expect(manifest.methods["gmail_attention"]).toMatchObject({ class: "read", accounts: "optional" })

    expect(manifest.actions.map((action) => action.id)).toEqual(["gws.mail.reply", "gws.mail.archive", "gws.write", "gws.send", "gws.share", "gws.delete", "gws.export", "gws.admin"])
    const reply = manifest.actions.find((action) => action.id === "gws.mail.reply")
    expect(reply).toMatchObject({ effect: "notify", preview: "plan_reply_mail", commit: "reply_mail", input: MAIL_REPLY_INPUT, output: MAIL_REPLY_OUTPUT })
    const archive = manifest.actions.find((action) => action.id === "gws.mail.archive")
    expect(archive).toMatchObject({ effect: "local", preview: "plan_archive_mail", commit: "archive_mail", input: MAIL_ARCHIVE_INPUT, output: MAIL_ARCHIVE_OUTPUT })

    for (const [plan, commit, operations] of [
      ["plan_reply_mail", "reply_mail", ["gmail.users.getProfile", "gmail.users.threads.get", "gmail.reply", "gmail.users.messages.get"]],
      ["plan_archive_mail", "archive_mail", ["gmail.users.threads.get", "gmail.users.threads.modify"]],
    ] as const) {
      expect(manifest.methods[plan]).toMatchObject({ class: "read", plans: true, accounts: "optional", operations })
      expect(manifest.methods[commit]?.commits).toBe(plan)
      expect(manifest.methods[commit]?.class).toBe(commit === "reply_mail" ? "send" : "write")
      // The action route's pair is not the agent's: Google's Gmail MCP tools are.
      expect(manifest.methods[plan]?.effect).toBe("deny")
      expect(manifest.methods[commit]?.effect).toBe("deny")
    }
  })

  it("declares an action for every write it owns, with a title on every input property", () => {
    for (const [method, item] of Object.entries(manifest.methods)) {
      if (item.class === "read" || method.startsWith("mcp:")) continue
      const action = manifest.actions.find((entry) => entry.commit === method)
      expect(action, `${method} has no action`).toBeDefined()
    }
    /** Every object property in a schema, at every depth, carries a non-empty title. */
    const titled = (schema: unknown, where: string): void => {
      if (typeof schema !== "object" || schema === null || Array.isArray(schema)) return
      const record = schema as Record<string, unknown>
      const properties = record["properties"]
      if (typeof properties === "object" && properties !== null && !Array.isArray(properties)) {
        for (const [name, property] of Object.entries(properties as Record<string, unknown>)) {
          const title = (property as Record<string, unknown>)["title"]
          expect(typeof title === "string" && title.length > 0, `${where}/${name} has no title`).toBe(true)
          titled(property, `${where}/${name}`)
        }
      }
      if (record["items"] !== undefined) titled(record["items"], `${where}[]`)
    }
    for (const action of manifest.actions) {
      expect(action.preview, action.id).not.toBe(action.commit)
      expect(manifest.methods[action.preview]?.plans, `${action.id}'s preview writes nothing`).toBe(true)
      expect(manifest.methods[action.commit]?.class, `${action.id}'s commit is a non-read method`).not.toBe("read")
      titled(action.input, action.id)
    }
    for (const method of ["write", "send", "share", "delete", "export", "admin"]) {
      const action = manifest.actions.find((entry) => entry.id === `gws.${method}`)
      expect(action, `gws.${method} is not declared`).toBeDefined()
      expect(action).toMatchObject({ preview: `plan_${method}`, commit: method, output: ACTION_OUTPUT })
      const { description: _declared, ...input } = action!.input as Record<string, unknown>
      const { description: _expected, ...expected } = ACTION_INPUT as Record<string, unknown>
      expect(input).toEqual(expected)
    }
  })

  it("declares one service per Google service and at least changed", () => {
    const services = Object.fromEntries(manifest.sources.map((source) => [source.id, source.service]))
    expect(services["gws.gmail"]).toEqual({ id: "gws.gmail", label: "Gmail" })
    expect(services["gws.gmail.attention"]).toEqual({ id: "gws.gmail", label: "Gmail" })
    expect(services["gws.calendar"]).toEqual({ id: "gws.calendar", label: "Calendar" })
    expect(services["gws.calendar.today"]).toEqual({ id: "gws.calendar", label: "Calendar" })
    expect(services["gws.image"]).toEqual({ id: "gws.drive", label: "Drive" })
    expect(manifest.events).toEqual({ changed: {} })
  })

  it("declares a neutral category on every source and no app-only capture mapping", () => {
    expect(manifest.sources.map((source) => [source.id, source.category])).toEqual([
      ["gws.gmail", "email"],
      ["gws.gmail.attention", "email"],
      ["gws.calendar", "calendar"],
      ["gws.calendar.today", "calendar"],
      ["gws.image", "file"],
    ])
    expect(manifest["x-memory2"]).toBeUndefined()
    expect(sourceCategoryOf(manifest.sources.find((source) => source.id === "gws.gmail")!)).toBe("email")
    expect(sourceCategoryOf(manifest.sources.find((source) => source.id === "gws.calendar")!)).toBe("calendar")
    expect(sourceCategoryOf(manifest.sources.find((source) => source.id === "gws.image")!)).toBe("file")
  })

  it("follows the tool that answers a Gmail thread, not read", () => {
    // The pattern names the pass-through tool for every alias; read no longer declares the operation.
    expect(manifest.methods["mcp:get_thread"]?.class).toBe("read")
    expect(manifest.methods.read?.operations).not.toContain("gmail.users.threads.get")
  })

  it("names no tool that is not declared, and keeps every skill description within 300 characters", () => {
    const declared = new Set(Object.keys(manifest.methods))
    for (const file of readdirSync(join(root, "skills"))) {
      const text = readFileSync(join(root, "skills", file, "SKILL.md"), "utf8")
      const description = /^description:\s*(.+)$/m.exec(text)?.[1] ?? ""
      expect(description.length, file).toBeGreaterThan(0)
      expect(description.length, file).toBeLessThanOrEqual(300)
      for (const match of text.matchAll(/tools\.gws\.([a-z][a-z0-9_]*)/g)) expect(declared.has(match[1]!), match[1]).toBe(true)
      for (const match of text.matchAll(/\bgws_([a-z][a-z0-9_]*)/g)) {
        expect(declared.has(match[1]!) || declared.has(`mcp:${match[1]!}`), match[1]).toBe(true)
      }
    }
  })

  it("renders the generated sections the docs carry", () => {
    const sections = renderGeneratedDocs(manifest)
    const read = (file: string) => readFileSync(join(root, file), "utf8")
    expect(read("README.md")).toContain(sections.capabilities.trim().slice(0, 20))
    expect(read("docs/capabilities.md")).toContain(sections.capabilities.trim().slice(0, 20))
    expect(read("docs/configuration.md")).toContain(sections.configuration.trim())
    expect(read("docs/accounts.md")).toContain(sections.accounts.trim())
    expect(read("docs/automations.md")).toContain(sections.automations.trim())
  })
})
