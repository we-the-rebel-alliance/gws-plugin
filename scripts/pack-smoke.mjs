#!/usr/bin/env node
/**
 * `npm run test:pack`: pack the plugin the way a release does, install the tarball with no dependency, and load the
 * installed copy in the contract's host harness at the oldest OpenCode the plugin supports, so the floor the host range
 * promises is proven. With `OPENCODE_BIN_2_6_7` set, it also starts that stock CLI and checks the plugin becomes active
 * and answers `status` over RPC.
 *
 * The tarball carries no gwscli binary and no runtime dependency; with access all the plugin downloads its pinned
 * executable on first use. The packaged manifest/native.json must name the package version's release tag (or v0.1.1 for
 * a beta reusing those assets), and every asset URL must match that tag.
 */
import { spawn, spawnSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { createServer } from "node:net"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..")
const MAIN = "@we-the-rebel-alliance/gws-plugin"
const PLUGIN_ID = "gws"
const HOST_RANGE = "2.6.7"
const INSTALL_SCRIPTS = ["preinstall", "install", "postinstall", "prepublish", "preprepare", "prepare", "postprepare"]

function check(condition, message) {
  if (!condition) throw new Error(`pack smoke: ${message}`)
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: "utf8", shell: false, ...options })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} failed (exit ${result.status}):\n${result.stderr}${result.stdout}`)
  return result.stdout
}

function packageJson(dir) {
  return JSON.parse(readFileSync(join(dir, "package.json"), "utf8"))
}

function isolatedEnv(root, extra = {}) {
  const home = join(root, "home")
  const env = {
    PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
    HOME: home,
    OPENCODE_TEST_HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_DATA_HOME: join(home, ".local", "share"),
    XDG_STATE_HOME: join(home, ".local", "state"),
    XDG_CACHE_HOME: join(home, ".cache"),
    TMPDIR: join(root, "tmp"),
    LANG: "en_US.UTF-8",
    OPENCODE_DISABLE_MODELS_FETCH: "1",
    OPENCODE_DISABLE_AUTOUPDATE: "1",
    OPENCODE_DISABLE_FREE_MODELS: "1",
    ...extra,
  }
  for (const dir of [env.XDG_CONFIG_HOME, env.XDG_DATA_HOME, env.XDG_STATE_HOME, env.XDG_CACHE_HOME, env.TMPDIR]) mkdirSync(dir, { recursive: true })
  return env
}

function pack(destination) {
  const [result] = JSON.parse(run("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", destination, ROOT]))
  return join(destination, result.filename)
}

function checkTarball(tarball, version) {
  const listing = run("tar", ["-tzf", tarball])
    .split("\n")
    .filter(Boolean)
    .map((path) => path.replace(/^package\//, ""))
  const required = ["package.json", "presentation.v1.json", "assets/icon.svg", "assets/icon-128.png", "assets/icon-256.png", "dist/index.js", "README.md", "LICENSE", "manifest/generated.json", "manifest/native.json", "telemetry/catalogue.json", "NOTICE", "licenses/gwscli/LICENSE", "licenses/gwscli/NOTICE", "skills/gws/SKILL.md", "skills/gws-recipes/SKILL.md"]
  for (const path of required) check(listing.includes(path), `the tarball lacks ${path}`)
  const notice = run("tar", ["-xOzf", tarball, "package/NOTICE"])
  check(notice.includes("## yaml 2.9.1 (ISC)") && notice.includes("Copyright Eemeli Aro <eemeli@gmail.com>"), "NOTICE lacks the bundled yaml ISC notice")
  const gwsNotice = run("tar", ["-xOzf", tarball, "package/licenses/gwscli/NOTICE"])
  check(gwsNotice.includes("Open Source Licenses"), "licenses/gwscli/NOTICE lacks the upstream notices")
  const nativeManifest = JSON.parse(run("tar", ["-xOzf", tarball, "package/manifest/native.json"]))
  const nativeEntries = Object.entries(nativeManifest.modules?.gwscli ?? {})
  check(nativeEntries.length > 0, "manifest/native.json names no gwscli targets")
  if (nativeManifest.mode === "engineering-only") {
    check(nativeManifest.tag === undefined && nativeManifest.built === undefined, "the engineering-only manifest carries release metadata")
    for (const [target, entry] of nativeEntries) {
      check(entry?.url === undefined, `engineering-only manifest URL for ${target} is present`)
    }
  } else {
    const beta = /^(0\.0\.(?:0|[1-9][0-9]*))-beta(\.[1-9][0-9]*)?$/.exec(version)
    const stable = /^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$/.test(version)
    const expectedTag = beta === null ? (stable ? `v${version}` : undefined) : `beta-v${beta[1]}${beta[2] ?? ""}`
    check(expectedTag !== undefined, `package version ${version} has no canonical release tag`)
    const manifestTag = nativeManifest.tag
    const tagAllowed = manifestTag === expectedTag || (beta !== null && manifestTag === "v0.1.1")
    check(tagAllowed, `manifest/native.json names ${manifestTag}, not ${beta !== null ? `${expectedTag} or v0.1.1` : expectedTag}`)
    for (const [target, entry] of nativeEntries) {
      const url = entry?.url
      check(typeof url === "string" && url === `https://github.com/${nativeManifest.repository}/releases/download/${manifestTag}/${entry.name}`, `manifest/native.json URL for ${target} does not name ${manifestTag}`)
    }
  }
  check(!listing.some((path) => /(^|\/)gwscli$/.test(path)), "the tarball contains a gwscli binary")
  check(!listing.some((path) => /\.d\.[cm]?ts$/.test(path)), "the tarball contains type declarations")
  check(!listing.some((path) => path.startsWith("views/")), "the tarball contains a legacy view")
  const pkg = packageJson(ROOT)
  check(pkg.version === version, "the packed version is not package.json's")
  for (const field of ["dependencies", "optionalDependencies", "peerDependencies", "bundledDependencies"]) check(pkg[field] === undefined, `the package declares ${field}`)
  for (const script of INSTALL_SCRIPTS) check(pkg.scripts?.[script] === undefined, `the package declares a ${script} lifecycle script`)
  console.log(`ok tarball: ${listing.length} files, ${statSync(tarball).size} bytes`)
}

