import { createHash, randomUUID } from "node:crypto"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { register } from "@we-the-rebel-alliance/plugin-contract/register"
import { createHandlers } from "../../src/handlers/index.js"
import { manifest, packageVersion } from "../../src/manifest.js"
import { categoryPaths, effectiveCategory, operationsForCategory, pathHints } from "../../src/provider/categories.js"
import { catalogue, commandOf, operationsFor } from "../../src/provider/catalogue.js"
import { loadConfig } from "../../src/provider/domain/config.js"
import { Runtime } from "../../src/provider/index.js"
import { installFakeGwscli } from "../support/fake.js"
import { grantLedger, registerHost } from "../support/register-host.js"

const fake = installFakeGwscli()
const scratch = mkdtempSync(join(tmpdir(), "gws-catalog-categories-"))
const ALL = [{ action: "*", resource: "*", effect: "allow" as const }]
const SERVICES = ["calendar", "chat", "docs", "drive", "gmail", "people", "sheets", "slides", "tasks"]
const ACCESS_VALUE = "synthetic-catalog-value"
const VALUE_TAG = createHash("sha256").update(ACCESS_VALUE).digest("hex").slice(0, 12)
const INITIAL_DRIVE = {
  id: "file-example",
  title: "Quarterly plan.pdf",
  mimeType: "application/pdf",
  parentId: "folder-root",
  writersCanShare: true,
  inheritedPermissionsDisabled: false,
}

function stateFile(file: Record<string, unknown> = INITIAL_DRIVE) {
  return {
    version: 1,
    accounts: {
      [VALUE_TAG]: {
        drive: {
          files: { [String(file["id"] ?? "file-example")]: file },
        },
      },
    },
  }
}

const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as {
  capabilities: { methods: Record<string, { operations?: string[] }> }
}

function calls(logPath: string): { argv: string[] }[] {
  if (!existsSync(logPath)) return []
  return readFileSync(logPath, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { argv: string[] })
}

function providerCalls(logPath: string, operation: string): number {
  return calls(logPath).filter((entry) => `${entry.argv[0]}.${entry.argv[1]}` === operation).length
}

async function world(options: {
  enabledServices?: string[]
  services?: string[]
  policyRules?: Record<string, unknown>[]
  writeRoots?: string[]
  permissionAssert?: (input: unknown) => Promise<void> | void
} = {}) {
  const statePath = join(scratch, `drive-${randomUUID()}.json`)
  const logPath = join(scratch, `calls-${randomUUID()}.jsonl`)
  writeFileSync(statePath, JSON.stringify(stateFile()))
  const config = loadConfig(
    {
      ...(options.services === undefined ? {} : { services: options.services }),
      accounts: {
        work: {
          mode: "access_token",
          enabledServices: options.enabledServices ?? SERVICES,
          tokenEnv: "GWS_CATALOG_VALUE",
        },
      },
      binary: { path: fake.binary },
      audit: { enabled: false },
      execution: { allowedWriteRoots: options.writeRoots ?? [scratch] },
      ...(options.policyRules === undefined ? {} : { policy: { rules: options.policyRules } }),
    },
    {},
  )
  const runtime = await Runtime.create(config, {
    pluginVersion: packageVersion,
    projectDirectory: "/home/example/project",
    env: { GWS_CATALOG_VALUE: ACCESS_VALUE, FAKE_GWSCLI_LOG: logPath, FAKE_GWSCLI_STATE: statePath },
  })
  const handlers = createHandlers({
    runtime,
    manifest,
    version: packageVersion,
    state: { hostVersion: "2.6.7", accountProblems: [] },
    revokeAccount: async () => undefined,
  })
  const host = registerHost({ permissions: ALL, ...(options.permissionAssert === undefined ? {} : { permissionAssert: options.permissionAssert }) })
  const registration = await register(host.context, manifest, handlers, {
    execution: { path: join(scratch, `journal-${randomUUID()}.sqlite`) },
    telemetry: { path: join(scratch, `events-${randomUUID()}.jsonl`), version: packageVersion },
    grant: { keys: { keys: {} }, audience: "@we-the-rebel-alliance/gws-plugin", store: grantLedger().store },
  })
  const call = (method: string, input: Record<string, unknown> = {}, includeAccount = true) =>
    host.call(method, { input: includeAccount ? { account: "work", ...input } : input, consumer: "consumer:test" })
  return {
    host,
    call,
    logPath,
    state: () =>
      (JSON.parse(readFileSync(statePath, "utf8")) as { accounts?: Record<string, { drive?: { files?: Record<string, typeof INITIAL_DRIVE> } }> }).accounts?.[VALUE_TAG]
        ?.drive?.files?.["file-example"] ?? INITIAL_DRIVE,
    resetState: (value: Record<string, unknown> = INITIAL_DRIVE) => writeFileSync(statePath, JSON.stringify(stateFile(value))),
    async close() {
      await registration.dispose()
      await runtime.close()
    },
  }
}

