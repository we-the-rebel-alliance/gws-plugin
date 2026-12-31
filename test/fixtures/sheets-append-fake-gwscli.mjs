#!/usr/bin/env node
// Synthetic local gwscli for the #173 regression checks only. It maintains a disposable Sheet fixture in a JSON file
// named by FAKE_SHEETS_STATE, counts every provider invocation, and simulates response caps and interruptions after an
// append has persisted its row. No real Workspace account, token or sheet is used.

import { spawn } from "node:child_process"
import { readFileSync, writeFileSync } from "node:fs"

const args = process.argv.slice(2)
const VERSION = "gwscli version 1.0.24.1047115588"
const STATE = process.env.FAKE_SHEETS_STATE

function out(value) {
  process.stdout.write(`${typeof value === "string" ? value : JSON.stringify(value)}\n`)
}

function option(name) {
  const prefix = `--${name}=`
  const found = args.find((arg) => arg.startsWith(prefix))
  return found === undefined ? undefined : found.slice(prefix.length)
}

function options(name) {
  const prefix = `--${name}=`
  return args.filter((arg) => arg.startsWith(prefix)).map((arg) => arg.slice(prefix.length))
}

if (args[0] === "version") {
  out(VERSION)
  process.exit(0)
}

if (!STATE) {
  process.stderr.write("Error: FAKE_SHEETS_STATE is required for the synthetic Sheets fixture\n")
  process.exit(2)
}

const state = JSON.parse(readFileSync(STATE, "utf8"))
const service = args[0]
const tool = args[1]
const operation = `${service}.${tool}`
state.calls[operation] = (state.calls[operation] ?? 0) + 1

function save() {
  writeFileSync(STATE, JSON.stringify(state))
}

function approvalPromptThen(run) {
  process.stderr.write("Allow this app to use append_values?\n\napproval_choice\n(Options: ALLOW_ONCE, ALLOW_TOOL_ALWAYS, DENY_ONCE)\n")
  let buffer = ""
  process.stdin.setEncoding("utf8")
  process.stdin.on("data", (chunk) => {
    buffer += chunk
    const end = buffer.indexOf("\n")
    if (end === -1) return
    const choice = buffer.slice(0, end)
    if (choice.startsWith("ALLOW")) {
      run()
      save()
      out({ spreadsheetId: option("spreadsheetId") ?? "sheet-example", updates: { updatedRows: options("values").length } })
      process.exit(0)
    }
    save()
    process.stderr.write("UserDeniedAction: the person declined the action\n")
    process.exit(1)
  })
}

if (operation === "sheets.append_values") {
  const values = options("values")
  if (state.mode === "decline") {
    save()
    approvalPromptThen(() => {
      state.rows.push(...values)
    })
  } else if (
    state.mode === "provider-refusal" ||
    state.mode === "provider-refusal-too-many" ||
    state.mode === "provider-refusal-unauthorized" ||
    state.mode === "provider-refusal-api"
  ) {
    save()
    process.stderr.write(
      state.mode === "provider-refusal-too-many"
        ? "HTTP 429 Too Many Requests\n"
        : state.mode === "provider-refusal-unauthorized"
          ? "HTTP 401 Unauthorized\n"
          : state.mode === "provider-refusal-api"
            ? "RESOURCE_EXHAUSTED\n"
            : "HTTP 429 rateLimitExceeded\n",
    )
    process.exit(1)
  } else {
    state.rows.push(...values)
    save()
    if (state.mode === "cap-exit0") {
      // The main process exits 0 immediately; a descendant holding the inherited stdout writes the oversized response
      // shortly afterwards, so the runner really observes exit 0 together with the output cap.
      const payload = `${JSON.stringify({ spreadsheetId: option("spreadsheetId"), updates: { updatedRows: values.length }, echo: values.join(","), padding: "x".repeat(8192) })}\n`
      const writer = `const { writeSync } = require("node:fs"); setTimeout(() => { writeSync(1, ${JSON.stringify(payload)}); process.exit(0) }, 20)`
      spawn(process.execPath, ["-e", writer], { stdio: ["ignore", 1, 2] })
      process.exit(0)
    } else if (state.mode === "cap-interrupt") {
      process.stdout.write(`${JSON.stringify({ echo: values.join(","), padding: "y".repeat(8192) })}\n`)
      process.kill(process.pid, "SIGKILL")
    } else if (state.mode === "interrupt") {
      process.kill(process.pid, "SIGKILL")
    } else if (state.mode === "cancel") {
      setInterval(() => undefined, 1_000)
    } else if (state.mode === "exit1") {
      process.stderr.write("Error: synthetic interruption after dispatch\n")
      process.exit(1)
    } else if (state.mode === "partial-declined") {
      process.stdout.write('{"status":"declined"')
      process.stderr.write("Error: outcome unknown after partial response\n")
      process.exit(3)
    } else if (state.mode === "partial-429") {
      process.stdout.write('{"status":429,"note":"rateLimitExceeded"')
      process.stderr.write("Error: outcome unknown after partial response\n")
      process.exit(3)
    } else if (state.mode === "outcome-is-unknown") {
      process.stderr.write("Error: outcome is unknown\n")
      process.exit(3)
    } else if (state.mode === "unknown-transport") {
      process.stderr.write("Error: unknown transport error\n")
      process.exit(1)
    } else if (state.mode === "http-429-truncated") {
      process.stdout.write('{"status":"rateLimited","rows":[')
      process.stderr.write("HTTP 429 rateLimitExceeded\n")
      process.exit(1)
    } else if (state.mode === "http-429-updated") {
      process.stdout.write('{"updates":{"updatedRows":1}}\n')
      process.stderr.write("HTTP 429 rateLimitExceeded\n")
      process.exit(1)
    } else if (state.mode === "http-429-outcome-json") {
      process.stdout.write('{"outcome":"unknown"}\n')
      process.stderr.write("HTTP 429 rateLimitExceeded\n")
      process.exit(1)
    } else if (state.mode === "http-429-outcome-text") {
      process.stderr.write("HTTP 429: outcome is unknown\n")
      process.exit(1)
    } else if (state.mode === "api-outcome-unknown") {
      process.stderr.write("RESOURCE_EXHAUSTED: OUTCOME_UNKNOWN\n")
      process.exit(1)
    } else if (state.mode === "api-write-applied") {
      process.stderr.write("rateLimitExceeded: write-applied\n")
      process.exit(1)
    } else if (state.mode === "api-deadline") {
      process.stderr.write("RESOURCE_EXHAUSTED: DEADLINE_EXCEEDED\n")
      process.exit(1)
    } else {
      out({ spreadsheetId: option("spreadsheetId") ?? "sheet-example", updates: { updatedRows: values.length } })
    }
  }
} else if (operation === "sheets.get_values") {
  if (state.mode === "read-fail") {
    save()
    process.stderr.write("Error: synthetic readback unavailable\n")
    process.exit(1)
  }
  const values = [["Row ID"], ...state.rows.map((row) => [row])]
  save()
  if (state.mode === "read-oversize") {
    out({ range: option("range") ?? "Sheet1!A1", values, echo: state.rows.join(","), padding: "z".repeat(8192) })
  } else {
    out({ range: option("range") ?? "Sheet1!A1", values })
  }
} else {
  save()
  process.stderr.write(`Error: synthetic Sheets fixture has no handler for ${service} ${tool}\n`)
  process.exit(1)
}
