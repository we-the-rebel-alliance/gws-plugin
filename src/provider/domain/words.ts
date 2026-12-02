import { commandIndex } from "./manifest.js"
import type { Category } from "./types.js"

/**
 * Person-facing words for a service and an operation. A shortfall names
 * what the account cannot do yet ("Google Calendar: change your events"),
 * and the sign-in names the services that get write. Every service the
 * pinned catalog can reach is here, so no sentence falls back to an id.
 */

interface ServiceWords {
  /** The service as a person knows it. */
  name: string
  /** What the service holds, such as "events" or "files". */
  noun: string
}

const SERVICES: Readonly<Record<string, ServiceWords>> = {
  "admin-reports": { name: "Google Workspace", noun: "admin reports" },
  calendar: { name: "Google Calendar", noun: "events" },
  chat: { name: "Google Chat", noun: "messages" },
  classroom: { name: "Google Classroom", noun: "classes" },
  docs: { name: "Google Docs", noun: "documents" },
  drive: { name: "Google Drive", noun: "files" },
  events: { name: "Google Workspace", noun: "events" },
  forms: { name: "Google Forms", noun: "forms" },
  gmail: { name: "Gmail", noun: "mail" },
  keep: { name: "Google Keep", noun: "notes" },
  meet: { name: "Google Meet", noun: "meetings" },
  modelarmor: { name: "Model Armor", noun: "content" },
  people: { name: "Google Contacts", noun: "contacts" },
  script: { name: "Google Apps Script", noun: "scripts" },
  sheets: { name: "Google Sheets", noun: "spreadsheets" },
  slides: { name: "Google Slides", noun: "presentations" },
  tasks: { name: "Google Tasks", noun: "tasks" },
  workflow: { name: "Google Workspace", noun: "workflows" },
}

/** The service as a person knows it; an unknown service keeps its own name. */
export function serviceName(service: string): string {
  return SERVICES[service]?.name ?? service
}

const VERBS: Readonly<Record<Category, string>> = {
  read: "read",
  write: "change",
  send: "send",
  share: "share",
  delete: "delete",
  export: "export",
  admin: "administer",
  deploy: "use",
  watch: "use",
  deny: "use",
}

/** What one operation does, in the person's words: "Google Calendar: change your events". */
export function operationWords(operation: string): string {
  const found = commandIndex().methods.get(operation) ?? commandIndex().helpers.get(operation)
  if (found === undefined) return `Google Workspace: use ${operation}`
  const words = SERVICES[found.service]
  return `${serviceName(found.service)}: ${VERBS[found.category]} your ${words?.noun ?? "data"}`
}

/** A list in a sentence: "Gmail", "Gmail and Calendar", "Gmail, Calendar and Drive". */
export function listWords(values: readonly string[]): string {
  if (values.length <= 1) return values[0] ?? ""
  return `${values.slice(0, -1).join(", ")} and ${values.at(-1)}`
}
