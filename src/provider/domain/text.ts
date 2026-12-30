/**
 * Text fields as a schema counts them: one line, trimmed, and cut to the schema's maximum without splitting a
 * character or a surrogate pair. Snapshots and action outputs carry short, single-line text, so every field they build
 * goes through here.
 */

import { secretKinds } from "@we-the-rebel-alliance/plugin-contract/events"

/** A text field cut to `max` UTF-16 units (JavaScript's length, which a JSON Schema counts) without splitting a character, or undefined when it is not text or is blank. */
export function clip(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined
  const text = value.replace(/\s+/gu, " ").trim()
  if (text === "") return undefined
  if (text.length <= max) return text
  let kept = ""
  for (const char of text) {
    if (kept.length + char.length > max - 1) break
    kept += char
  }
  return `${kept}…`
}

/**
 * The secret kinds a value's text carries, by the contract's own screening; empty when it carries none. A value that is
 * not a string is skipped, so a provider's `unknown` field can be passed straight in.
 *
 * Screen the RAW text, never a field `clip` has cut: a secret that straddles a clip boundary becomes something shaped
 * like a placeholder (`token: abcdefghijklmnop…`), which the screening reads as documentation and lets through with the
 * secret's prefix.
 */
export function secretKindsOf(...values: readonly unknown[]): string[] {
  const text = values.filter((value): value is string => typeof value === "string" && value !== "").join("\n")
  return text === "" ? [] : secretKinds(text)
}

/** The most sentences a preview shows, and the most characters each takes: the contract's own bounds. */
export const MAX_CHANGES = 20
export const CHANGE_MAX = 500
/** The most parties a preview names, and the most characters each id takes. */
export const MAX_REACHES = 20
export const REACH_ID_MAX = 320

/** One preview sentence inside the contract's bound, or undefined when it is blank. */
export function changeOf(value: string): string | undefined {
  return clip(value, CHANGE_MAX)
}

/** The reaches inside the contract's bounds: at most 20 ids, each at most 320 characters, without repeats. */
export function reachesOf(...groups: readonly { id: string }[][]): { id: string }[] {
  const seen = new Set<string>()
  const kept: { id: string }[] = []
  for (const party of groups.flat()) {
    const id = clip(party.id, REACH_ID_MAX)
    if (id === undefined || seen.has(id)) continue
    seen.add(id)
    kept.push({ id })
    if (kept.length >= MAX_REACHES) break
  }
  return kept
}

/** A real mailbox parsed from a header or flag: its address and optional display name. */
interface Mailbox {
  readonly address: string
  readonly name?: string
}

/** The mailboxes in one header or flag, and whether any part of the value was not a real mailbox. */
interface MailboxParse {
  readonly mailboxes: readonly Mailbox[]
  readonly unresolved: boolean
}

const ATEXT_CHAR = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]$/u
const DISPLAY_CHAR = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~.-]$/u
const DOMAIN_LABEL = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/u

/** One quoted string at `start`, or undefined when it is unterminated or crosses a line. */
function parseQuoted(text: string, start: number): { end: number; value: string } | undefined {
  if (text[start] !== '"') return undefined
  let value = ""
  for (let index = start + 1; index < text.length; index += 1) {
    const char = text[index]
    if (char === "\\") {
      if (index + 1 >= text.length) return undefined
      const escaped = text[index + 1]!
      if (escaped === "\r" || escaped === "\n") return undefined
      value += escaped
      index += 1
    } else if (char === '"') {
      return { end: index + 1, value }
    } else if (char === "\r" || char === "\n") {
      return undefined
    } else {
      value += char
    }
  }
  return undefined
}

