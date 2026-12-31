#!/usr/bin/env node
// Synthetic local gwscli for the #173 regression checks only. It maintains a disposable Sheet fixture in a JSON file
// named by FAKE_SHEETS_STATE, counts every provider invocation, and simulates response caps and interruptions after an
// append has persisted its row. No real Workspace account, token or sheet is used.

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
  } else {
    state.rows.push(...values)
    save()
    if (state.mode === "cap-exit0") {
      const payload = `${JSON.stringify({ spreadsheetId: option("spreadsheetId"), updates: { updatedRows: values.length }, echo: values.join(","), padding: "x".repeat(8192) })}\n`
      process.stdout.write(payload, () => process.exit(0))
    } else if (state.mode === "cap-interrupt") {
      process.stdout.write(`${JSON.stringify({ echo: values.join(","), padding: "y".repeat(8192) })}\n`)
      process.kill(process.pid, "SIGKILL")
    } else if (state.mode === "interrupt") {
      process.kill(process.pid, "SIGKILL")
    } else if (state.mode === "exit1") {
      process.stderr.write("Error: synthetic interruption after dispatch\n")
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
