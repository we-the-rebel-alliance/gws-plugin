#!/usr/bin/env node
/**
 * Regenerate the synthetic connection-screen fixtures from `presentation.v1.json` and the shipped provider icon.
 *
 * The fixtures are inert HTML pages and one JSON record of the view models: a neutral host, two alternate deployment
 * brands, and a wrong-account callback whose observation names another subject. No fixture holds a credential or a
 * real account.
 *
 * Usage:
 *   node scripts/generate-presentation-fixtures.mjs          write fixtures/presentation
 *   node scripts/generate-presentation-fixtures.mjs --check  report drift only
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { connectionPage, connectionView, parsePresentation } from "@we-the-rebel-alliance/plugin-contract/presentation"

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..")
const OUT = join(ROOT, "fixtures", "presentation")
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"))
const raw = JSON.parse(readFileSync(join(ROOT, "presentation.v1.json"), "utf8"))
const presentation = parsePresentation(raw, pkg.capabilities)
const providerIcon = `data:image/png;base64,${readFileSync(join(ROOT, "assets", "icon-128.png"), "base64")}`
const scopes = Object.keys(presentation.connection?.scopeDescriptions ?? {}).sort()
const target = {
  host: "host.example",
  subject: "ana.silva@example.test",
  workspace: "example.test",
  provider: "gws",
  alias: "work",
  attempt: "attempt-1",
}

/** One screen case: its input, the view model a host renders, and its passive page. */
function screen({ name, description, brand, theme, stage = "review", observation }) {
  const input = {
    presentation,
    providerIcon,
    stage,
    scopes,
    account: "ana.silva@example.test",
    ...(brand === undefined ? {} : { brand }),
    ...(theme === undefined ? {} : { theme }),
    ...(target === undefined ? {} : { target }),
    ...(observation === undefined ? {} : { observation }),
  }
  //
  // A wrong-account observation keeps the target fields the same except `subject`, so the view model must refuse
  // `connected` and settle on `failed`.
  const view = connectionView(input)
  return {
    record: {
      name,
      description,
      brand: brand ?? null,
      theme: theme ?? "auto",
      stage: input.stage,
      target,
      ...(observation === undefined ? {} : { observation }),
      view: {
        stage: view.stage,
        provider: view.provider,
        title: view.title,
        body: view.body,
        accountLabel: view.accountLabel,
        account: view.account,
        accessCount: view.access.length,
        scopes: view.access.map((entry) => entry.scope),
      },
      html: `${name}.html`,
    },
    html: connectionPage(input),
  }
}

const cases = [
  screen({ name: "neutral", description: "Neutral host review with every provider scope description." }),
  screen({
    name: "brand-acme",
    description: "Alternate deployment brand Acme Workspace, light theme.",
    brand: { name: "Acme Workspace", accent: "#3454bc" },
    theme: "light",
  }),
  screen({
    name: "brand-globex",
    description: "Alternate deployment brand Globex Cloud, dark theme.",
    brand: { name: "Globex Cloud", accent: "#0f766e" },
    theme: "dark",
  }),
  screen({
    name: "wrong-account",
    description: "A callback whose verified subject differs from the reviewed target must fail closed.",
    stage: "connected",
    observation: {
      state: "ready",
      grantedScopes: scopes,
      target: { ...target, subject: "sam.okafor@example.test" },
    },
  }),
]

const files = new Map()
for (const entry of cases) files.set(`${entry.record.html}`, entry.html)
files.set(
  "cases.json",
  `${JSON.stringify(
    {
      $comment:
        "Synthetic connection-screen fixtures. The neutral and two branded pages are rendered by plugin-contract presentation.v1; the wrong-account case verifies that a mismatched verified subject never shows connected.",
      schemaVersion: 1,
      cases: cases.map((entry) => entry.record),
    },
    null,
    2,
  )}\n`,
)

if (process.argv.includes("--check")) {
  let drifted = false
  for (const [name, content] of files) {
    let current = ""
    try {
      current = readFileSync(join(OUT, name), "utf8")
    } catch {
      // reported as drift below
    }
    if (current !== content) {
      console.error(`generate-presentation-fixtures: fixtures/presentation/${name} has drifted; run node scripts/generate-presentation-fixtures.mjs`)
      drifted = true
    }
  }
  if (drifted) process.exit(1)
  console.log(`generate-presentation-fixtures: current (${cases.length} cases)`)
} else {
  mkdirSync(OUT, { recursive: true })
  for (const [name, content] of files) writeFileSync(join(OUT, name), content)
  console.log(`generate-presentation-fixtures: wrote ${cases.length} screen fixtures`)
}