function install(project, tarball) {
  mkdirSync(project)
  writeFileSync(join(project, "package.json"), `${JSON.stringify({ name: "pack-smoke", private: true, type: "module" })}\n`)
  run("npm", ["install", "--prefix", project, "--ignore-scripts", "--no-audit", "--no-fund", tarball])
  const installed = join(project, "node_modules", MAIN)
  const sdk = join(ROOT, "node_modules", "@opencode", "plugin")
  mkdirSync(join(project, "node_modules", "@opencode"), { recursive: true })
  symlinkSync(sdk, join(project, "node_modules", "@opencode", "plugin"), "dir")
  return installed
}

// Resolve exactly as a consuming app would, before the host imports any server code.
function checkPresentation(project, installed) {
  const local = createRequire(join(project, "package.json"))
  function read(name, relative = name) {
    const path = local.resolve(`${MAIN}/${name}`)
    check(path === join(installed, relative), `incorrect export for ${name}`)
    const content = readFileSync(path)
    check(content.equals(readFileSync(join(ROOT, relative))), `packed ${name} differs from source`)
    return content
  }
  const { plugin } = JSON.parse(read("package.json").toString("utf8")).capabilities
  const { provider, artwork } = JSON.parse(read("presentation.v1.json").toString("utf8"))
  check(provider.id === plugin.name && provider.label === plugin.title, "provider identity differs from capabilities")
  check(artwork.length === plugin.icons.length, "presentation artwork does not cover the manifest")
  for (const { iconIndex, size } of artwork) {
    const icon = plugin.icons[iconIndex]
    const name = size ? `icon-${size}.png` : "icon.svg"
    check(icon.src === `assets/${name}`, `incorrect manifest path for ${name}`)
    const content = read(name, icon.src)
    if (size) {
      check(icon.type === "image/png" && content.subarray(0, 8).toString("hex") === "89504e470d0a1a0a", `invalid PNG for ${name}`)
      check(content.toString("ascii", 12, 16) === "IHDR" && content.readUInt32BE(16) === size && content.readUInt32BE(20) === size, `wrong dimensions for ${name}`)
    } else {
      const svg = content.toString("utf8")
      check(icon.type === "image/svg+xml" && /^<svg\s/.test(svg) && !/<(script|image|foreignObject)|href=|url\(|\son\w+=/i.test(svg), "expected standalone provider SVG")
    }
  }
  console.log("ok installed presentation, capabilities and three provider icon exports")
}

async function kitHostLoad(installed, version) {
  const { createHost } = await import("@we-the-rebel-alliance/plugin-contract/kit")
  const runHost = await createHost({
    directory: installed,
    version: "2.6.7",
    pluginId: PLUGIN_ID,
    options: { accounts: { work: {}, personal: {} }, audit: { enabled: false } },
  })
  try {
    if (runHost.refusal !== undefined) throw new Error(`the plugin refused the supported 2.6.7 host: ${runHost.refusal}`)
    if (runHost.failure !== undefined) throw new Error(`the plugin does not load: ${runHost.failure}`)
    check(runHost.definition?.id === PLUGIN_ID, "the installed package's id is not gws")
    check(runHost.namespace?.name === PLUGIN_ID, "the tool namespace is not gws")
    check(runHost.tools.length === 75, `the installed package registers ${runHost.tools.length} tools, not 75`)
    check(runHost.rpc?.id === PLUGIN_ID, `the RPC id is ${runHost.rpc?.id}, not gws`)
    const status = await runHost.call("status", {})
    check(status.ok, `status over RPC failed: ${status.ok ? "" : status.message}`)
    const answer = status.output
    check(answer?.name === PLUGIN_ID && answer?.version === version, "status does not name gws and its version")
    check(answer?.host?.range === HOST_RANGE, "status does not carry the host range")
    check(Array.isArray(answer?.accounts) && answer.accounts.length === 2, "status does not list two accounts")
    const missing = await runHost.call("read", { operation: "gmail.search_threads" })
    check(!missing.ok && missing.code === "ACCOUNT_REQUIRED", `read without an account answered ${missing.ok ? "a result" : missing.code}`)
    const unknown = await runHost.call("read", { account: "nobodyhere", operation: "gmail.search_threads" })
    check(!unknown.ok && unknown.code === "ACCOUNT_UNKNOWN", `read with an unknown alias answered ${unknown.ok ? "a result" : unknown.code}`)
    console.log("ok contract host harness at the supported 2.6.7 host: 75 tools, one RPC id, status and two-account refusals")
  } finally {
    await runHost.close()
  }
}

async function packedUncertainWrite(installed, version) {
  const { createHost } = await import("@we-the-rebel-alliance/plugin-contract/kit")
  const fakeRoot = mkdtempSync(join(homedir(), ".gws-pack-sheets-"))
  try {
    const statePath = join(fakeRoot, "sheet-state.json")
    const binary = join(fakeRoot, "gwscli")
    const fakeScript = join(ROOT, "test", "fixtures", "sheets-append-fake-gwscli.mjs")
    const quote = (value) => `'${value.replaceAll("'", `'\\''`)}'`
    writeFileSync(binary, `#!/bin/sh\nFAKE_SHEETS_STATE=${quote(statePath)} exec ${quote(process.execPath)} ${quote(fakeScript)} "$@"\n`, { mode: 0o700 })
    const seed = (mode, rows = []) => writeFileSync(statePath, JSON.stringify({ mode, rows, calls: {} }))
    const readState = () => JSON.parse(readFileSync(statePath, "utf8"))
    const runHost = await createHost({
      directory: installed,
      version: "2.6.7",
      pluginId: PLUGIN_ID,
      options: {
        accounts: { work: { mode: "access_token", enabledServices: ["sheets"], tokenEnv: "HOME" } },
        audit: { enabled: false },
        binary: { path: binary },
        execution: { maxStdoutBytes: 1024 },
      },
    })
    try {
      if (runHost.refusal !== undefined) throw new Error(`packed RPC refused the host: ${runHost.refusal}`)
      if (runHost.failure !== undefined) throw new Error(`packed RPC did not load: ${runHost.failure}`)
      const row = "packed-row-173"
      seed("small")
      const planned = await runHost.call("plan_sheets_append", { account: "work", spreadsheetId: "sheet-example", range: "Sheet1!A1", values: [row] })
      check(planned.ok, `packed plan_sheets_append failed: ${planned.ok ? "" : planned.code}`)
      const smallPlanId = planned.output.planId
      const committed = await runHost.call("sheets_append", { planId: smallPlanId })
      check(committed.ok, `packed small sheets_append failed: ${committed.ok ? "" : `${committed.code}: ${committed.message}`}`)
      check(committed.output?.output?.result?.updates?.updatedRows === 1, "packed small append did not report completion")
      check(readState().rows.length === 1 && readState().calls["sheets.append_values"] === 1, "packed small append did not persist exactly one row once")

      seed("cap-exit0")
      const capPlanned = await runHost.call("plan_sheets_append", { account: "work", spreadsheetId: "sheet-example", range: "Sheet1!A1", values: [row] })
      check(capPlanned.ok, `packed capped plan failed: ${capPlanned.ok ? "" : capPlanned.code}`)
      const capPlanId = capPlanned.output.planId
      const capped = await runHost.call("sheets_append", { planId: capPlanId })
      check(!capped.ok && capped.code === "TOO_LARGE", `packed capped append answered ${capped.ok ? "success" : capped.code}`)
      check(capped.message.includes("may have succeeded") && /reconcile the destination/i.test(capped.message) && /before any new plan/i.test(capped.message), "packed capped append lacks uncertain-write guidance")
      check(capped.message.includes(capPlanId) && !capped.message.includes(row), "packed capped append lacks the plan reference or leaks the row")
      check(readState().rows.length === 1 && readState().calls["sheets.append_values"] === 1, "packed capped append did not persist exactly one row once")
      const capRetry = await runHost.call("sheets_append", { planId: capPlanId })
      check(!capRetry.ok && capRetry.code === "PLAN_USED" && capRetry.message.includes("uncertain outcome"), `packed replay answered ${capRetry.ok ? "success" : capRetry.code}`)
      check(readState().rows.length === 1 && readState().calls["sheets.append_values"] === 1, "packed capped replay dispatched the append again")
      const capState = readState()
      capState.mode = "normal"
      writeFileSync(statePath, JSON.stringify(capState))
      const capReadback = await runHost.call("read", { account: "work", operation: "sheets.get_values", input: { spreadsheetId: "sheet-example", range: "Sheet1!A1" } })
      check(capReadback.ok && capReadback.output?.data?.values?.length === 2 && capReadback.output.data.values[1]?.[0] === row, "packed capped readback did not establish the single applied row")

      seed("interrupt")
      const intPlanned = await runHost.call("plan_sheets_append", { account: "work", spreadsheetId: "sheet-example", range: "Sheet1!A1", values: [row] })
      check(intPlanned.ok, `packed interrupted plan failed: ${intPlanned.ok ? "" : intPlanned.code}`)
      const intPlanId = intPlanned.output.planId
      const interrupted = await runHost.call("sheets_append", { planId: intPlanId })
      check(!interrupted.ok && interrupted.code === "UNAVAILABLE", `packed interrupted append answered ${interrupted.ok ? "success" : interrupted.code}`)
      check(interrupted.message.includes("may have succeeded") && /reconcile (?:the )?destination/i.test(interrupted.message) && interrupted.message.includes(intPlanId), "packed interrupted append lacks uncertain-write guidance or reference")
      check(readState().rows.length === 1 && readState().calls["sheets.append_values"] === 1, "packed interrupted append did not persist exactly one row once")
      const intRetry = await runHost.call("sheets_append", { planId: intPlanId })
      check(!intRetry.ok && intRetry.code === "PLAN_USED" && intRetry.message.includes("uncertain outcome"), `packed interrupted replay answered ${intRetry.ok ? "success" : intRetry.code}`)
      check(readState().rows.length === 1 && readState().calls["sheets.append_values"] === 1, "packed interrupted replay dispatched the append again")

      for (const mode of [
        "outcome-is-unknown",
        "unknown-transport",
        "http-429-truncated",
        "http-429-updated",
        "http-429-outcome-json",
        "http-429-outcome-text",
        "api-outcome-unknown",
        "api-write-applied",
        "api-deadline",
      ]) {
        seed(mode)
        const plannedUnknown = await runHost.call("plan_sheets_append", { account: "work", spreadsheetId: "sheet-example", range: "Sheet1!A1", values: [row] })
        check(plannedUnknown.ok, `packed ${mode} plan failed: ${plannedUnknown.ok ? "" : plannedUnknown.code}`)
        const unknownPlanId = plannedUnknown.output.planId
        const unknown = await runHost.call("sheets_append", { planId: unknownPlanId })
        check(!unknown.ok && unknown.code === "UNAVAILABLE", `packed ${mode} append answered ${unknown.ok ? "success" : unknown.code}`)
        check(unknown.message.includes("may have succeeded") && /reconcile (?:the )?destination/i.test(unknown.message) && unknown.message.includes(unknownPlanId), `packed ${mode} append lacks uncertain-write guidance or reference`)
        check(readState().rows.length === 1 && readState().calls["sheets.append_values"] === 1, `packed ${mode} append did not persist exactly one row once`)
        const unknownRetry = await runHost.call("sheets_append", { planId: unknownPlanId })
        check(!unknownRetry.ok && unknownRetry.code === "PLAN_USED" && unknownRetry.message.includes("uncertain outcome"), `packed ${mode} replay answered ${unknownRetry.ok ? "success" : unknownRetry.code}`)
        check(readState().rows.length === 1 && readState().calls["sheets.append_values"] === 1, `packed ${mode} replay dispatched the append again`)
      }

      seed("provider-refusal-api")
      const refusedPlanned = await runHost.call("plan_sheets_append", { account: "work", spreadsheetId: "sheet-example", range: "Sheet1!A1", values: [row] })
      check(refusedPlanned.ok, `packed refusal plan failed: ${refusedPlanned.ok ? "" : refusedPlanned.code}`)
      const refusedPlanId = refusedPlanned.output.planId
      const refused = await runHost.call("sheets_append", { planId: refusedPlanId })
      check(!refused.ok && refused.code === "RATE_LIMITED", `packed regular refusal answered ${refused.ok ? "success" : refused.code}`)
      check(readState().rows.length === 0 && readState().calls["sheets.append_values"] === 1, "packed regular refusal changed the sheet")
      const refusedRetry = await runHost.call("sheets_append", { planId: refusedPlanId })
      check(!refusedRetry.ok && refusedRetry.code === "PLAN_USED" && /failed before completion/i.test(refusedRetry.message), `packed regular refusal replay answered ${refusedRetry.ok ? "success" : refusedRetry.code}`)
      check(readState().calls["sheets.append_values"] === 1, "packed regular refusal replay dispatched the append again")

      seed("read-oversize", [row])
      const readCapped = await runHost.call("read", { account: "work", operation: "sheets.get_values", input: { spreadsheetId: "sheet-example", range: "Sheet1!A1" } })
      check(!readCapped.ok && readCapped.code === "TOO_LARGE", `packed oversized read answered ${readCapped.ok ? "success" : readCapped.code}`)
      check(/narrow the request/i.test(readCapped.message) && readCapped.message.includes("maxStdoutBytes") && !readCapped.message.includes("may have succeeded") && !readCapped.message.includes(row), "packed oversized read lost narrowing advice or leaked the row")
      console.log(`ok packed RPC ${version}: small append 0->1 rows/calls, exit-0 output cap 0->1 rows/calls with one TOO_LARGE uncertain replay and packed readback of the single capped row, interrupted append 0->1 rows/calls with one UNAVAILABLE uncertain replay, unknown/truncated/conflicting HTTP 429 outcomes 0->1 rows/calls with one UNAVAILABLE uncertain replay each, oversized read keeps narrowing advice and redacts the row`)
    } finally {
      await runHost.close()
    }
  } finally {
    rmSync(fakeRoot, { recursive: true, force: true })
  }
}

function freePort() {
  return new Promise((resolvePort, reject) => {
    const server = createServer()
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address()
      server.close(() => resolvePort(port))
    })
  })
}

