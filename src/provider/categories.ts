import type { Category } from "./domain/types.js"

/** The command fields the category rules read. */
export interface CategorizedCommand {
  readonly id: string
  readonly category: Category
}

/** One path a command can take for its inputs, and the condition that selects it. */
export interface CategoryPath extends CategorizedCommand {
  readonly condition?: string
  readonly matches: (input: Readonly<Record<string, unknown>>) => boolean
}

/** One public path hint a catalogue answer carries for a command whose inputs are not all known yet. */
export interface CategoryHint {
  readonly category: Category
  readonly condition?: string
  readonly planTool?: string
  readonly commitTool?: string
}

function hasText(value: unknown): boolean {
  return typeof value === "string" && value !== ""
}

function changesDriveAccess(input: Readonly<Record<string, unknown>>): boolean {
  return hasText(input["parentId"]) || input["writersCanShare"] !== undefined || input["inheritedPermissionsDisabled"] !== undefined
}

/**
 * Every path a command can run as, using the same rules as execution. A command with no input-dependent class has one
 * unconditional path. `drive.download_file_content` has read and export paths, and `drive.update_file` has write and
 * share paths, so discovery, hints, manifest operations and execution agree.
 */
export function categoryPaths(command: CategorizedCommand): readonly CategoryPath[] {
  if (command.id === "drive.download_file_content") {
    return [
      {
        ...command,
        category: "read",
        condition: "input.destinationPath is absent or empty",
        matches: (input) => !hasText(input["destinationPath"]),
      },
      {
        ...command,
        category: "export",
        condition: "input.destinationPath is a non-empty string",
        matches: (input) => hasText(input["destinationPath"]),
      },
    ]
  }
  if (command.id === "drive.update_file") {
    return [
      {
        ...command,
        category: "write",
        condition: "it is a rename or metadata update only (input.parentId is absent or empty, and input.writersCanShare and input.inheritedPermissionsDisabled are absent)",
        matches: (input) => !changesDriveAccess(input),
      },
      {
        ...command,
        category: "share",
        condition:
          "it is a move or access change (input.parentId is a non-empty string, or input.writersCanShare or input.inheritedPermissionsDisabled is set, including false)",
        matches: changesDriveAccess,
      },
    ]
  }
  return [{ ...command, matches: () => true }]
}

/** The effective class of one command for this input. */
export function effectiveCategory(command: CategorizedCommand, input: Readonly<Record<string, unknown>>): Category {
  return categoryPaths(command).find((path) => path.matches(input))?.category ?? command.category
}

/** The public plan and commit hints, with any input conditions, for each path a command can take. */
export function pathHints(command: CategorizedCommand): CategoryHint[] {
  return categoryPaths(command).map((path) => ({
    category: path.category,
    ...(path.condition === undefined ? {} : { condition: path.condition }),
    ...(path.category === "read" ? {} : { planTool: `plan_${path.category}`, commitTool: `commit_${path.category}` }),
  }))
}

/** Commands a read or plan/commit method of one class may assert, from the same path membership rules. */
export function operationsForCategory(commands: readonly CategorizedCommand[], category: Category): string[] {
  return commands
    .filter((command) => categoryPaths(command).some((path) => path.category === category))
    .map((command) => command.id)
    .sort()
}
