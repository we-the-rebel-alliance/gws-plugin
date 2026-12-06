import { commandIndex } from "./manifest.js"
import type { AccessLevel } from "./types.js"

/**
 * OAuth scopes: the one table of what each access level requests per
 * service, and the form lists these exact scopes before consent.
 *
 * Read-only requests only scopes that cannot change, send, share, or
 * delete, and every read the read set covers runs on it. Read and write
 * requests what the shipped methods need with a user's sign-in, permanent
 * delete included, so a granted write sign-in never blocks a method on a
 * scope in its set. Mail settings and sharing, calendar sharing, Drive apps
 * and other contacts are not in either set: they are ON_DEMAND_SCOPES, and
 * an account adds one to `scopes` only when a method needs it. Safety rests
 * on plan, ask, and commit, not on the grant.
 *
 * Calendar is the one service whose Read and write set is narrower than
 * the full scope, and it is deliberately so (deploy#352, ADR 0088,
 * gws-plugin#107): it requests `calendar.events`, the scope that lets a
 * person answer, change or add their own events, and never the full
 * `calendar` scope, which Artifacts' D987 case had to add because the
 * sign-in withheld it. Calendar's other writes (sharing, the calendar
 * list and the calendars themselves) are three of the ON_DEMAND_SCOPES: a
 * method that needs one refuses with the permission in the person's words
 * and the scope an account adds to `scopes` when it wants it.
 *
 * `test/scopes.test.ts` checks the table against the manifest: every read
 * method is covered by its service's read set (except WRITE_ACCESS_READS)
 * and every method that can run by its write set, except the methods an
 * ordinary sign-in cannot run (restricted.ts) and those whose every scope
 * is on demand. No set holds an app-only, delegation or on-demand scope.
 */

export const SCOPE_PREFIX = "https://www.googleapis.com/auth/"

/** Requested by every sign-in, so the signed-in identity is known. */
export const IDENTITY_SCOPES: readonly string[] = ["openid", `${SCOPE_PREFIX}userinfo.email`, `${SCOPE_PREFIX}userinfo.profile`]

/**
 * Scopes no sign-in asks for, with what each lets a method do in a person's
 * words. A method that needs one refuses with its sentence, and the account
 * adds the scope to `accounts.<alias>.scopes` and signs in again. They are
 * the Gmail settings and sharing scopes, Calendar's sharing, calendar list
 * and calendars scopes, Drive's apps scope and People's other-contacts scope:
 * no source or action the plugin ships calls their methods, so a sign-in for
 * those features never asks for them.
 *
 * Calendar's own three are the writes the narrower `calendar.events` write set
 * leaves out (gws-plugin#107): sharing (`calendar.acls`), the calendar list
 * (`calendar.calendarlist`) and the calendars themselves (`calendar.calendars`).
 * The full `calendar` scope would grant them, and it is deliberately never
 * requested (ADR 0088).
 */
export const ON_DEMAND_SCOPES: Readonly<Record<string, string>> = {
  [`${SCOPE_PREFIX}gmail.settings.basic`]: "Gmail settings, such as filters and vacation replies",
  [`${SCOPE_PREFIX}gmail.settings.sharing`]: "Gmail sharing, such as delegates and forwarding",
  [`${SCOPE_PREFIX}calendar.acls.readonly`]: "calendar sharing, so a method can see who a calendar is shared with",
  [`${SCOPE_PREFIX}calendar.acls`]: "calendar sharing, so a method can change who a calendar is shared with",
  [`${SCOPE_PREFIX}calendar.calendarlist`]: "the calendar list, so a method can add, change or remove a calendar from it",
  [`${SCOPE_PREFIX}calendar.calendars`]: "the calendars themselves, so a method can create, clear or delete one",
  [`${SCOPE_PREFIX}drive.apps.readonly`]: "Drive apps, so a method can list the apps connected to the account",
  [`${SCOPE_PREFIX}contacts.other.readonly`]: "other contacts, so a method can read the contacts Google collected",
}

interface ServiceScopes {
  /** Read-only access: no scope here can change, send, share, or delete. */
  readonly read: readonly string[]
  /** Read and write access: covers the service's reads too. */
  readonly write: readonly string[]
}

