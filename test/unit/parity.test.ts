import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeEach, describe, expect, it } from "vitest"
import { createHandlers } from "../../src/handlers/index.js"
import { manifest, packageVersion } from "../../src/manifest.js"
import { commandOf } from "../../src/provider/catalogue.js"
import { loadConfig } from "../../src/provider/domain/config.js"
import { Runtime } from "../../src/provider/index.js"
import { previewArgv } from "../../src/provider/operations.js"
import { installFakeGwscli } from "../support/fake.js"
import { toolContext } from "../support/register-host.js"

/**
 * Generic dispatch and specialised actions enforce equivalent policy, recipients, category, confirmation and
 * provider effects. The provider is the synthetic fake gwscli and every id and address is invented.
 */

const fake = installFakeGwscli()
const writeRoot = mkdtempSync(join(tmpdir(), "gws-parity-"))
const logPath = join(fake.directory, "parity-calls.jsonl")

function providerCalls(): { argv: string[] }[] {
  const text = readFileSync(logPath, "utf8").trim()
  if (text === "") return []
  return text.split("\n").map((line) => JSON.parse(line) as { argv: string[] })
}

function mutationCalls(operation: string): number {
  return providerCalls().filter((call) => `${call.argv[0]}.${call.argv[1]}` === operation).length
}

async function harness(options: { policy?: unknown; domains?: string[]; approval?: () => Promise<string> } = {}) {
  const config = loadConfig(
    {
      accounts: {
        work: {
          mode: "access_token",
          enabledServices: ["gmail", "calendar", "chat", "drive", "docs", "sheets", "tasks"],
          tokenEnv: "GWS_PARITY_VALUE",
          ...(options.domains === undefined ? {} : { domains: options.domains }),
        },
      },
      binary: { path: fake.binary },
      audit: { enabled: false },
      ...(options.policy === undefined ? {} : { policy: options.policy }),
      execution: { allowedWriteRoots: [writeRoot] },
    },
    {},
  )
  const runtime = await Runtime.create(config, {
    pluginVersion: packageVersion,
    projectDirectory: "/home/example/project",
    env: { GWS_PARITY_VALUE: "synthetic-token", FAKE_GWSCLI_LOG: logPath },
    approval: options.approval ?? (async () => "ALLOW_ONCE"),
  })
  const handlers = createHandlers({
    runtime,
    manifest,
    version: packageVersion,
    state: { hostVersion: "2.6.7", accountProblems: [] },
    revokeAccount: async () => undefined,
  })
  const call = (method: string, input: Record<string, unknown>, context: Record<string, unknown> = {}) =>
    handlers[method]!.run(input, { ...toolContext(method), ...context } as never)
  return { runtime, handlers, call, async close() { await runtime.close() } }
}

beforeEach(() => {
  writeFileSync(logPath, "")
})

afterAll(() => {
  fake.cleanup()
  rmSync(writeRoot, { recursive: true, force: true })
})