/** Split a mailbox list on commas outside quotes; fail closed on comments, empty items and unbalanced quotes. */
function splitMailboxList(value: string): { ok: true; parts: string[] } | { ok: false } {
  const text = String(value ?? "")
  if (text.trim() === "") return { ok: false }
  const parts: string[] = []
  let start = 0
  let inQuote = false
  let escaped = false
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]
    if (escaped) {
      escaped = false
      continue
    }
    if (inQuote) {
      if (char === "\\") {
        escaped = true
        continue
      }
      if (char === '"') inQuote = false
      else if (char === "\r" || char === "\n") return { ok: false }
      continue
    }
    if (char === '"') {
      inQuote = true
      continue
    }
    if (char === "(" || char === ")") return { ok: false }
    if (char === ",") {
      parts.push(text.slice(start, index))
      start = index + 1
    }
  }
  if (inQuote || escaped) return { ok: false }
  parts.push(text.slice(start))
  if (parts.some((part) => part.trim() === "")) return { ok: false }
  return { ok: true, parts }
}

/** One addr-spec: a quoted or dot-atom local part preserved exactly, and a valid lower-case domain. */
function parseAddrSpec(value: string): string | undefined {
  const text = String(value ?? "").trim()
  if (text === "") return undefined
  let inQuote = false
  let escaped = false
  let at = -1
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]
    if (escaped) {
      escaped = false
      continue
    }
    if (inQuote) {
      if (char === "\\") {
        escaped = true
        continue
      }
      if (char === '"') inQuote = false
      continue
    }
    if (char === '"') {
      inQuote = true
      continue
    }
    if (char === "@") {
      if (at >= 0) return undefined
      at = index
    }
  }
  if (inQuote || escaped || at <= 0 || at >= text.length - 1) return undefined
  const local = text.slice(0, at)
  const domain = text.slice(at + 1)
  if (local.startsWith('"')) {
    const quoted = parseQuoted(local, 0)
    if (!quoted || quoted.end !== local.length) return undefined
  } else {
    const atoms = local.split(".")
    if (atoms.some((atom) => atom.length === 0)) return undefined
    for (const atom of atoms) {
      for (const char of atom) if (!ATEXT_CHAR.test(char)) return undefined
    }
  }
  const labels = domain.split(".")
  if (labels.length === 0 || labels.some((label) => !DOMAIN_LABEL.test(label))) return undefined
  return `${local}@${domain.toLowerCase()}`
}

function validDisplay(display: string): boolean {
  const text = display.trim()
  if (text === "") return true
  if (text.startsWith('"')) {
    const quoted = parseQuoted(text, 0)
    return Boolean(quoted && text.slice(quoted.end).trim() === "")
  }
  const tokens = text.split(/\s+/u)
  return tokens.every((token) => token.length > 0 && [...token].every((char) => DISPLAY_CHAR.test(char)))
}

function displayNameFor(raw: string): string | undefined {
  const text = raw.trim()
  if (text === "") return undefined
  if (text.startsWith('"')) return parseQuoted(text, 0)?.value.trim() || undefined
  return text
}

/** One mailbox part: an angle address wins over any address-shaped text in its display name. */
function parseMailboxPart(part: string): Mailbox | undefined {
  const text = part.trim()
  if (text === "") return undefined
  let inQuote = false
  let escaped = false
  let open = -1
  let close = -1
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]
    if (escaped) {
      escaped = false
      continue
    }
    if (inQuote) {
      if (char === "\\") {
        escaped = true
        continue
      }
      if (char === '"') inQuote = false
      continue
    }
    if (char === '"') {
      inQuote = true
      continue
    }
    if (char === "<") {
      if (open >= 0) return undefined
      open = index
    } else if (char === ">") {
      if (open < 0 || close >= 0) return undefined
      close = index
    }
  }
  if (inQuote || escaped) return undefined
  if (open >= 0) {
    if (close < open || text.slice(close + 1).trim() !== "") return undefined
    if (!validDisplay(text.slice(0, open).trim())) return undefined
    const address = parseAddrSpec(text.slice(open + 1, close))
    if (address === undefined) return undefined
    const name = displayNameFor(text.slice(0, open))
    return { address, ...(name === undefined ? {} : { name }) }
  }
  if (close >= 0) return undefined
  const address = parseAddrSpec(text)
  return address === undefined ? undefined : { address }
}

