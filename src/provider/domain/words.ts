import { commandOf } from "../catalogue.js"
import type { Category } from "./types.js"

/**
 * Person-facing words for a service and an operation. The sign-in and status name services the way people know them.
 */

interface ServiceWords {
  name: string
  noun: string
}

const SERVICES: Readonly<Record<string, ServiceWords>> = {
  calendar: { name: "Google Calendar", noun: "events" },
  chat: { name: "Google Chat", noun: "messages" },
  docs: { name: "Google Docs", noun: "documents" },
  drive: { name: "Google Drive", noun: "files" },
  gmail: { name: "Gmail", noun: "mail" },
  people: { name: "Google Contacts", noun: "contacts" },
  sheets: { name: "Google Sheets", noun: "spreadsheets" },
  slides: { name: "Google Slides", noun: "presentations" },
  tasks: { name: "Google Tasks", noun: "tasks" },
}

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
}

/** What one operation does, in the person's words: "Google Calendar: change your events". */
export function operationWords(operation: string): string {
  const found = commandOf(operation)
  if (found === undefined) return `Google Workspace: use ${operation}`
  const words = SERVICES[found.service]
  const category = found.category === "export" ? "export" : (found.category as Category)
  return `${serviceName(found.service)}: ${VERBS[category]} your ${words?.noun ?? "data"}`
}

/** A list in a sentence: "Gmail", "Gmail and Calendar", "Gmail, Calendar and Drive". */
export function listWords(values: readonly string[]): string {
  if (values.length <= 1) return values[0] ?? ""
  return `${values.slice(0, -1).join(", ")} and ${values.at(-1)}`
}