async function poll(read, done, what, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs
  let last
  while (Date.now() < deadline) {
    try {
      last = await read()
      if (done(last)) return last
    } catch (error) {
      last = error
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 250))
  }
  throw new Error(`pack smoke: timed out waiting for ${what}; last: ${last instanceof Error ? last.message : JSON.stringify(last)}`)
}

async function stockLoad(binary, installed, version, root) {
  const reported = run(binary, ["--version"]).trim()
  check(/2\.6\.7$/.test(reported), `${binary} reports ${reported}, not 2.6.7`)
  const project = join(root, "project")
  mkdirSync(project, { recursive: true })
  writeFileSync(join(project, "opencode.json"), JSON.stringify({ plugins: [{ package: installed, options: { accounts: { work: {}, personal: {} }, audit: { enabled: false } } }] }))
  const port = await freePort()
  const password = randomBytes(24).toString("hex")
  const env = isolatedEnv(root, { OPENCODE_PASSWORD: password, NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost" })
  const server = spawn(binary, ["serve", "--hostname", "127.0.0.1", "--port", String(port), "--print-logs", "--log-level", "warn"], { cwd: project, env, detached: true, stdio: ["ignore", "ignore", "pipe"] })
  let log = ""
  server.stderr.on("data", (chunk) => (log = (log + chunk).slice(-6000)))
  const stop = (signal) => {
    try {
      process.kill(-server.pid, signal)
    } catch {
      // already gone
    }
  }
  const authorization = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`
  const api = async (method, path, body) => {
    const url = new URL(path, `http://127.0.0.1:${port}`)
    url.searchParams.set("location[directory]", project)
    const response = await fetch(url, { method, headers: { authorization, "content-type": "application/json" }, body: body && JSON.stringify(body) })
    const text = await response.text()
    if (!response.ok) throw new Error(`${method} ${path}: HTTP ${response.status} ${text.slice(0, 400)}`)
    return JSON.parse(text)
  }
  try {
    const entry = await poll(
      async () => (await api("GET", "/api/plugin")).data.find((plugin) => plugin.id === PLUGIN_ID),
      (plugin) => plugin?.state?.status !== undefined && plugin.state.status !== "loading",
      "the plugin to load",
    )
    check(entry?.state?.status === "active", `the stock host did not activate the plugin: ${JSON.stringify(entry?.state)}\n${log}`)
    const session = await api("POST", "/api/session", { agent: "build", title: "pack smoke" })
    const { output } = await api("POST", `/api/rpc/${PLUGIN_ID}/status`, { input: { sessionID: session.data.id, input: {} } })
    check(output?.name === PLUGIN_ID && output?.version === version, "the stock host's status does not name gws and its version")
    check(output?.accounts?.length === 2, "the stock host's status does not list two accounts")
    console.log(`ok stock OpenCode ${reported}: plugin active, status over RPC`)
  } finally {
    stop("SIGTERM")
    const timer = setTimeout(() => stop("SIGKILL"), 5000)
    await new Promise((resolveExit) => server.once("exit", resolveExit))
    clearTimeout(timer)
  }
}

async function main() {
  check(Number(process.versions.node.split(".")[0]) >= 24, `the embedded host needs Node >= 24 (running ${process.version})`)
  const version = packageJson(ROOT).version
  check(existsSync(join(ROOT, "dist", "index.js")), "dist/index.js is missing; run npm run bundle first")
  const root = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "gws-pack-")))
  try {
    mkdirSync(join(root, "tarballs"))
    const tarball = pack(join(root, "tarballs"))
    checkTarball(tarball, version)
    const project = join(root, "project-install")
    const installed = install(project, tarball)
    checkPresentation(project, installed)
    const main = packageJson(installed)
    check(main.version === version, "the installed copy's version differs")
    check(main.exports?.["./server"] === "./dist/index.js", "the installed package has no ./server export")
    await kitHostLoad(installed, version)
    await packedUncertainWrite(installed, version)
    const binary = process.env.OPENCODE_BIN_2_6_7
    if (binary) await stockLoad(binary, installed, version, join(root, "stock"))
    else console.log("skip stock OpenCode: set OPENCODE_BIN_2_6_7 to a stock 2.6.7 binary to run it")
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

await main()