const DIRECT: Readonly<Record<string, { read: string[]; write: string[] }>> = {
  // Write adds permanent delete (only the full-mailbox scope allows it). Settings and sharing are on demand.
  gmail: { read: ["gmail.readonly"], write: ["gmail.modify", "https://mail.google.com/"] },
  // Apps are on demand; every other Drive method runs on one of these two.
  drive: { read: ["drive.readonly"], write: ["drive"] },
  // Read and write asks for the events scope, never the full calendar scope (gws-plugin#107, ADR 0088): a
  // person answers, changes and adds their own events, and Calendar's sharing, list and calendars are on demand.
  calendar: { read: ["calendar.readonly"], write: ["calendar.events", "calendar.readonly"] },
  docs: { read: ["documents.readonly"], write: ["documents"] },
  sheets: { read: ["spreadsheets.readonly"], write: ["spreadsheets"] },
  slides: { read: ["presentations.readonly"], write: ["presentations"] },
  tasks: { read: ["tasks.readonly"], write: ["tasks"] },
  // The organisation directory is a read-only scope, so both levels request it. Other contacts are on demand.
  people: { read: ["contacts.readonly", "directory.readonly"], write: ["contacts", "directory.readonly"] },
  chat: {
    read: [
      "chat.spaces.readonly",
      "chat.messages.readonly",
      "chat.memberships.readonly",
      "chat.customemojis.readonly",
      "chat.users.availability.readonly",
      "chat.users.readstate.readonly",
      "chat.users.sections.readonly",
    ],
    write: [
      "chat.spaces",
      "chat.messages",
      "chat.memberships",
      "chat.delete",
      "chat.customemojis",
      "chat.users.availability",
      "chat.users.readstate",
      "chat.users.sections",
      "chat.users.spacesettings",
    ],
  },
  classroom: {
    read: [
      "classroom.courses.readonly",
      "classroom.coursework.me.readonly",
      "classroom.announcements.readonly",
      "classroom.courseworkmaterials.readonly",
      "classroom.guardianlinks.students.readonly",
      "classroom.rosters.readonly",
      "classroom.topics.readonly",
    ],
    write: [
      "classroom.courses",
      "classroom.coursework.me",
      "classroom.announcements",
      "classroom.coursework.students",
      "classroom.courseworkmaterials",
      "classroom.guardianlinks.students",
      "classroom.rosters",
      "classroom.topics",
    ],
  },
  // Form responses have no write scope; write keeps reading them.
  forms: { read: ["forms.body.readonly", "forms.responses.readonly"], write: ["forms.body", "forms.responses.readonly", "drive.file"] },
  // meetings.space.created reaches only spaces this client created; write keeps reading the others.
  meet: { read: ["meetings.space.readonly"], write: ["meetings.space.created", "meetings.space.readonly"] },
  // Google grants Keep's scopes only through domain-wide delegation (restricted.ts), so neither level requests them.
  keep: { read: [], write: [] },
  // Reports are read-only at both levels.
  "admin-reports": {
    read: ["admin.reports.audit.readonly", "admin.reports.usage.readonly"],
    write: ["admin.reports.audit.readonly", "admin.reports.usage.readonly"],
  },
  // script.processes and script.metrics only view; deployments are never requested.
  script: { read: ["script.projects.readonly", "script.processes", "script.metrics"], write: ["script.projects", "script.processes", "script.metrics"] },
  // No Model Armor helper can run, and its only scope, cloud-platform, grants the whole Cloud project: neither level requests it.
  modelarmor: { read: [], write: [] },
}

/** Services whose operations call other services get the union of those services' sets. */
const COMPOSITE: Readonly<Record<string, readonly string[]>> = {
  events: ["chat", "drive", "meet"],
  workflow: ["gmail", "calendar", "tasks", "drive"],
}

function unique(values: Iterable<string>): string[] {
  return [...new Set(values)]
}

function expand(names: readonly string[]): string[] {
  return names.map((name) => (name.startsWith("https://") ? name : `${SCOPE_PREFIX}${name}`))
}