function parseMailboxString(value: string): MailboxParse {
  const split = splitMailboxList(value)
  if (!split.ok) return { mailboxes: [], unresolved: true }
  const mailboxes: Mailbox[] = []
  for (const part of split.parts) {
    const mailbox = parseMailboxPart(part)
    if (mailbox === undefined) return { mailboxes: [], unresolved: true }
    mailboxes.push(mailbox)
  }
  return { mailboxes, unresolved: false }
}

function parseMailboxValue(value: unknown): MailboxParse {
  if (value === undefined || value === null) return { mailboxes: [], unresolved: false }
  if (typeof value === "string") return parseMailboxString(value)
  if (Array.isArray(value)) {
    const mailboxes: Mailbox[] = []
    for (const item of value) {
      if (item === undefined || item === null) continue
      const parsed = parseMailboxValue(item)
      if (parsed.unresolved) return { mailboxes: [], unresolved: true }
      mailboxes.push(...parsed.mailboxes)
    }
    return { mailboxes, unresolved: false }
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>
    const text = record["email"] ?? record["emailAddress"]
    if (typeof text !== "string") return { mailboxes: [], unresolved: true }
    return parseMailboxString(text)
  }
  return { mailboxes: [], unresolved: true }
}

/** The real mailboxes in a header or flag value; any unsupported or ambiguous mailbox invalidates the list. */
export function parseMailboxes(value: unknown): MailboxParse {
  return parseMailboxValue(value)
}

/**
 * The one email address in a header or flag, preserving the exact local part and lower-case domain, when it has no
 * whitespace inside it: an `actor.id` is `mailto:<address>` and the contract requires a scheme-qualified id with no
 * spaces after the colon.
 */
export function sharedEmail(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const address = parseMailboxes(value).mailboxes[0]?.address
  return address === undefined || /\s/u.test(address) ? undefined : address
}

