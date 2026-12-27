import type { MethodHandler } from "@we-the-rebel-alliance/plugin-contract/register"
import { catalogue } from "../provider/catalogue.js"
import type { Runtime } from "../provider/index.js"
import { CATALOG_INPUT, CATALOG_OUTPUT } from "./schemas.js"

/** Search the pinned official gwscli command catalogue. */
export function catalogHandler(runtime: Runtime): MethodHandler {
  return {
    description:
      "Search the pinned official gwscli catalogue for Google Workspace commands. Inputs: query, service, category, limit (1-200, default 50); optional account. Use before schema, read or plan; not for Slack, Notion, Telegram or local PDFs.",
    input: CATALOG_INPUT,
    output: CATALOG_OUTPUT,
    async run(input, call) {
      const record = input as Record<string, unknown>
      const query = typeof record["query"] === "string" ? record["query"].trim().toLowerCase() : ""
      const service = typeof record["service"] === "string" ? record["service"].trim() : undefined
      const category = typeof record["category"] === "string" ? record["category"] : undefined
      const limit = typeof record["limit"] === "number" ? Math.max(1, Math.min(200, Math.floor(record["limit"]))) : 50
      const profile = runtime.config.accounts[call.account]
      const enabled = new Set(profile?.enabledServices ?? [])
      const words = query === "" ? [] : query.split(/\s+/u).filter(Boolean)
      const candidates = catalogue().commands.filter((command) => runtime.isVisible(command.service) && enabled.has(command.service))
      const filtered = candidates.filter((command) => {
        if (service !== undefined && command.service !== service) return false
        if (category !== undefined && command.category !== category) return false
        return true
      })
      const searchable = (id: string, description: string): string => `${id} ${description}`.toLowerCase()
      let matched = filtered.filter((command) => words.every((word) => searchable(command.id, command.description ?? "").includes(word)))
      let relaxed = false
      if (matched.length === 0 && words.length > 0) {
        relaxed = true
        matched = filtered
          .map((command) => ({ command, score: words.filter((word) => searchable(command.id, command.description ?? "").includes(word)).length }))
          .filter((entry) => entry.score > 0)
          .sort((left, right) => right.score - left.score || left.command.id.localeCompare(right.command.id))
          .map((entry) => entry.command)
      }
      const total = matched.length
      const entries = matched.slice(0, limit).map((command) => {
        const isDownload = command.id === "drive.download_file_content"
        const planTool = command.category === "read" ? (isDownload ? "plan_export" : undefined) : `plan_${command.category}`
        const commitTool = command.category === "read" ? (isDownload ? "commit_export" : undefined) : `commit_${command.category}`
        const description = `${command.description ?? command.id}${isDownload ? " With destinationPath, use plan_export and commit_export to write a local file." : ""}`
        return {
          id: command.id,
          service: command.service,
          tool: command.tool,
          category: isDownload ? "read" : command.category,
          description,
          flags: Object.keys(command.flags).sort(),
          ...(planTool === undefined ? {} : { planTool }),
          ...(commitTool === undefined ? {} : { commitTool }),
        }
      })
      return { entries, total, ...(relaxed ? { relaxed: true as const } : {}) }
    },
  }
}