afterAll(() => {
  for (const name of ["export-174.txt", "declined-174.txt"]) rmSync(join(scratch, name), { force: true })
  rmSync(scratch, { recursive: true, force: true })
  fake.cleanup()
})

describe("drive and category discovery", () => {
  it("classifies every input-dependent Drive path with the same rules manifest operations and hints use", async () => {
    const download = commandOf("drive.download_file_content")!
    expect(effectiveCategory(download, {})).toBe("read")
    expect(effectiveCategory(download, { destinationPath: "" })).toBe("read")
    expect(effectiveCategory(download, { destinationPath: "/tmp/example" })).toBe("export")
    expect(pathHints(download).map((path) => path.category)).toEqual(["read", "export"])
    expect(pathHints(download).find((path) => path.category === "export")).toMatchObject({
      planTool: "plan_export",
      commitTool: "commit_export",
    })
    expect(pathHints(download).find((path) => path.category === "export")?.condition).toContain("destinationPath")

    const update = commandOf("drive.update_file")!
    expect(effectiveCategory(update, { fileId: "f1", title: "Renamed" })).toBe("write")
    expect(effectiveCategory(update, { fileId: "f1", parentId: "" })).toBe("write")
    expect(effectiveCategory(update, { fileId: "f1", parentId: "folder-2" })).toBe("share")
    expect(effectiveCategory(update, { fileId: "f1", writersCanShare: false })).toBe("share")
    expect(effectiveCategory(update, { fileId: "f1", writersCanShare: true })).toBe("share")
    expect(effectiveCategory(update, { fileId: "f1", inheritedPermissionsDisabled: false })).toBe("share")
    expect(effectiveCategory(update, { fileId: "f1", inheritedPermissionsDisabled: true })).toBe("share")
    expect(pathHints(update).map((path) => path.category)).toEqual(["write", "share"])
    expect(pathHints(update).find((path) => path.category === "write")).toMatchObject({
      planTool: "plan_write",
      commitTool: "commit_write",
    })
    expect(pathHints(update).find((path) => path.category === "share")).toMatchObject({
      planTool: "plan_share",
      commitTool: "commit_share",
    })
    expect(pathHints(update).find((path) => path.category === "share")?.condition).toContain("including false")

    const commands = catalogue().commands
    expect(commands).toHaveLength(101)
    for (const command of commands) {
      const paths = categoryPaths(command)
      expect(paths.length).toBeGreaterThan(0)
      expect(paths.filter((path) => path.matches({})).length).toBe(1)
      for (const path of paths) expect(["read", "write", "send", "share", "delete", "export"]).toContain(path.category)
    }
    for (const category of ["read", "write", "send", "share", "delete", "export"] as const) {
      const expected = operationsForCategory(commands, category)
      expect(operationsFor(category)).toEqual(expected)
      expect(expected).toEqual(
        commands
          .filter((command) => categoryPaths(command).some((path) => path.category === category))
          .map((command) => command.id)
          .sort(),
      )
      if (category !== "read") {
        expect(pkg.capabilities.methods[`plan_${category}`]?.operations).toEqual(expected)
        expect(pkg.capabilities.methods[`commit_${category}`]?.operations).toEqual(expected)
      }
    }
    expect(pkg.capabilities.methods["read"]?.operations).toEqual(operationsFor("read"))
    expect(operationsFor("export")).toEqual(["drive.download_file_content"])
    expect(operationsFor("share")).toContain("drive.update_file")
    expect(operationsFor("write")).toContain("drive.update_file")
    expect(operationsFor("read")).toContain("drive.download_file_content")
    expect(operationsFor("delete")).not.toContain("drive.download_file_content")
  })

  it("queries each category with and without search terms and a small limit over the 101 command inventory", async () => {
    const plugin = await world()
    try {
      const all = (await plugin.call("catalog", { limit: 200 })) as {
        entries: { id: string; category: string; description: string; paths: { category: string; condition?: string; planTool?: string; commitTool?: string }[] }[]
        total: number
      }
      expect(all.total).toBe(101)
      expect(all.entries).toHaveLength(101)
      expect(new Set(all.entries.map((entry) => entry.id)).size).toBe(101)
      expect(all.entries.reduce((sum, entry) => sum + entry.paths.length, 0)).toBe(103)

      const searches: Record<string, { category: string; query: string; id: string }> = {
        read: { category: "read", query: "download", id: "drive.download_file_content" },
        write: { category: "write", query: "rename", id: "drive.update_file" },
        send: { category: "send", query: "gmail.send_message", id: "gmail.send_message" },
        share: { category: "share", query: "parentId", id: "drive.update_file" },
        delete: { category: "delete", query: "trash", id: "drive.trash_file" },
        export: { category: "export", query: "download", id: "drive.download_file_content" },
      }
      for (const category of ["read", "write", "send", "share", "delete", "export"] as const) {
        const unfiltered = (await plugin.call("catalog", { category, limit: 200 })) as typeof all
        const expected = operationsFor(category)
        expect(unfiltered.total, category).toBe(expected.length)
        expect(unfiltered.entries.map((entry) => entry.id).sort(), category).toEqual(expected)
        expect(new Set(unfiltered.entries.map((entry) => entry.id)).size, category).toBe(unfiltered.entries.length)
        for (const entry of unfiltered.entries) expect(entry.paths.some((path) => path.category === category), entry.id).toBe(true)

        const search = searches[category]!
        const matched = (await plugin.call("catalog", { category: search.category, query: search.query, limit: 1 })) as typeof all
        expect(matched.total, search.query).toBeGreaterThanOrEqual(1)
        expect(matched.entries).toHaveLength(1)
        expect(matched.entries[0]?.id, search.query).toBe(search.id)
      }

      const exportEntry = (await plugin.call("catalog", { category: "export", query: "download" })) as typeof all
      expect(exportEntry.entries).toHaveLength(1)
      expect(exportEntry.entries[0]).toMatchObject({ id: "drive.download_file_content", category: "read" })
      expect(exportEntry.entries[0]?.description).toContain("plan_export")
      expect(exportEntry.entries[0]?.description).toContain("destinationPath")
      expect(exportEntry.entries[0]?.paths.find((path) => path.category === "export")).toMatchObject({
        condition: expect.stringContaining("destinationPath"),
        planTool: "plan_export",
        commitTool: "commit_export",
      })

      const moveEntry = (await plugin.call("catalog", { category: "share", query: "parentId" })) as typeof all
      expect(moveEntry.entries).toHaveLength(1)
      expect(moveEntry.entries[0]).toMatchObject({ id: "drive.update_file", category: "write" })
      expect(moveEntry.entries[0]?.description).toContain("plan_share")
      expect(moveEntry.entries[0]?.description).toContain("including false")
      expect(moveEntry.entries[0]?.paths.find((path) => path.category === "share")).toMatchObject({
        condition: expect.stringContaining("parentId"),
        planTool: "plan_share",
        commitTool: "commit_share",
      })
      expect(moveEntry.entries[0]?.paths.find((path) => path.category === "write")?.planTool).toBe("plan_write")

      const schemaAnswer = (await plugin.call("schema", { operation: "drive.update_file" })) as {
        category: string
        paths: { category: string; condition?: string; planTool?: string; commitTool?: string }[]
      }
      expect(schemaAnswer.category).toBe("write")
      expect(schemaAnswer.paths.map((path) => path.category)).toEqual(["write", "share"])
      expect(schemaAnswer.paths.find((path) => path.category === "share")).toMatchObject({
        planTool: "plan_share",
        commitTool: "commit_share",
      })
    } finally {
      await plugin.close()
    }
  })

  it("keeps account enabled services and visible services out of category answers", async () => {
    const accountLimited = await world({ enabledServices: ["gmail"] })
    try {
      const exportAnswer = (await accountLimited.call("catalog", { category: "export", limit: 200 })) as { entries: unknown[]; total: number }
      expect(exportAnswer).toMatchObject({ entries: [], total: 0 })
      const readAnswer = (await accountLimited.call("catalog", { category: "read", limit: 200 })) as { entries: { service: string }[]; total: number }
      expect(readAnswer.total).toBeGreaterThan(0)
      expect(readAnswer.entries.every((entry) => entry.service === "gmail")).toBe(true)
      const shareAnswer = (await accountLimited.call("catalog", { category: "share", query: "move", limit: 200 })) as { entries: unknown[]; total: number }
      expect(shareAnswer).toMatchObject({ entries: [], total: 0 })
      await expect(
        accountLimited.call("read", { operation: "drive.download_file_content", input: { fileId: "file-example", destinationPath: "" } }),
      ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })
    } finally {
      await accountLimited.close()
    }

    const visibleLimited = await world({ services: ["gmail"] })
    try {
      const exportAnswer = (await visibleLimited.call("catalog", { category: "export", limit: 200 })) as { entries: unknown[]; total: number }
      expect(exportAnswer).toMatchObject({ entries: [], total: 0 })
      const readAnswer = (await visibleLimited.call("catalog", { category: "read", limit: 200 })) as { entries: { service: string }[]; total: number }
      expect(readAnswer.entries.every((entry) => entry.service === "gmail")).toBe(true)
      await expect(
        visibleLimited.call("plan_share", { operation: "drive.update_file", input: { fileId: "file-example", parentId: "", writersCanShare: false } }),
      ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })
      expect(providerCalls(visibleLimited.logPath, "drive.download_file_content")).toBe(0)
      expect(providerCalls(visibleLimited.logPath, "drive.update_file")).toBe(0)
    } finally {
      await visibleLimited.close()
    }
  })
})

