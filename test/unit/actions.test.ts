import { describe, expect, it } from "vitest"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { createHost } from "@we-the-rebel-alliance/plugin-contract/kit"
import { installFakeGwscli } from "../support/fake.js"

const root = join(import.meta.dirname, "..", "..")
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
  capabilities: { plugin: { name: string }; actions: { id: string; effect: string; preview: string; commit: string }[]; methods: Record<string, { class: string }> }
}

const fake = installFakeGwscli()

function options(access: "all" | "ask-changes" | "read-only" = "all") {
  return {
    access,
    accounts: { work: { mode: "access_token", enabledServices: ["gmail", "calendar", "chat", "drive", "tasks", "docs", "sheets", "slides"], tokenEnv: "HOME" } },
    audit: { enabled: false },
    binary: { path: fake.binary },
  }
}

/** The rules a session needs to allow a method without an ask, as the kit's own replay uses. */
const ALLOW = [{ action: "*", resource: "*", effect: "allow" } as const]

describe("the manifest's actions", () => {
  it("declares every action with a preview that is a read and a commit that changes something", () => {
    expect(pkg.capabilities.actions.length).toBeGreaterThanOrEqual(28)
    expect(pkg.capabilities.actions.length).toBeLessThanOrEqual(50)
    for (const action of pkg.capabilities.actions) {
      expect(pkg.capabilities.methods[action.preview]?.class).toBe("read")
      expect(pkg.capabilities.methods[action.commit]?.class).not.toBe("read")
      expect(action.preview).not.toBe(action.commit)
    }
  })

  it("covers the six generic classes and every typed Decisions, Inbox and Workspace action", () => {
    const ids = new Set(pkg.capabilities.actions.map((action) => action.id))
    for (const id of [
      "gws.write",
      "gws.send",
      "gws.share",
      "gws.delete",
      "gws.export",
      "gws.revoke",
      "gws.mail.reply",
      "gws.mail.archive",
      "gws.mail.send",
      "gws.mail.forward",
      "gws.mail.draft",
      "gws.mail.label",
      "gws.mail.trash",
      "gws.calendar.rsvp",
      "gws.calendar.event-create",
      "gws.calendar.event-update",
      "gws.calendar.event-delete",
      "gws.chat.send",
      "gws.chat.react",
      "gws.chat.mark-read",
      "gws.tasks.create",
      "gws.tasks.complete",
      "gws.tasks.delete",
      "gws.drive.share",
      "gws.drive.comment",
      "gws.drive.trash",
      "gws.docs.update",
      "gws.sheets.append",
      "gws.slides.update",
    ]) {
      expect(ids.has(id), `${id} is declared`).toBe(true)
    }
  })
})

describe("preview-then-commit", () => {
  it("writes nothing on a preview and needs the exact planId on a commit", async () => {
    const run = await createHost({ directory: root, version: "2.6.7", pluginId: "gws", options: options("all") })
    try {
      expect(run.failure).toBeUndefined()
      const sessionID = await run.session(ALLOW)
      const planned = await run.call("plan_write", { account: "work", operation: "drive.create_file", input: { title: "Example" } }, { sessionID, rules: ALLOW })
      expect(planned.ok, planned.ok ? "" : planned.message).toBe(true)
      if (!planned.ok) return
      const planId = (planned.output as { planId: string }).planId
      expect(typeof planId).toBe("string")
      expect((planned.output as { method: string }).method).toBe("commit_write")
      // A commit with an invented planId is refused, not run.
      const invented = await run.invokeTool("gws.commit_write", { planId: "not-a-plan" }, { sessionID, codemode: true })
      expect(invented.ok).toBe(false)
      if (!invented.ok) expect(invented.message).toMatch(/PLAN_INVALID|no plan/)
      // The real plan commits, and the same planId replays idempotently.
      const committed = await run.invokeTool("gws.commit_write", { planId }, { sessionID, codemode: true })
      expect(committed.ok, committed.ok ? "" : committed.message).toBe(true)
      const replayed = await run.invokeTool("gws.commit_write", { planId }, { sessionID, codemode: true })
      expect(replayed.ok, replayed.ok ? "" : replayed.message).toBe(true)
      if (committed.ok && replayed.ok) expect(replayed.output).toEqual(committed.output)
    } finally {
      await run.close()
    }
  })

  it("refuses a typed action's preview with an input its schema does not describe", async () => {
    const run = await createHost({ directory: root, version: "2.6.7", pluginId: "gws", options: options("all") })
    try {
      const bad = await run.call("plan_chat_send", { account: "work", conversationId: "spaces/AAAA" }, { rules: ALLOW })
      expect(bad.ok).toBe(false)
      if (!bad.ok) expect(bad.code).toBe("rpc.invalid_input")
    } finally {
      await run.close()
    }
  })

  it("refuses a change when the access is read-only, through the agent's own generated rules", async () => {
    const run = await createHost({ directory: root, version: "2.6.7", pluginId: "gws", options: options("read-only") })
    try {
      // No session rules: the agent's generated rules decide, and at read-only a write is denied.
      const planned = await run.call("plan_write", { account: "work", operation: "drive.create_file", input: { title: "Example" } })
      if (!planned.ok) return
      const planId = (planned.output as { planId: string }).planId
      const committed = await run.invokeTool("gws.commit_write", { planId }, { codemode: true })
      expect(committed.ok).toBe(false)
    } finally {
      await run.close()
    }
  })

  it("allows a non-read method over RPC under access all, and refuses it when the user's rules deny it", async () => {
    const run = await createHost({ directory: root, version: "2.6.7", pluginId: "gws", options: options("all") })
    try {
      const sessionID = await run.session(ALLOW)
      const planned = await run.call("plan_write", { account: "work", operation: "drive.create_file", input: { title: "Example" } }, { sessionID, rules: ALLOW })
      if (!planned.ok) return
      const planId = (planned.output as { planId: string }).planId
      // Under access all, every non-denied method is allowed by default and the session's allow rule lets the commit run.
      const committed = await run.call("commit_write", { planId }, { sessionID, rules: ALLOW })
      expect(committed.ok, committed.ok ? "" : committed.message).toBe(true)

      const second = await run.call("plan_write", { account: "work", operation: "drive.create_file", input: { title: "Denied" } }, { sessionID, rules: ALLOW })
      if (!second.ok) return
      const deniedPlanId = (second.output as { planId: string }).planId
      // A user deny rule always applies, even under access all.
      const denySession = await run.session([{ action: "*", resource: "*", effect: "deny" }])
      const denied = await run.call("commit_write", { planId: deniedPlanId }, { sessionID: denySession })
      expect(denied.ok).toBe(false)
      if (!denied.ok) expect(denied.code).toBe("PERMISSION_DENIED")
    } finally {
      await run.close()
    }
  })
})

describe("the action door", () => {
  it("previews through a tool call and commits only with the planId the preview answered", async () => {
    const run = await createHost({ directory: root, version: "2.6.7", pluginId: "gws", options: options("all") })
    try {
      const sessionID = await run.session(ALLOW)
      const previewed = await run.invokeTool("gws.plan_write", { account: "work", operation: "drive.create_file", input: { title: "Through the door" } }, { sessionID, codemode: true })
      expect(previewed.ok, previewed.ok ? "" : previewed.message).toBe(true)
      if (!previewed.ok) return
      const planId = (previewed.output as { planId: string }).planId
      const committed = await run.invokeTool("gws.commit_write", { planId }, { sessionID, codemode: true })
      expect(committed.ok, committed.ok ? "" : committed.message).toBe(true)
    } finally {
      await run.close()
    }
  })
})