/** A record, or an empty one: the shape every gwscli answer is read through. */
export function recordOf(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

/** The records of a value that is a list, and nothing for anything else. */
export function recordsOf(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.map(recordOf) : []
}

/** The non-empty strings of a value that is a string or a list. */
export function stringsOf(value: unknown): string[] {
  if (typeof value === "string") return value === "" ? [] : [value]
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string" && item !== "")
  return []
}

/** True when `value` contains an ASCII control character (including CR, LF, NUL, DEL). */
export function hasControlChar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

/** True when a `to` flag names at least one non-empty recipient value. */
export function hasRecipientValue(value: unknown): boolean {
  if (typeof value === "string") return value.trim() !== ""
  if (Array.isArray(value)) return value.some((item) => typeof item === "string" && item.trim() !== "")
  return false
}

const PREVIEW_TEXT_MAX = 600
const PREVIEW_HEAD_CHARS = 300
const PREVIEW_TAIL_CHARS = 300
const PREVIEW_LINE_CHARS = 420

/** Disclose a text field inside the contract's per-line bound, keeping start and end when over 600 characters. */
export function textPreviewLines(label: string, value: unknown, note = "full text in output"): string[] {
  if (typeof value !== "string" || value === "") return []
  const total = value.length
  if (total > PREVIEW_TEXT_MAX) {
    const omitted = total - PREVIEW_HEAD_CHARS - PREVIEW_TAIL_CHARS
    return [
      `${label} (${total} chars, ${omitted} omitted; ${note}): ${value.slice(0, PREVIEW_HEAD_CHARS)}`,
      `${label} (end): …${value.slice(total - PREVIEW_TAIL_CHARS)}`,
    ]
  }
  const header = `${label} (${total} chars): `
  if (total <= PREVIEW_LINE_CHARS) return [`${header}${value}`]
  return [`${header}${value.slice(0, PREVIEW_LINE_CHARS)}`, `${label} (cont.): ${value.slice(PREVIEW_LINE_CHARS)}`]
}

/** Separate `To:`, `Cc:` and `Bcc:` summary lines for mail previews, keeping start and end when over `CHANGE_MAX`. */
export function recipientGroupLines(input: Readonly<Record<string, unknown>>): string[] {
  const lines: string[] = []
  for (const [key, label] of [
    ["to", "To"],
    ["cc", "Cc"],
    ["bcc", "Bcc"],
  ] as const) {
    const value = input[key]
    if (value === undefined || value === null) continue
    const parsed = parseMailboxes(value)
    const addrs = parsed.mailboxes.map((mailbox) => mailbox.address)
    if (addrs.length > 0) {
      const joined = addrs.join(", ")
      const line = `${label}: ${joined}`
      if (line.length <= CHANGE_MAX) {
        lines.push(line)
      } else {
        const prefix = `${label} (${addrs.length}): `
        const format = (head: readonly string[], tail: readonly string[], omitted: number): string =>
          `${prefix}${[...(head.length > 0 ? [head.join(", ")] : []), ...(omitted > 0 ? [`… (${omitted} more)`] : []), ...(tail.length > 0 ? [tail.join(", ")] : [])].join(", ")}`
        const head: string[] = []
        const tail: string[] = []
        let left = 0
        let right = addrs.length - 1
        while (left <= right) {
          const takeHead = head.length <= tail.length
          const nextHead = takeHead ? [...head, addrs[left]!] : head
          const nextTail = takeHead ? tail : [addrs[right]!, ...tail]
          const nextOmitted = right - left
          if (format(nextHead, nextTail, nextOmitted).length > CHANGE_MAX) break
          if (takeHead) {
            head.push(addrs[left]!)
            left += 1
          } else {
            tail.unshift(addrs[right]!)
            right -= 1
          }
        }
        const omitted = right - left + 1
        if (head.length > 0 && (tail.length > 0 || omitted === 0)) {
          lines.push(format(head, tail, omitted))
        } else {
          const sep = `… (${addrs.length} total)…`
          const budget = Math.max(2, CHANGE_MAX - prefix.length - sep.length)
          const first = addrs[0]!
          const last = addrs[addrs.length - 1]!
          const half = Math.floor(budget / 2)
          const [start, end] =
            first.length + last.length <= budget
              ? [first, last]
              : first.length <= half
                ? [first, last.slice(-(budget - first.length))]
                : last.length <= half
                  ? [first.slice(0, budget - last.length), last]
                  : [first.slice(0, half), last.slice(-(budget - half))]
          lines.push(`${prefix}${start}${sep}${end}`)
        }
      }
    }
  }
  return lines
}

/** Mail recipients with `cc` and `bcc` labeled separately from `to`. */
export function labeledMailReaches(input: Readonly<Record<string, unknown>>): { id: string; label?: string }[] {
  const out: { id: string; label?: string }[] = []
  for (const [key, label] of [
    ["to", undefined],
    ["cc", "cc"],
    ["bcc", "bcc"],
  ] as const) {
    const value = input[key]
    if (value === undefined || value === null) continue
    const parsed = parseMailboxes(value)
    for (const mailbox of parsed.mailboxes) {
      out.push(label === undefined ? { id: mailbox.address } : { id: mailbox.address, label })
    }
  }
  return out
}

function driveRoleVerb(role: string): string {
  if (role === "writer") return "edit"
  if (role === "commenter") return "comment on"
  if (role === "reader") return "view"
  return `access as ${role || "unspecified"}`
}

/** Human-readable description and `reaches` entries for a Drive share operation. */
export function driveShareDescription(input: Readonly<Record<string, unknown>>): {
  summary: string
  reaches: { id: string; label?: string }[]
} {
  const fileId = String(input["fileId"] ?? "")
  const role = String(input["role"] ?? "")
  const permission = typeof input["permissionId"] === "string" ? input["permissionId"].replaceAll('"', "") : ""
  const chatSpaceId = typeof input["chatSpaceId"] === "string" ? input["chatSpaceId"].trim() : ""
  const email = input["emailAddress"]
  const reaches: { id: string; label?: string }[] = []
  if (email !== undefined && email !== null && String(email).trim() !== "") {
    for (const mailbox of parseMailboxes(email).mailboxes) reaches.push({ id: mailbox.address })
  }
  if (chatSpaceId !== "") reaches.push({ id: chatSpaceId, label: "Chat space" })
  if (permission === "anyoneWithLink") {
    reaches.unshift({ id: "anyone with the link" })
    const extra = chatSpaceId !== "" ? ` (also Chat space ${chatSpaceId})` : ""
    return { summary: `Anyone with the link can ${driveRoleVerb(role)} the Drive file ${fileId}${extra}.`, reaches }
  }
  if (chatSpaceId !== "") {
    return { summary: `Share the Drive file ${fileId} with Chat space ${chatSpaceId} as ${role}.`, reaches }
  }
  if (reaches.length > 0) {
    return { summary: `Share the Drive file ${fileId} with ${reaches.map((entry) => entry.id).join(", ")} as ${role}.`, reaches }
  }
  if (permission !== "") {
    return { summary: `Share the Drive file ${fileId} with permission ${permission} as ${role}.`, reaches }
  }
  return { summary: `Share the Drive file ${fileId} as ${role}.`, reaches }
}

function summarizeDocsRequest(raw: unknown): string {
  let req: unknown = raw
  if (typeof raw === "string") {
    try {
      req = JSON.parse(raw)
    } catch {
      return clip(raw, 240) ?? "unreadable request"
    }
  }
  const obj = recordOf(req)
  if (obj["deleteContentRange"] !== undefined) {
    const del = recordOf(obj["deleteContentRange"])
    const range = recordOf(del["range"])
    const start = range["startIndex"]
    const end = range["endIndex"]
    const seg = typeof range["segmentId"] === "string" ? ` in ${range["segmentId"]}` : ""
    return `deleteContentRange ${String(start ?? "?")}..${String(end ?? "?")}${seg}`
  }
  if (obj["insertText"] !== undefined) {
    const ins = recordOf(obj["insertText"])
    const text = typeof ins["text"] === "string" ? ins["text"] : ""
    const loc = ins["location"] !== undefined ? `index ${String(recordOf(ins["location"])["index"] ?? "?")}` : ins["endOfSegmentLocation"] !== undefined ? "end of segment" : "unknown location"
    return `insertText "${clip(text, 120) ?? ""}" (${text.length} chars) at ${loc}`
  }
  if (obj["replaceAllText"] !== undefined) {
    const rep = recordOf(obj["replaceAllText"])
    const find = typeof recordOf(rep["containsText"])["text"] === "string" ? String(recordOf(rep["containsText"])["text"]) : ""
    const withText = typeof rep["replaceText"] === "string" ? rep["replaceText"] : ""
    return `replaceAllText "${clip(find, 80) ?? ""}" with "${clip(withText, 80) ?? ""}"`
  }
  const keys = Object.keys(obj)
  if (keys.length === 0) return clip(JSON.stringify(req), 240) ?? "empty request"
  return `${keys.join(", ")}: ${clip(JSON.stringify(req), 240) ?? ""}`
}

/** Concrete per-request change summaries for a Google Docs batchUpdate call. */
export function docsUpdateDetails(requests: unknown): string[] {
  const list = Array.isArray(requests) ? requests : typeof requests === "string" ? [requests] : []
  if (list.length === 0) return []
  const maxShown = 6
  const lines = list.slice(0, maxShown).map((item, index) => `Change ${index + 1}: ${summarizeDocsRequest(item)}`)
  if (list.length > maxShown) lines.push(`(${list.length - maxShown} more request(s) not shown here.)`)
  return lines
}

/** Concrete per-request change summaries for a Google Slides presentations.batchUpdate call. */
export function slidesUpdateDetails(requests: unknown): string[] {
  const list = Array.isArray(requests) ? requests : typeof requests === "string" ? [requests] : []
  if (list.length === 0) return []
  const maxShown = 6
  const lines = list.slice(0, maxShown).map((item, index) => `Change ${index + 1}: ${summarizeDocsRequest(item)}`)
  if (list.length > maxShown) lines.push(`(${list.length - maxShown} more request(s) not shown here.)`)
  return lines
}