describe("catalogue guidance agrees with preview, commit and restrictions", () => {
  it("follows export guidance to plan_export and commit_export with independent file readback", async () => {
    const plugin = await world()
    try {
      const destination = join(scratch, "export-174.txt")
      rmSync(destination, { force: true })
      const catalogAnswer = (await plugin.call("catalog", { category: "export", query: "download" })) as {
        entries: { id: string; paths: { category: string; planTool?: string; commitTool?: string }[] }[]
      }
      const path = catalogAnswer.entries.find((entry) => entry.id === "drive.download_file_content")?.paths.find((entry) => entry.category === "export")
      expect(path).toBeDefined()
      if (path?.planTool === undefined || path.commitTool === undefined) return

      const plan = (await plugin.call(path.planTool, {
        operation: "drive.download_file_content",
        input: { fileId: "file-example", destinationPath: destination },
      })) as { planId: string; method: string; output: { category: string; preview: { destinationPath: string } }; changes: string[] }
      expect(plan.method).toBe(path.commitTool)
      expect(plan.output.category).toBe("export")
      expect(plan.output.preview.destinationPath).toBe(destination)
      expect(plan.changes).toContain(`Write ${destination}`)
      expect(existsSync(destination)).toBe(false)
      expect(providerCalls(plugin.logPath, "drive.download_file_content")).toBe(0)

      const committed = (await plugin.call(path.commitTool, { planId: plan.planId }, false)) as {
        output: { category: string; operation: string; file: { path: string; bytes: number; sha256: string } }
        trust: string
      }
      expect(committed.trust).toBe("untrusted")
      expect(committed.output).toMatchObject({ category: "export", operation: "drive.download_file_content" })
      expect(committed.output.file.path).toBe(destination)
      expect(existsSync(destination)).toBe(true)
      expect(readFileSync(destination, "utf8")).toBe("synthetic export for file-example\n")
      expect(providerCalls(plugin.logPath, "drive.download_file_content")).toBe(1)

      await expect(plugin.call("plan_write", { operation: "drive.download_file_content", input: { fileId: "file-example", destinationPath: destination } })).rejects.toMatchObject({
        code: "PLAN_INVALID",
      })
      await expect(plugin.call("plan_export", { operation: "drive.download_file_content", input: { fileId: "file-example" } })).rejects.toMatchObject({
        code: "PLAN_INVALID",
      })
      await expect(plugin.call("read", { operation: "drive.download_file_content", input: { fileId: "file-example", destinationPath: destination } })).rejects.toMatchObject({
        code: "PLAN_INVALID",
      })
      expect(providerCalls(plugin.logPath, "drive.download_file_content")).toBe(1)
    } finally {
      await plugin.close()
    }
  })

  it("treats an empty destinationPath as an absent inline read at execution and refuses a spaced path", async () => {
    const plugin = await world({ writeRoots: [] })
    try {
      const answer = (await plugin.call("read", {
        operation: "drive.download_file_content",
        input: { fileId: "file-example", destinationPath: "" },
      })) as { data: { fileContent?: string } }
      expect(answer.data.fileContent).toMatch(/^iVBOR/u)
      expect(providerCalls(plugin.logPath, "drive.download_file_content")).toBe(1)
      const recorded = calls(plugin.logPath)
      expect(recorded).toHaveLength(1)
      expect(recorded[0]?.argv).toEqual(["drive", "download_file_content", "--fileId=file-example"])
      expect(recorded[0]?.argv.some((arg) => arg.startsWith("--destinationPath"))).toBe(false)

      await expect(
        plugin.call("plan_export", { operation: "drive.download_file_content", input: { fileId: "file-example", destinationPath: "" } }),
      ).rejects.toMatchObject({ code: "PLAN_INVALID" })
      await expect(
        plugin.call("plan_write", { operation: "drive.download_file_content", input: { fileId: "file-example", destinationPath: "" } }),
      ).rejects.toMatchObject({ code: "PLAN_INVALID" })
      await expect(
        plugin.call("plan_export", { operation: "drive.download_file_content", input: { fileId: "file-example", destinationPath: "   " } }),
      ).rejects.toMatchObject({ code: "INPUT_INVALID" })
      expect(providerCalls(plugin.logPath, "drive.download_file_content")).toBe(1)
    } finally {
      await plugin.close()
    }
  })

  it("normalises empty parentId before preview and dispatch and keeps explicit false permission combinations on the share path", async () => {
    const plugin = await world()
    try {
      const renamePlan = (await plugin.call("plan_write", {
        operation: "drive.update_file",
        input: { fileId: "file-example", parentId: "", title: "Renamed via empty" },
      })) as { planId: string; method: string; output: { category: string; preview: { args: string[] } }; changes: string[] }
      expect(renamePlan.method).toBe("commit_write")
      expect(renamePlan.output.category).toBe("write")
      expect(renamePlan.changes.join(" ")).not.toContain("Move the Drive file")
      expect(renamePlan.output.preview.args.some((arg) => arg.startsWith("--parentId"))).toBe(false)
      await plugin.call("commit_write", { planId: renamePlan.planId }, false)
      expect(plugin.state()).toMatchObject({ title: "Renamed via empty", parentId: "folder-root", writersCanShare: true, inheritedPermissionsDisabled: false })
      const renameCall = calls(plugin.logPath).at(-1)
      expect(renameCall?.argv.some((arg) => arg.startsWith("--parentId"))).toBe(false)
      expect(plugin.host.requested.map((entry) => entry.action)).toContain("gws.commit_write")

      const sharePlan = (await plugin.call("plan_share", {
        operation: "drive.update_file",
        input: { fileId: "file-example", parentId: "", writersCanShare: false },
      })) as { planId: string; method: string; output: { category: string; preview: { args: string[] } }; changes: string[] }
      expect(sharePlan.method).toBe("commit_share")
      expect(sharePlan.output.category).toBe("share")
      expect(sharePlan.changes.join(" ")).toContain("cannot share")
      expect(sharePlan.changes.join(" ")).not.toContain("Move the Drive file")
      expect(sharePlan.output.preview.args.some((arg) => arg.startsWith("--parentId"))).toBe(false)
      expect(sharePlan.output.preview.args).toContain("--writersCanShare=false")
      await plugin.call("commit_share", { planId: sharePlan.planId }, false)
      expect(plugin.state()).toMatchObject({
        title: "Renamed via empty",
        parentId: "folder-root",
        writersCanShare: false,
        inheritedPermissionsDisabled: false,
      })
      const shareCall = calls(plugin.logPath).at(-1)
      expect(shareCall?.argv).toContain("--writersCanShare=false")
      expect(shareCall?.argv.some((arg) => arg.startsWith("--parentId"))).toBe(false)
      expect(plugin.host.requested.map((entry) => entry.action)).toContain("gws.commit_share")
      const metadata = (await plugin.call("read", { operation: "drive.get_file_metadata", input: { fileId: "file-example" } })) as {
        data: { title?: string; parentId?: string; writersCanShare?: boolean; inheritedPermissionsDisabled?: boolean }
      }
      expect(metadata.data).toMatchObject({
        title: "Renamed via empty",
        parentId: "folder-root",
        writersCanShare: false,
        inheritedPermissionsDisabled: false,
      })

      plugin.resetState({ ...INITIAL_DRIVE, inheritedPermissionsDisabled: true })
      const inheritedPlan = (await plugin.call("plan_share", {
        operation: "drive.update_file",
        input: { fileId: "file-example", parentId: "", inheritedPermissionsDisabled: false },
      })) as { planId: string; method: string; output: { category: string; preview: { args: string[] } }; changes: string[] }
      expect(inheritedPlan.method).toBe("commit_share")
      expect(inheritedPlan.changes.join(" ")).toContain("inherited access on")
      expect(inheritedPlan.changes.join(" ")).not.toContain("Move the Drive file")
      expect(inheritedPlan.output.preview.args.some((arg) => arg.startsWith("--parentId"))).toBe(false)
      await plugin.call("commit_share", { planId: inheritedPlan.planId }, false)
      expect(plugin.state()).toMatchObject({ parentId: "folder-root", writersCanShare: true, inheritedPermissionsDisabled: false })

      plugin.resetState({ ...INITIAL_DRIVE, writersCanShare: true })
      const comboPlan = (await plugin.call("plan_share", {
        operation: "drive.update_file",
        input: { fileId: "file-example", parentId: "folder-2", writersCanShare: false, inheritedPermissionsDisabled: false },
      })) as { planId: string; method: string; output: { category: string; preview: { args: string[] } }; changes: string[] }
      expect(comboPlan.method).toBe("commit_share")
      expect(comboPlan.changes.join(" ")).toContain("folder-2")
      expect(comboPlan.changes.join(" ")).toContain("cannot share")
      expect(comboPlan.changes.join(" ")).toContain("inherited access on")
      expect(comboPlan.output.preview.args).toEqual(expect.arrayContaining(["--parentId=folder-2", "--writersCanShare=false", "--inheritedPermissionsDisabled=false"]))
      await plugin.call("commit_share", { planId: comboPlan.planId }, false)
      expect(plugin.state()).toMatchObject({
        parentId: "folder-2",
        writersCanShare: false,
        inheritedPermissionsDisabled: false,
        title: "Quarterly plan.pdf",
      })

      const beforeRefusals = providerCalls(plugin.logPath, "drive.update_file")
      for (const input of [
        { fileId: "file-example", parentId: "", writersCanShare: false },
        { fileId: "file-example", parentId: "", inheritedPermissionsDisabled: false },
      ]) {
        await expect(plugin.call("plan_write", { operation: "drive.update_file", input })).rejects.toMatchObject({ code: "PLAN_INVALID" })
      }
      await expect(plugin.call("plan_share", { operation: "drive.update_file", input: { fileId: "file-example", parentId: "", title: "Renamed" } })).rejects.toMatchObject({
        code: "PLAN_INVALID",
      })
      expect(providerCalls(plugin.logPath, "drive.update_file")).toBe(beforeRefusals)
    } finally {
      await plugin.close()
    }
  })

  it("follows share guidance for a move and explicit false permission fields, and refuses the wrong category", async () => {
    const plugin = await world()
    try {
      const catalogAnswer = (await plugin.call("catalog", { category: "share", query: "move" })) as {
        entries: { id: string; paths: { category: string; planTool?: string; commitTool?: string }[] }[]
      }
      const path = catalogAnswer.entries.find((entry) => entry.id === "drive.update_file")?.paths.find((entry) => entry.category === "share")
      expect(path).toBeDefined()
      if (path?.planTool === undefined || path.commitTool === undefined) return

      const previewCount = providerCalls(plugin.logPath, "drive.update_file")
      const movePlan = (await plugin.call(path.planTool, {
        operation: "drive.update_file",
        input: { fileId: "file-example", parentId: "folder-2" },
      })) as { planId: string; method: string; output: { category: string }; changes: string[] }
      expect(movePlan.method).toBe(path.commitTool)
      expect(movePlan.output.category).toBe("share")
      expect(movePlan.changes.join(" ")).toContain("folder-2")
      expect(plugin.state().parentId).toBe("folder-root")
      expect(providerCalls(plugin.logPath, "drive.update_file")).toBe(previewCount)
      await plugin.call(path.commitTool, { planId: movePlan.planId }, false)
      expect(plugin.state()).toMatchObject({ parentId: "folder-2", writersCanShare: true, inheritedPermissionsDisabled: false, title: "Quarterly plan.pdf" })
      expect(providerCalls(plugin.logPath, "drive.update_file")).toBe(previewCount + 1)

      const sharePlan = (await plugin.call(path.planTool, {
        operation: "drive.update_file",
        input: { fileId: "file-example", writersCanShare: false },
      })) as { planId: string; method: string; output: { category: string }; changes: string[] }
      expect(sharePlan.method).toBe(path.commitTool)
      expect(sharePlan.output.category).toBe("share")
      expect(sharePlan.changes.join(" ")).toContain("cannot share")
      await plugin.call(path.commitTool, { planId: sharePlan.planId }, false)
      expect(plugin.state()).toMatchObject({ parentId: "folder-2", writersCanShare: false, inheritedPermissionsDisabled: false, title: "Quarterly plan.pdf" })
      expect(providerCalls(plugin.logPath, "drive.update_file")).toBe(previewCount + 2)

      plugin.resetState({ ...INITIAL_DRIVE, inheritedPermissionsDisabled: true })
      const inheritedPlan = (await plugin.call(path.planTool, {
        operation: "drive.update_file",
        input: { fileId: "file-example", inheritedPermissionsDisabled: false },
      })) as { planId: string; method: string; output: { category: string }; changes: string[] }
      expect(inheritedPlan.method).toBe(path.commitTool)
      expect(inheritedPlan.output.category).toBe("share")
      expect(inheritedPlan.changes.join(" ")).toContain("inherited access on")
      await plugin.call(path.commitTool, { planId: inheritedPlan.planId }, false)
      expect(plugin.state()).toMatchObject({ parentId: "folder-root", writersCanShare: true, inheritedPermissionsDisabled: false, title: "Quarterly plan.pdf" })
      expect(providerCalls(plugin.logPath, "drive.update_file")).toBe(previewCount + 3)

      const afterCommits = providerCalls(plugin.logPath, "drive.update_file")
      for (const input of [
        { fileId: "file-example", parentId: "folder-2" },
        { fileId: "file-example", writersCanShare: false },
        { fileId: "file-example", inheritedPermissionsDisabled: false },
      ]) {
        await expect(plugin.call("plan_write", { operation: "drive.update_file", input })).rejects.toMatchObject({ code: "PLAN_INVALID" })
      }
      await expect(plugin.call("plan_share", { operation: "drive.update_file", input: { fileId: "file-example", title: "Renamed" } })).rejects.toMatchObject({
        code: "PLAN_INVALID",
      })
      const renamePlan = (await plugin.call("plan_write", {
        operation: "drive.update_file",
        input: { fileId: "file-example", title: "Renamed" },
      })) as { planId: string; method: string; output: { category: string } }
      expect(renamePlan.method).toBe("commit_write")
      expect(renamePlan.output.category).toBe("write")
      await plugin.call("commit_write", { planId: renamePlan.planId }, false)
      expect(plugin.state()).toMatchObject({ title: "Renamed", parentId: "folder-root", writersCanShare: true, inheritedPermissionsDisabled: false })
      expect(providerCalls(plugin.logPath, "drive.update_file")).toBe(afterCommits + 1)
    } finally {
      await plugin.close()
    }
  })

  it("writes nothing and calls no provider when the person declines share or export", async () => {
    let decline = true
    const plugin = await world({
      permissionAssert: async (input) => {
        const action = (input as { action?: string }).action
        if (decline && (action === "gws.commit_share" || action === "gws.commit_export")) throw new Error("the person declined this change")
      },
    })
    try {
      const destination = join(scratch, "declined-174.txt")
      rmSync(destination, { force: true })
      const before = plugin.state()

      const exportPlan = (await plugin.call("plan_export", {
        operation: "drive.download_file_content",
        input: { fileId: "file-example", destinationPath: destination },
      })) as { planId: string }
      const sharePlan = (await plugin.call("plan_share", {
        operation: "drive.update_file",
        input: { fileId: "file-example", parentId: "", writersCanShare: false },
      })) as { planId: string }

      await expect(plugin.call("commit_export", { planId: exportPlan.planId }, false)).rejects.toMatchObject({ code: "PERMISSION_DENIED" })
      await expect(plugin.call("commit_share", { planId: sharePlan.planId }, false)).rejects.toMatchObject({ code: "PERMISSION_DENIED" })
      expect(existsSync(destination)).toBe(false)
      expect(plugin.state()).toEqual(before)
      expect(providerCalls(plugin.logPath, "drive.download_file_content")).toBe(0)
      expect(providerCalls(plugin.logPath, "drive.update_file")).toBe(0)
      expect(plugin.host.emitted).toEqual([])
      expect(plugin.host.requested.map((entry) => entry.action)).toEqual(expect.arrayContaining(["gws.commit_export", "gws.commit_share"]))

      decline = false
      await plugin.call("commit_share", { planId: sharePlan.planId }, false)
      expect(plugin.state()).toMatchObject({ writersCanShare: false, parentId: "folder-root" })
      const declinedCall = calls(plugin.logPath).at(-1)
      expect(declinedCall?.argv.some((arg) => arg.startsWith("--parentId"))).toBe(false)
      expect(providerCalls(plugin.logPath, "drive.update_file")).toBe(1)
    } finally {
      await plugin.close()
    }
  })

  it("keeps category policy on the effective class", async () => {
    const noShare = await world({ policyRules: [{ id: "no-share", effect: "deny", categories: ["share"] }] })
    try {
      await expect(
        noShare.call("plan_share", { operation: "drive.update_file", input: { fileId: "file-example", writersCanShare: false } }),
      ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })
      await expect(
        noShare.call("plan_share", { operation: "drive.update_file", input: { fileId: "file-example", inheritedPermissionsDisabled: false } }),
      ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })
      await expect(
        noShare.call("plan_share", { operation: "drive.update_file", input: { fileId: "file-example", parentId: "", writersCanShare: false } }),
      ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })
      const rename = (await noShare.call("plan_write", {
        operation: "drive.update_file",
        input: { fileId: "file-example", parentId: "", title: "Renamed" },
      })) as { method: string }
      expect(rename.method).toBe("commit_write")
      expect(providerCalls(noShare.logPath, "drive.update_file")).toBe(0)
    } finally {
      await noShare.close()
    }

    const noWrite = await world({ policyRules: [{ id: "no-write", effect: "deny", categories: ["write"] }] })
    try {
      await expect(
        noWrite.call("plan_write", { operation: "drive.update_file", input: { fileId: "file-example", title: "Renamed" } }),
      ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })
      await expect(
        noWrite.call("plan_write", { operation: "drive.update_file", input: { fileId: "file-example", parentId: "", title: "Renamed" } }),
      ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })
      const share = (await noWrite.call("plan_share", {
        operation: "drive.update_file",
        input: { fileId: "file-example", parentId: "", inheritedPermissionsDisabled: false },
      })) as { method: string }
      expect(share.method).toBe("commit_share")
      const exportPlan = (await noWrite.call("plan_export", {
        operation: "drive.download_file_content",
        input: { fileId: "file-example", destinationPath: join(scratch, "declined-174.txt") },
      })) as { method: string }
      expect(exportPlan.method).toBe("commit_export")
    } finally {
      await noWrite.close()
    }
  })
})