export const ACCESS_SCOPES: Readonly<Record<string, ServiceScopes>> = Object.fromEntries([
  ...Object.entries(DIRECT).map(([service, sets]) => [service, { read: expand(sets.read), write: expand(sets.write) }] as const),
  ...Object.entries(COMPOSITE).map(([service, parts]) => [
    service,
    {
      read: unique(parts.flatMap((part) => expand(DIRECT[part]!.read))),
      write: unique(parts.flatMap((part) => expand(DIRECT[part]!.write))),
    },
  ] as const),
])

/** Read methods the read set does not cover: they need a Read and write sign-in, or a scope the account adds. */
export const WRITE_ACCESS_READS: ReadonlySet<string> = new Set([
  "chat.users.spaces.spaceNotificationSetting.get",
  "drive.files.generateIds",
  "sheets.spreadsheets.developerMetadata.get",
  "sheets.spreadsheets.developerMetadata.search",
  "sheets.spreadsheets.getByDataFilter",
  "sheets.spreadsheets.values.batchGetByDataFilter",
])

/** A service's scope sets; a service outside the table requests nothing. */
export function serviceScopes(service: string): ServiceScopes {
  return ACCESS_SCOPES[service] ?? { read: [], write: [] }
}

/** Short scope names become scope URLs: `gmail.readonly` → `https://www.googleapis.com/auth/gmail.readonly`. */
export function scopeUrl(value: string): string {
  const scope = value.trim()
  if (scope === "openid" || /^https:\/\/\S+$/i.test(scope)) return scope
  if (/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(scope)) return `${SCOPE_PREFIX}${scope}`
  throw new Error(`'${value}' is not an OAuth scope; use a scope URL or a short name such as gmail.readonly`)
}

/** Scope URLs without the common prefix, for display: `gmail.readonly`. */
export function shortScope(scope: string): string {
  return scope.startsWith(SCOPE_PREFIX) ? scope.slice(SCOPE_PREFIX.length) : scope
}

/** A scope in the person's words, with its short name: `Gmail settings, such as filters and vacation replies (gmail.settings.basic)`. */
export function scopeNeed(scope: string): string {
  const what = ON_DEMAND_SCOPES[scope]
  return what ? `${what} (${shortScope(scope)})` : shortScope(scope)
}

/** One service's access under an account's `access` setting; services a map omits are read. */
export function accessFor(access: AccessLevel | Readonly<Record<string, AccessLevel>>, service: string): AccessLevel {
  return typeof access === "string" ? access : (access[service] ?? "read")
}

/** Google accepts at most this many scopes in one authorization request. */
export const MAX_SCOPES = 64

/**
 * The scopes one sign-in requests: each service's set for its access, the
 * account's extra scopes, and the identity scopes, without duplicates.
 */
export function requestedScopes(
  services: readonly string[],
  access: AccessLevel | Readonly<Record<string, AccessLevel>>,
  extra: readonly string[] = [],
): string[] {
  const scopes = unique([...services.flatMap((service) => serviceScopes(service)[accessFor(access, service)]), ...extra, ...IDENTITY_SCOPES])
  if (scopes.length > MAX_SCOPES) throw new Error(`a sign-in can request at most ${MAX_SCOPES} scopes; this one needs ${scopes.length}`)
  return scopes
}

/** The scopes a token response granted: Google's space-separated `scope` field. */
export function grantedScopes(value: unknown): string[] | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined
  return unique(value.trim().split(/\s+/))
}

/**
 * The scopes that let an operation run, any one of which is enough: a
 * method's manifest scopes, or for a helper its service's set for the
 * helper's category. Empty when nothing is known, so nothing is checked.
 */
export function acceptedScopes(operation: string): readonly string[] {
  const index = commandIndex()
  const method = index.methods.get(operation)
  if (method) return method.scopes
  const helper = index.helpers.get(operation)
  if (!helper) return []
  const sets = serviceScopes(helper.service)
  return helper.category === "read" ? unique([...sets.read, ...sets.write]) : sets.write
}

/** True when the grant includes one of the accepted scopes (or nothing is required). */
export function grants(accepted: readonly string[], granted: readonly string[]): boolean {
  return accepted.length === 0 || accepted.some((scope) => granted.includes(scope))
}
