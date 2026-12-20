#!/usr/bin/env node
// Synthetic fake gwscli for tests only. It prints the pinned version, answers a few service commands and emulates
// Google's approval prompt on stderr/stdin. No real Workspace data or credential is used.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs"

const args = process.argv.slice(2)
const VERSION = "gwscli version 1.0.24.1047115588"

function out(value) {
  process.stdout.write(`${typeof value === "string" ? value : JSON.stringify(value)}\n`)
}

function option(name) {
  const prefix = `--${name}=`
  const found = args.find((arg) => arg.startsWith(prefix))
  return found === undefined ? undefined : found.slice(prefix.length)
}

function log(entry) {
  if (process.env.FAKE_GWSCLI_LOG) appendFileSync(process.env.FAKE_GWSCLI_LOG, `${JSON.stringify(entry)}\n`)
}

if (args[0] === "version") {
  out(VERSION)
  process.exit(0)
}

const service = args[0]
const tool = args[1]
if (!service || !tool) {
  process.stderr.write("Error: service and tool required\n")
  process.exit(2)
}

log({
  argv: args,
  tokenPresent: Boolean(process.env.GWSCLI_OAUTH_TOKEN),
  tokenInArgv: typeof process.env.GWSCLI_OAUTH_TOKEN === "string" && process.env.GWSCLI_OAUTH_TOKEN !== "" && args.some((arg) => arg.includes(process.env.GWSCLI_OAUTH_TOKEN)),
  telemetry: process.env.GWSCLI_TELEMETRY_ENABLED,
  home: process.env.HOME,
})

if (args.includes("--help")) {
  out(
    [
      `Synthetic help for gwscli ${service} ${tool}.`,
      "",
      "Usage:",
      `  gwscli ${service} ${tool} [flags]`,
      "",
      "Flags:",
      "      --query string   Optional. A query.",
      "      --pageSize int   Optional. Page size.",
      "      --fileId string   Required. The file id.",
      "      --destinationPath string   Optional. Destination path.",
      "      --to stringArray   Optional. Recipients.",
      "",
      "Recommended Minimal Scopes:",
      "  - https://www.googleapis.com/auth/gmail.readonly",
      "",
    ].join("\n"),
  )
  process.exit(0)
}

if (args.includes("--schema")) {
  out({ type: "object", properties: { ok: { type: "boolean" } } })
  process.exit(0)
}

if (service === "gmail" && tool === "send_message") {
  process.stderr.write("Allow this app to use send_message?\n\napproval_choice\n(Options: ALLOW_ONCE, ALLOW_TOOL_ALWAYS, DENY_ONCE)\n")
  const line = await new Promise((resolve) => {
    let buffer = ""
    process.stdin.setEncoding("utf8")
    process.stdin.on("data", (chunk) => {
      buffer += chunk
      const end = buffer.indexOf("\n")
      if (end !== -1) resolve(buffer.slice(0, end))
    })
    process.stdin.on("end", () => resolve(buffer.trim()))
  })
  if (String(line).startsWith("ALLOW")) {
    out({ id: "msg-example", threadId: "thread-example" })
    process.exit(0)
  }
  process.stderr.write("UserDeniedAction: the person declined the action\n")
  process.exit(1)
}

if (service === "drive" && tool === "download_file_content") {
  const destination = option("destinationPath")
  const fileId = option("fileId") ?? "file-example"
  if (destination === undefined) {
    out({ fileContent: "c3ludGhldGlj" })
    process.exit(0)
  }
  if (existsSync(destination)) {
    // The plugin refuses an existing destination unless overwrite was planned; only write here when allowed.
  }
  writeFileSync(destination, `synthetic export for ${fileId}\n`)
  out({ fileId, downloaded: true })
  process.exit(0)
}

if (service === "gmail" && tool === "search_threads") {
  out({ threads: [{ id: "thread-example", subject: "Synthetic subject", snippet: "Synthetic snippet" }] })
  process.exit(0)
}

if (service === "drive" && tool === "create_file") {
  out({ id: "file-created-example", title: option("title") ?? "Untitled" })
  process.exit(0)
}

if (service === "people" && tool === "get_user_profile") {
  out({ emailAddresses: [{ value: "person@example.test" }] })
  process.exit(0)
}

if (service === "gmail" && tool === "get_message") {
  const id = option("messageId") ?? "message-example"
  const fixture = process.env.FAKE_GWSCLI_MAILBOX
  if (fixture && existsSync(fixture)) {
    const data = JSON.parse(readFileSync(fixture, "utf8"))
    out(data)
    process.exit(0)
  }
  out({ id, threadId: "thread-example" })
  process.exit(0)
}

process.stderr.write(`Error: synthetic fake has no handler for ${service} ${tool}\n`)
process.exit(1)
