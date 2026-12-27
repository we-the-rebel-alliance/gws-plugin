import { readFileSync } from "node:fs"
import type { Category } from "./domain/types.js"
import { GwsError } from "./errors.js"

/** One gwscli flag parsed from the pinned binary's help. */
export interface FlagSpec {
  readonly type: string
  readonly required?: true
}

/** One official gwscli service command. */
export interface CommandEntry {
  readonly id: string
  readonly service: string
  readonly tool: string
  readonly category: Category | "read"
  readonly description?: string
  readonly toolDescription?: string
  readonly flags: Readonly<Record<string, FlagSpec>>
  readonly scopes: readonly string[]
  readonly allScopes?: readonly string[]
}

interface Catalogue {
  readonly gwscliVersion: string
  readonly generatedAt: string
  readonly services: readonly string[]
  readonly commands: readonly CommandEntry[]
}

let cached: Catalogue | undefined
let byId: ReadonlyMap<string, CommandEntry> | undefined

function load(): Catalogue {
  if (cached !== undefined) return cached
  const raw = JSON.parse(readFileSync(new URL("../../manifest/generated.json", import.meta.url), "utf8")) as Catalogue
  if (!Array.isArray(raw.commands) || raw.commands.length === 0 || !Array.isArray(raw.services)) {
    throw new GwsError("GWS_UNAVAILABLE", "the packaged gwscli command catalogue is missing or malformed", { next: "Reinstall the plugin." })
  }
  cached = raw
  return raw
}

export function catalogue(): Catalogue {
  return load()
}

function commandIndex(): ReadonlyMap<string, CommandEntry> {
  if (byId === undefined) byId = new Map(load().commands.map((command) => [command.id, command]))
  return byId
}

export function commandOf(operation: string): CommandEntry | undefined {
  return commandIndex().get(operation)
}

/** Effective class of one command for this input: persistent download is export, Drive permission/location changes are share, everything else its catalogue class. */
export function effectiveCategory(entry: CommandEntry, input: Readonly<Record<string, unknown>>): Category {
  if (entry.id === "drive.download_file_content" && typeof input["destinationPath"] === "string" && input["destinationPath"] !== "") return "export"
  if (
    entry.id === "drive.update_file" &&
    ((typeof input["parentId"] === "string" && input["parentId"] !== "") ||
      input["writersCanShare"] !== undefined ||
      input["inheritedPermissionsDisabled"] !== undefined)
  ) {
    return "share"
  }
  return entry.category as Category
}

/** Commands a read or plan method may name, for the manifest's operations list. */
export function operationsFor(category: Category): string[] {
  return load()
    .commands.filter((entry) => (category === "export" ? entry.id === "drive.download_file_content" : entry.category === category && entry.id !== "drive.download_file_content"))
    .map((entry) => entry.id)
    .concat(
      category === "read"
        ? ["drive.download_file_content"]
        : category === "export"
          ? ["drive.download_file_content"]
          : category === "share"
            ? ["drive.update_file"]
            : [],
    )
    .filter((id, index, all) => all.indexOf(id) === index)
    .sort()
}
