/** Check the package as a host sees it, without executing the plugin or contacting a provider. */
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { indexPresentation } from "@we-the-rebel-alliance/plugin-contract/kit"
import { connectionPage, connectionView } from "@we-the-rebel-alliance/plugin-contract/presentation"

const GENERIC = "Access Google Workspace for this permission."
const IDENTITY_SCOPES = ["openid", "https://www.googleapis.com/auth/userinfo.email", "https://www.googleapis.com/auth/userinfo.profile"]
const root = join(import.meta.dirname, "..")
const presentation = JSON.parse(readFileSync(join(root, "presentation.v1.json"), "utf8"))
const catalogue = JSON.parse(readFileSync(join(root, "manifest", "generated.json"), "utf8"))
const descriptions = presentation.connection?.scopeDescriptions ?? {}
const requested = new Set(IDENTITY_SCOPES)
for (const command of catalogue.commands) for (const scope of command.scopes ?? []) requested.add(scope)
for (const scope of requested) {
  const description = descriptions[scope]
  assert.equal(typeof description, "string", `scope description missing: ${scope}`)
  assert.ok(description.trim().length > 0 && description.length <= 240, `scope description is empty or too long: ${scope}`)
  assert.notEqual(description, GENERIC, `scope description is the generic placeholder: ${scope}`)
}
assert.equal(Object.values(descriptions).filter((value) => value === GENERIC).length, 0, "presentation still carries a generic scope description")

const out = mkdtempSync(join(realpathSync(tmpdir()), "plugin-presentation-"))
try {
  const packed = execFileSync("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", out], { encoding: "utf8" })
  const [{ filename }] = JSON.parse(packed)
  execFileSync("tar", ["-xzf", join(out, filename), "-C", out])
  const dir = join(out, "package")
  const { name, presentation: parsed, artwork } = indexPresentation(dir)
  const resolve = createRequire(join(dir, "package.json")).resolve
  for (const file of ["package.json", "presentation.v1.json"]) {
    assert.equal(resolve(`${name}/${file}`), join(dir, file))
  }
  for (const file of ["icon.svg", "icon-128.png", "icon-256.png"]) {
    const path = resolve(`${name}/${file}`)
    assert.equal(path, join(dir, "assets", file))
    assert.ok(artwork.some(icon => join(dir, icon.src) === path))
  }
  const bytes = readFileSync(resolve(`${name}/icon-128.png`))
  const providerIcon = `data:image/png;base64,${bytes.toString("base64")}`
  const stage = parsed.connection ? "review" : "ready"
  const scopes = Object.keys(descriptions)
  const input = { presentation: parsed, providerIcon, stage, scopes }
  const plain = connectionPage(input)
  const branded = connectionPage({ ...input, brand: { name: "Sample host", accent: "#3454bc" } })
  const alternate = connectionPage({ ...input, brand: { name: "Alternate host", accent: "#0f766e" }, theme: "dark" })
  assert.ok(plain.includes(providerIcon) && branded.includes(providerIcon) && alternate.includes(providerIcon))
  assert.ok(!plain.includes("Sample host") && branded.includes("Sample host"))
  assert.ok(alternate.includes("Alternate host") && !branded.includes("Alternate host"))
  assert.equal(connectionView(input).stage, stage)
  if (parsed.connection) {
    assert.equal(connectionView({ ...input, stage: "connected" }).stage, "verifying")
    const target = { host: "host.example", subject: "ana@example.test", workspace: "example.test", provider: parsed.provider.id, alias: "work", attempt: "attempt-1" }
    const wrong = connectionView({
      ...input,
      stage: "connected",
      target,
      observation: { state: "ready", grantedScopes: scopes, target: { ...target, subject: "sam@example.test" } },
    })
    assert.equal(wrong.stage, "failed", "a mismatched verified subject must fail closed")
  } else {
    assert.throws(() => connectionView({ ...input, stage: "review" }))
  }
  // Every scope renders its reviewed description and no generic placeholder.
  for (const scope of scopes) {
    const view = connectionView({ ...input, stage: "review", scopes: [scope] })
    assert.equal(view.access[0]?.scope, scope)
    assert.equal(view.access[0]?.description, descriptions[scope])
  }
} finally {
  rmSync(out, { recursive: true, force: true })
}