describe("generic and specialised parity", () => {
  it("declares complete v2 action metadata with truthful classes and effects", () => {
    expect(manifest.actions).toHaveLength(28)
    for (const action of manifest.actions) {
      expect(action.title.trim()).not.toBe("")
      expect(action.description.trim()).not.toBe("")
      expect(typeof action.reversible).toBe("boolean")
      expect(action.reversible).toBe(false)
      expect(action.effects.length).toBeGreaterThan(0)
      if (action.effects.includes("local")) expect(action.effects).toEqual(["local"])
      expect(manifest.methods[action.preview]?.class).toBe("read")
      expect(manifest.methods[action.preview]?.plans).toBe(true)
      expect(manifest.methods[action.commit]?.commits).toBe(action.preview)
      expect(manifest.methods[action.commit]?.class).not.toBe("read")
      if (!action.effects.includes("local")) expect(manifest.methods[action.commit]?.effect).toBe("ask")
    }
    expect(manifest.actions.find((action) => action.id === "gws.mail.archive")?.effects).toEqual(["local"])
    expect(manifest.actions.find((action) => action.id === "gws.export")?.effects).toEqual(["local"])
    expect(manifest.actions.find((action) => action.id === "gws.mail.reply")?.effects).toEqual(["notify"])
    expect(manifest.actions.find((action) => action.id === "gws.mail.trash")?.effects).toEqual(["irreversible"])
    expect(manifest.methods["commit_export"]?.effect).toBe("ask")
    expect(manifest.methods["reply_mail"]?.effect).toBe("ask")
    expect(manifest.methods["commit_write"]?.effect).toBeUndefined()
  })

  it("applies the same service policy and refusal to a generic plan and its typed action", async () => {
    const plugin = await harness({ policy: { rules: [{ id: "no-chat", effect: "deny", services: ["chat"] }] } })
    try {
      const generic = await plugin
        .call("plan_send", { operation: "chat.send_message", input: { conversationId: "spaces/AAAA", messageText: "Late." } })
        .catch((error: unknown) => error)
      expect(generic).toMatchObject({ refusal: { code: "PERMISSION_DENIED" } })
      const typed = await plugin.call("plan_chat_send", { conversationId: "spaces/AAAA", messageText: "Late." }).catch((error: unknown) => error)
      expect(typed).toMatchObject({ refusal: { code: "PERMISSION_DENIED" } })
      expect(mutationCalls("chat.send_message")).toBe(0)
    } finally {
      await plugin.close()
    }
  })

  it("applies the same recipient policy to generic send and typed mail actions before confirmation", async () => {
    const plugin = await harness({
      domains: ["example.test"],
      policy: { rules: [{ id: "internal-only", effect: "deny", allowExternalRecipients: false }] },
    })
    try {
      const generic = await plugin
        .call("plan_send", { operation: "gmail.send_message", input: { to: ["outside@elsewhere.test"], subject: "Subject", body: "Body" } })
        .catch((error: unknown) => error)
      expect(generic).toMatchObject({ refusal: { code: "PERMISSION_DENIED" } })
      const typed = await plugin
        .call("plan_send_mail", { to: ["outside@elsewhere.test"], subject: "Subject", body: "Body" })
        .catch((error: unknown) => error)
      expect(typed).toMatchObject({ refusal: { code: "PERMISSION_DENIED" } })
      // The same internal recipient is allowed by both and produces a preview without a provider write.
      const genericAllowed = (await plugin.call("plan_send", {
        operation: "gmail.send_message",
        input: { to: ["ana.silva@example.test"], subject: "Subject", body: "Body" },
      })) as { method: string; reaches?: { id: string }[] }
      const typedAllowed = (await plugin.call("plan_send_mail", { to: ["ana.silva@example.test"], subject: "Subject", body: "Body" })) as {
        method: string
        reaches?: { id: string }[]
      }
      expect(genericAllowed.method).toBe("commit_send")
      expect(typedAllowed.method).toBe("send_mail")
      expect(genericAllowed.reaches).toEqual([{ id: "ana.silva@example.test" }])
      expect(typedAllowed.reaches).toEqual([{ id: "ana.silva@example.test" }])
      expect(mutationCalls("gmail.send_message")).toBe(0)
    } finally {
      await plugin.close()
    }
  })

  it("runs the same provider operation and mutation through the generic and typed archive paths", async () => {
    const plugin = await harness()
    try {
      const genericPlan = (await plugin.call("plan_write", {
        operation: "gmail.unlabel_thread",
        input: { threadId: "thread-example", labelIds: ["INBOX"] },
      })) as Record<string, unknown>
      const typedPlan = (await plugin.call("plan_archive_mail", { threadId: "thread-example" })) as Record<string, unknown>
      expect(genericPlan["method"]).toBe("commit_write")
      expect(typedPlan["method"]).toBe("archive_mail")
      expect(mutationCalls("gmail.unlabel_thread")).toBe(0)
      const genericResult = (await plugin.call("commit_write", { planId: "generic" }, { plan: genericPlan })) as {
        output: Record<string, unknown>
        trust: string
      }
      const typedResult = (await plugin.call("archive_mail", { planId: "typed" }, { plan: typedPlan })) as {
        output: Record<string, unknown>
        trust: string
      }
      expect(genericResult.trust).toBe("untrusted")
      expect(typedResult.trust).toBe("untrusted")
      expect(genericResult.output["operation"]).toBe("gmail.unlabel_thread")
      expect(typedResult.output).toMatchObject({ threadId: "thread-example", subject: "Quarterly plan" })
      expect(mutationCalls("gmail.unlabel_thread")).toBe(2)
    } finally {
      await plugin.close()
    }
  })

  it("discloses chat content and target, series deletion and sheet rows on the typed preview", async () => {
    const plugin = await harness()
    try {
      const chat = (await plugin.call("plan_chat_send", { conversationId: "spaces/AAAA", messageText: "Running late." })) as {
        changes: string[]
        reaches?: { id: string }[]
      }
      expect(chat.changes.join("\n")).toContain("Running late.")
      expect(chat.reaches).toContainEqual({ id: "spaces/AAAA" })
      const react = (await plugin.call("plan_chat_react", { messageId: "spaces/AAAA/messages/msg-1", emoji: "👍" })) as { reaches?: { id: string }[] }
      expect(react.reaches).toContainEqual({ id: "spaces/AAAA/messages/msg-1" })
      const series = (await plugin.call("plan_tasks_delete", { taskId: "task-1", deleteSeries: true })) as { changes: string[] }
      expect(series.changes.join(" ")).toMatch(/series/i)
      const sheets = (await plugin.call("plan_sheets_append", { spreadsheetId: "sheet-example", range: "Sheet1!A1", values: ["one,two", "three,four"] })) as {
        changes: string[]
      }
      expect(sheets.changes.join(" ")).toContain("one,two")
      expect(sheets.changes.join(" ")).toContain("three,four")
    } finally {
      await plugin.close()
    }
  })

  it("refuses a preview that cannot carry every party or value exactly instead of clipping it", async () => {
    const plugin = await harness()
    try {
      const longChat = await plugin
        .call("plan_chat_send", { conversationId: "spaces/AAAA", messageText: "x".repeat(600) })
        .catch((error: unknown) => error)
      expect(longChat).toMatchObject({ refusal: { code: "INPUT_INVALID" } })
      const rows = Array.from({ length: 20 }, (_, index) => `row${index}-${"x".repeat(30)}`)
      const longSheet = await plugin.call("plan_sheets_append", { spreadsheetId: "sheet-example", range: "Sheet1!A1", values: rows }).catch((error: unknown) => error)
      expect(longSheet).toMatchObject({ refusal: { code: "INPUT_INVALID" } })
      const recipients = Array.from({ length: 21 }, (_, index) => `person${index}@example.test`)
      const generic = await plugin
        .call("plan_send", { operation: "gmail.send_message", input: { to: recipients, subject: "Subject", body: "Body" } })
        .catch((error: unknown) => error)
      expect(generic).toMatchObject({ refusal: { code: "INPUT_INVALID" } })
      const typed = await plugin.call("plan_send_mail", { to: recipients, subject: "Subject", body: "Body" }).catch((error: unknown) => error)
      expect(typed).toMatchObject({ refusal: { code: "INPUT_INVALID" } })
    } finally {
      await plugin.close()
    }
  })

  it("discloses Calendar update times, location and attendee removals on both routes", async () => {
    const plugin = await harness()
    try {
      const input = {
        eventId: "evt-7f3c9a",
        calendarId: "primary",
        startTime: "2026-11-20T12:00:00Z",
        endTime: "2026-11-20T13:00:00Z",
        location: "Room 5",
        addedAttendeeEmails: ["ana.silva@example.test"],
        removedAttendeeEmails: ["sam.okafor@example.test"],
      }
      const typed = (await plugin.call("plan_calendar_event_update", input)) as { changes: string[] }
      const typedText = typed.changes.join(" ")
      expect(typedText).toContain("2026-11-20T12:00:00Z")
      expect(typedText).toContain("2026-11-20T13:00:00Z")
      expect(typedText).toContain("Room 5")
      expect(typedText).toContain("sam.okafor@example.test")
      expect(typedText).toMatch(/remove attendee/i)
      const generic = (await plugin.call("plan_send", { operation: "calendar.update_event", input })) as { changes: string[] }
      const genericText = generic.changes.join(" ")
      expect(genericText).toContain("2026-11-20T12:00:00Z")
      expect(genericText).toContain("2026-11-20T13:00:00Z")
      expect(genericText).toContain("Room 5")
      expect(genericText).toContain("sam.okafor@example.test")
      expect(genericText).toMatch(/remove attendee/i)
      const long = await plugin
        .call("plan_calendar_event_update", { eventId: "evt-7f3c9a", location: "L".repeat(600) })
        .catch((error: unknown) => error)
      expect(long).toMatchObject({ refusal: { code: "INPUT_INVALID" } })
    } finally {
      await plugin.close()
    }
  })

  it("redacts every content-like flag and keeps false booleans exact in preview arguments", async () => {
    const sheets = commandOf("sheets.append_values")!
    const sheetArgs = previewArgv(sheets, { spreadsheetId: "sheet-example", range: "Sheet1!A1", values: ["secret row"] })
    expect(sheetArgs).toContain("--values=[redacted]")
    expect(sheetArgs.join(" ")).not.toContain("secret row")
    const docs = commandOf("docs.update_doc")!
    const docsArgs = previewArgv(docs, { documentId: "document-example", requests: ["secret request"] })
    expect(docsArgs).toContain("--requests=[redacted]")
    expect(docsArgs.join(" ")).not.toContain("secret request")
    const calendar = commandOf("calendar.create_event")!
    const calendarArgs = previewArgv(calendar, { summary: "Secret title", startTime: "2026-11-20T10:00:00Z", endTime: "2026-11-20T11:00:00Z", allDay: false })
    expect(calendarArgs).toContain("--summary=[redacted]")
    expect(calendarArgs).toContain("--allDay=false")
    const plugin = await harness()
    try {
      const plan = (await plugin.call("plan_write", {
        operation: "sheets.append_values",
        input: { spreadsheetId: "sheet-example", range: "Sheet1!A1", values: ["secret row"] },
      })) as { output: unknown }
      expect(JSON.stringify(plan.output)).not.toContain("secret row")
      expect(JSON.stringify(plan.output)).toContain("[redacted]")
    } finally {
      await plugin.close()
    }
  })

  it("uses the same native approval bridge and refusal for generic reply and typed reply", async () => {
    const approved = await harness()
    try {
      const genericPlan = (await approved.call("plan_send", {
        operation: "gmail.reply",
        input: { messageId: "message-thread-example", to: ["ana.silva@example.test"], body: "Thank you." },
      })) as Record<string, unknown>
      const typedPlan = (await approved.call("plan_reply_mail", { threadId: "thread-example", body: "Thank you." })) as Record<string, unknown>
      expect(genericPlan["method"]).toBe("commit_send")
      expect(typedPlan["method"]).toBe("reply_mail")
      expect(mutationCalls("gmail.reply")).toBe(0)
      const generic = (await approved.call("commit_send", { planId: "generic" }, { plan: genericPlan })) as { output: Record<string, unknown> }
      const typed = (await approved.call("reply_mail", { planId: "typed" }, { plan: typedPlan })) as {
        output: Record<string, unknown>; trust: string
      }
      expect(generic.output["category"] ?? generic.output["action"]).toBeDefined()
      expect(typed.output).toMatchObject({ threadId: "thread-example", subject: "Re: Quarterly plan", body: "Thank you." })
      expect(mutationCalls("gmail.reply")).toBe(2)
    } finally {
      await approved.close()
    }

    const declined = await harness({ approval: async () => "DENY_ONCE" })
    try {
      const genericPlan = (await declined.call("plan_send", {
        operation: "gmail.reply",
        input: { messageId: "message-thread-example", to: ["ana.silva@example.test"], body: "Thank you." },
      })) as Record<string, unknown>
      const typedPlan = (await declined.call("plan_reply_mail", { threadId: "thread-example", body: "Thank you." })) as Record<string, unknown>
      const before = mutationCalls("gmail.reply")
      const genericRefusal = await declined
        .call("commit_send", { planId: "g1" }, { plan: genericPlan })
        .catch((error: unknown) => error)
      const typedRefusal = await declined
        .call("reply_mail", { planId: "t1" }, { plan: typedPlan })
        .catch((error: unknown) => error)
      expect(genericRefusal).toMatchObject({ refusal: { code: "PERMISSION_DENIED" } })
      expect(typedRefusal).toMatchObject({ refusal: { code: "PERMISSION_DENIED" } })
      // Each process was spawned once to reach the prompt, and neither returned a successful result.
      expect(mutationCalls("gmail.reply")).toBe(before + 2)
    } finally {
      await declined.close()
    }
  })
})
