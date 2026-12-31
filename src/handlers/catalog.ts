import type { MethodHandler } from "@we-the-rebel-alliance/plugin-contract/register"
import { catalogue, pathHints } from "../provider/catalogue.js"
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
      const toolSentence = (hint: ReturnType<typeof pathHints>[number]): string =>
        `${hint.category} when ${hint.condition ?? "its inputs apply"}${hint.planTool === undefined || hint.commitTool === undefined ? "" : `, using ${hint.planTool} then ${hint.commitTool}`}`
      const described = catalogue()
        .commands.filter((command) => runtime.isVisible(command.service) && enabled.has(command.service))
        .map((command) => {
          const hints = pathHints(command)
          const description = `${command.description ?? command.id}${hints.length > 1 ? ` Paths: ${hints.map(toolSentence).join("; ")}.` : ""}`
          return { command, hints, description }
        })
      const filtered = described.filter(({ command, hints }) => {
        if (service !== undefined && command.service !== service) return false
        if (category !== undefined && !hints.some((path) => path.category === category)) return false
        return true
      })
      const searchable = (id: string, description: string): string => `${id} ${description}`.toLowerCase()
      let matched = filtered.filter(({ command, description }) => words.every((word) => searchable(command.id, description).includes(word)))
      let relaxed = false
      if (matched.length === 0 && words.length > 0) {
        relaxed = true
        matched = filtered
          .map((entry) => ({ entry, score: words.filter((word) => searchable(entry.command.id, entry.description).includes(word)).length }))
          .filter(({ score }) => score > 0)
          .sort((left, right) => right.score - left.score || left.entry.command.id.localeCompare(right.entry.command.id))
          .map(({ entry }) => entry)
      }
      const total = matched.length
      const entries = matched.slice(0, limit).map(({ command, hints, description }) => {
        const only = hints.length === 1 ? hints[0] : undefined
        return {
          id: command.id,
          service: command.service,
          tool: command.tool,
          category: command.category,
          description,
          flags: Object.keys(command.flags).sort(),
          ...(only?.planTool === undefined ? {} : { planTool: only.planTool }),
          ...(only?.commitTool === undefined ? {} : { commitTool: only.commitTool }),
          paths: hints,
        }
      })
      return { entries, total, ...(relaxed ? { relaxed: true as const } : {}) }
    },
  }
}
