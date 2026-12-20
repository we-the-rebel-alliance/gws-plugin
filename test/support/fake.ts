import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const FAKE = fileURLToPath(new URL("../fixtures/fake-gwscli.mjs", import.meta.url))

/** Install a trusted launcher outside the project directory that runs the synthetic fake gwscli. */
export function installFakeGwscli(): { directory: string; binary: string; cleanup: () => void } {
  const directory = mkdtempSync(join(homedir(), ".gws-test-"))
  const binary = join(directory, "gwscli")
  const quote = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`
  writeFileSync(binary, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(FAKE)} "$@"\n`, { mode: 0o700 })
  return { directory, binary, cleanup: () => rmSync(directory, { recursive: true, force: true }) }
}
