#!/usr/bin/env node
/**
 * Generate the official gwscli command catalogue.
 *
 * The plugin ships the pinned official Google Workspace CLI (`gwscli`). This script enumerates its service commands,
 * flags, scopes and descriptions into `manifest/generated.json`, which the runtime loads. Command signatures may change
 * between gwscli versions, so the plugin pins one version and regenerates this file when that pin moves.
 *
 * Usage:
 *   node scripts/generate-manifest.mjs [--gwscli <absolute path>] [--out <path>]
 *   node scripts/generate-manifest.mjs --check [--gwscli <absolute path>]
 */
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, isAbsolute, join } from "node:path"
import { fileURLToPath } from "node:url"
import { manifestText } from "./manifest-format.mjs"

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..")

const WRITE_CATEGORIES = {
  "calendar.create_event": "send",
  "calendar.update_event": "send",
  "calendar.delete_event": "delete",
  "calendar.respond_to_event": "send",
  "chat.send_message": "send",
  "chat.add_reaction": "send",
  "chat.add_membership": "share",
  "chat.remove_membership": "share",
  "chat.update_membership": "share",
  "chat.create_conversation": "share",
  "chat.mark_as_read": "write",
  "chat.mark_as_unread": "write",
  "chat.update_notification_settings": "write",
  "docs.update_doc": "write",
  "drive.add_comment_reply": "send",
  "drive.copy_file": "write",
  "drive.create_file": "write",
  "drive.request_access": "send",
  "drive.resolve_comment_thread": "write",
  "drive.share_file": "share",
  "drive.trash_file": "delete",
  "drive.update_file": "write",
  "drive.upload_file_revision": "write",
  "gmail.apply_sensitive_message_label": "delete",
  "gmail.apply_sensitive_thread_label": "delete",
  "gmail.create_draft": "write",
  "gmail.create_filter": "write",
  "gmail.create_label": "write",
  "gmail.forward": "send",
  "gmail.label_message": "write",
  "gmail.label_thread": "write",
  "gmail.mark_message_spam": "write",
  "gmail.mark_thread_spam": "write",
  "gmail.reply": "send",
  "gmail.send_message": "send",
  "gmail.trash_message": "delete",
  "gmail.trash_thread": "delete",
  "gmail.unlabel_message": "write",
  "gmail.unlabel_thread": "write",
  "gmail.unmark_message_spam": "write",
  "gmail.unmark_thread_spam": "write",
  "gmail.untrash_message": "write",
  "gmail.untrash_thread": "write",
  "gmail.update_draft": "write",
  "gmail.update_label": "write",
  "gmail.update_message_labels": "write",
  "sheets.append_values": "write",
  "sheets.batch_clear_values": "delete",
  "sheets.copy_sheet_to_another_spreadsheet": "write",
  "sheets.insert_dimension": "write",
  "sheets.update_formulas": "write",
  "sheets.update_spreadsheet": "write",
  "sheets.update_values": "write",
  "slides.update_presentation": "write",
  "tasks.complete_task": "write",
  "tasks.create_task": "write",
  "tasks.create_task_list": "write",
  "tasks.delete_task": "delete",
  "tasks.move_task": "write",
  "tasks.uncomplete_task": "write",
  "tasks.undelete_task": "write",
  "tasks.update_task": "write",
  "tasks.update_task_list": "write",
}

const FLAG_TYPES = new Set(["string", "stringArray", "stringSlice", "strings", "int", "int32", "int64", "uint", "uint32", "uint64", "float", "float32", "float64", "bool", "duration", "bytesHex"])
const INTERNAL_FLAGS = new Set(["help", "oauth_token", "schema", "show-scopes", "showScopes"])

function fail(message) {
  process.stderr.write(`[manifest] ${message}\n`)
  process.exit(2)
}

function resolveBinary(args) {
  const index = args.indexOf("--gwscli")
  if (index !== -1) {
    const path = args[index + 1]
    if (!path || !isAbsolute(path)) fail("--gwscli needs the absolute path of a gwscli executable")
    return path
  }
  const target = process.platform === "darwin" ? (process.arch === "arm64" ? "darwin-arm64" : "darwin-x64") : process.arch === "arm64" ? "linux-arm64-gnu" : "linux-x64-gnu"
  const path = join(ROOT, ".cache", "gwscli", target, "gwscli")
  if (!existsSync(path)) fail(`no gwscli binary at ${path}: run npm run fetch:gwscli, or pass --gwscli <absolute path>.`)
  return path
}

function run(binary, args, timeout = 30_000) {
  return execFileSync(binary, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout, maxBuffer: 8 * 1024 * 1024 })
}

function parseParagraph(help, usageAt) {
  const head = help.slice(0, usageAt).trim()
  const first = head.split(/\n\s*\n/u)[0] ?? head
  const plain = first.replace(/\s+/gu, " ").replace(/^#+\s*/u, "").trim()
  if (plain.length <= 240) return plain
  const cut = plain.slice(0, 239)
  return `${cut.slice(0, Math.max(1, cut.lastIndexOf(" "))).trim()}…`
}

function parseFlags(help, usageAt) {
  const lines = help.slice(usageAt).split("\n")
  const flags = {}
  for (const line of lines) {
    if (/^Global Flags:/u.test(line)) break
    const match = /^\s{2,}(?:-\w, )?--([A-Za-z0-9_]+)(?:\s+([A-Za-z0-9_]+))?\s{2,}(.*)$/u.exec(line)
    if (!match) continue
    const name = match[1]
    if (INTERNAL_FLAGS.has(name)) continue
    let type = match[2]
    let description = match[3] ?? ""
    if (!type || !FLAG_TYPES.has(type)) {
      description = `${type ?? ""} ${description}`.trim()
      type = "bool"
    }
    // A short option such as `-o` may be followed by its long name on the same line; the regex already reads the long name.
    if (name === "help") continue
    const required = /^(?:Required\.|Required\b)/u.test(description) || /\(required\)/iu.test(description)
    flags[name] = { type, ...(required ? { required: true } : {}) }
  }
  return flags
}

function parseScopes(help) {
  const recommended = /Recommended Minimal Scopes:\n((?:\s+- .*\n)+)/u.exec(help)?.[1]
  const all = /All Supported Scopes:\n((?:\s+- .*\n)+)/u.exec(help)?.[1]
  const list = (text) => (text ? text.split("\n").map((line) => line.trim().slice(2).trim()).filter(Boolean) : [])
  return { scopes: list(recommended), allScopes: list(all) }
}

function parseVersion(output) {
  const line = output.trim().split("\n")[0] ?? ""
  const match = /^gwscli version ([0-9][0-9A-Za-z.-]*)$/u.exec(line)
  if (!match) fail(`unrecognised gwscli version output: ${JSON.stringify(line)}`)
  return `gwscli version ${match[1]}`
}

function main() {
  const args = process.argv.slice(2)
  const check = args.includes("--check")
  const outIndex = args.indexOf("--out")
  const out = outIndex === -1 ? join(ROOT, "manifest", "generated.json") : args[outIndex + 1]
  const binary = resolveBinary(args)
  const version = parseVersion(run(binary, ["version"]))
  const listing = JSON.parse(run(binary, ["commands"], 60_000))
  const commands = listing.commands ?? []
  if (!Array.isArray(commands) || commands.length === 0) fail("gwscli commands returned no commands")

  const records = []
  for (const [index, command] of commands.entries()) {
    const service = command.service
    const tool = command.tool
    const id = `${service}.${tool}`
    let help
    try {
      help = run(binary, [service, tool, "--help", "--show-scopes"], 60_000)
    } catch (error) {
      fail(`${id} help failed: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`)
    }
    const usageAt = help.search(/\nUsage:\n/u)
    const usage = usageAt === -1 ? help.length : usageAt
    const readOnly = command.annotations?.readOnlyHint === true
    const category = readOnly ? "read" : WRITE_CATEGORIES[id] ?? "write"
    const { scopes, allScopes } = parseScopes(help)
    const flags = parseFlags(help, usage)
    records.push({
      id,
      service,
      tool,
      category,
      description: parseParagraph(help, usage),
      ...(typeof command.description === "string" && command.description !== "" ? { toolDescription: command.description.slice(0, 240) } : {}),
      flags,
      scopes,
      ...(allScopes.length > 0 ? { allScopes } : {}),
    })
    if ((index + 1) % 20 === 0) process.stderr.write(`[manifest] ${index + 1}/${commands.length}\n`)
  }
  records.sort((left, right) => left.id.localeCompare(right.id))
  const services = [...new Set(records.map((record) => record.service))].sort()
  const result = {
    gwscliVersion: version,
    generatedAt: new Date().toISOString(),
    services,
    commands: records,
  }
  const text = manifestText(result)
  if (check) {
    const withoutStamp = (value) => value.replace(/"generatedAt":"[^"]*",?/u, "")
    if (!existsSync(out) || withoutStamp(readFileSync(out, "utf8")) !== withoutStamp(text)) {
      fail(`${out} does not match what this gwscli reports (${services.length} services, ${records.length} commands). Next step: run npm run manifest and commit the result.`)
    }
    process.stderr.write(`[manifest] ${out} matches: ${services.length} services, ${records.length} commands\n`)
    return
  }
  mkdirSync(dirname(out), { recursive: true })
  writeFileSync(out, text)
  const unmapped = records.filter((record) => record.category !== "read" && !Object.hasOwn(WRITE_CATEGORIES, record.id))
  if (unmapped.length > 0) process.stderr.write(`[manifest] defaulted write class for: ${unmapped.map((record) => record.id).join(", ")}\n`)
  process.stderr.write(`[manifest] wrote ${out}: ${services.length} services, ${records.length} commands\n`)
}

main()
