import { isAbsolute, relative as relativePath, resolve } from "node:path"
import { hasRecipientValue, parseMailboxes } from "./domain/text.js"
import type { AccountProfile, Category, PluginConfig, PolicyRule } from "./domain/types.js"
import { GwsError } from "./errors.js"

const LOCAL_READ_FLAGS = new Set(["filePath", "attachments", "addedAttachments"])
const LOCAL_WRITE_FLAGS = new Set(["destinationPath"])
const RECIPIENT_FLAGS = new Set([
  "to",
  "cc",
  "bcc",
  "attendeeEmails",
  "addedAttendeeEmails",
  "attendees",
  "addedAttendees",
  "removedAttendeeEmails",
  "memberEmail",
  "groupEmail",
  "members",
])

interface RecipientInfo {
  readonly known: string[]
  readonly public: boolean
  readonly unknown?: string
}

function stringsOf(value: unknown): string[] {
  if (typeof value === "string") return [value]
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string")
  return []
}

/** Pull recipient email addresses out of known recipient flags; note public link sharing and unknown recipients. */
export function extractRecipients(operation: string, input: Readonly<Record<string, unknown>>): RecipientInfo {
  const known: string[] = []
  let publicShare = false
  const unknown: string[] = []
  const noteUnknown = (reason: string) => {
    if (!unknown.includes(reason)) unknown.push(reason)
  }
  const collect = (key: string, value: unknown, requireMailbox: boolean) => {
    const parsed = parseMailboxes(value)
    for (const mailbox of parsed.mailboxes) known.push(mailbox.address)
    const emptyList = Array.isArray(value) && value.length === 0
    if (parsed.unresolved || (requireMailbox && parsed.mailboxes.length === 0 && !emptyList)) {
      noteUnknown(`flag '${key}' names a recipient that is not an email address`)
    }
  }
  for (const [key, value] of Object.entries(input)) {
    if (RECIPIENT_FLAGS.has(key) && value !== undefined) collect(key, value, true)
  }
  if (operation === "drive.share_file") {
    if (input["emailAddress"] !== undefined) {
      const parsed = parseMailboxes(input["emailAddress"])
      for (const mailbox of parsed.mailboxes) known.push(mailbox.address)
      if (parsed.unresolved || parsed.mailboxes.length !== 1) noteUnknown("the emailAddress flag is not an email address")
    }
    const permission = typeof input["permissionId"] === "string" ? input["permissionId"].replaceAll('"', "") : undefined
    if (permission === "anyoneWithLink") publicShare = true
    else if (permission !== undefined && permission !== "") noteUnknown("the permissionId flag does not name an email recipient")
    if (typeof input["chatSpaceId"] === "string" && input["chatSpaceId"] !== "") noteUnknown("sharing with a Chat space does not name an email recipient")
    if (known.length === 0 && !publicShare && unknown.length === 0) noteUnknown("sharing names no email recipient or public link")
  }
  if (operation === "drive.request_access") noteUnknown("request_access notifies the file owner, whom the request does not name")
  if (operation === "calendar.respond_to_event") noteUnknown("responding to an event notifies the organiser, whom the input does not name")
  if (operation === "chat.send_message" || operation === "chat.add_reaction") noteUnknown("Chat recipients are a conversation or message id, not an email address")
  if (operation === "chat.add_membership" && known.length === 0 && unknown.length === 0) noteUnknown("the Chat membership names no member email")
  if (operation === "chat.remove_membership" && typeof input["memberId"] === "string" && input["memberId"] !== "" && known.length === 0) {
    noteUnknown("the memberId flag does not name an email recipient")
  }
  if (operation === "gmail.send_message" && typeof input["draftId"] === "string" && input["draftId"] !== "") {
    noteUnknown("the draft names recipients the input does not carry")
  }
  if (operation === "gmail.reply" && !hasRecipientValue(input["to"])) {
    noteUnknown("reply without 'to' sends to the original sender, whom the input does not name")
  }
  if ((operation === "gmail.send_message" || operation === "gmail.reply" || operation === "gmail.forward") && known.length === 0) {
    if (typeof input["draftId"] === "string" || typeof input["messageId"] === "string") noteUnknown("the draft or original message names recipients the input does not carry")
  }
  if (operation === "gmail.reply" && input["replyAll"] === true) noteUnknown("reply-all reaches participants the input does not name")
  if (operation === "drive.add_comment_reply") noteUnknown("the comment's audience is not named in the input")
  return { known: [...new Set(known)], public: publicShare, ...(unknown.length === 0 ? {} : { unknown: unknown.join("; ") }) }
}

export function localPaths(input: Readonly<Record<string, unknown>>): { read: string[]; write: string[] } {
  const read: string[] = []
  const write: string[] = []
  for (const [key, value] of Object.entries(input)) {
    if (LOCAL_READ_FLAGS.has(key)) read.push(...stringsOf(value))
    if (LOCAL_WRITE_FLAGS.has(key)) write.push(...stringsOf(value))
  }
  return { read, write }
}

function under(root: string, candidate: string): boolean {
  const rel = relativePath(resolve(root), resolve(candidate))
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))
}

function domainOf(email: string): string {
  const at = email.lastIndexOf("@")
  return at === -1 ? "" : email.slice(at + 1).toLowerCase()
}

/** Keep the exact local part and normalise only the domain case. */
function preserveLocal(email: string): string {
  const at = email.lastIndexOf("@")
  return at <= 0 ? email : `${email.slice(0, at)}@${email.slice(at + 1).toLowerCase()}`
}

interface PolicyInput {
  readonly account: string
  readonly profile: AccountProfile
  readonly service: string
  readonly category: Category
  readonly operation: string
  readonly input: Readonly<Record<string, unknown>>
}

function references(rule: PolicyRule): boolean {
  return (
    rule.allowedRecipientDomains !== undefined ||
    rule.allowedRecipients !== undefined ||
    rule.deniedRecipientDomains !== undefined ||
    rule.allowExternalRecipients !== undefined ||
    rule.allowPublicSharing !== undefined ||
    rule.allowedReadRoots !== undefined ||
    rule.allowedWriteRoots !== undefined
  )
}

function selected(rule: PolicyRule, call: PolicyInput): boolean {
  if (rule.accounts !== undefined && !rule.accounts.includes(call.account)) return false
  if (rule.operations !== undefined && !rule.operations.includes(call.operation)) return false
  if (rule.services !== undefined && !rule.services.includes(call.service)) return false
  if (rule.categories !== undefined && !rule.categories.includes(call.category)) return false
  return true
}

function recipientRule(rule: PolicyRule): boolean {
  return (
    rule.allowedRecipientDomains !== undefined ||
    rule.allowedRecipients !== undefined ||
    rule.deniedRecipientDomains !== undefined ||
    rule.allowExternalRecipients !== undefined ||
    rule.allowPublicSharing !== undefined
  )
}

interface PolicyOutcome {
  readonly effect: "allow" | "deny"
  readonly code?: string
  readonly violations: string[]
  readonly next?: string
}

/**
 * Deny-only policy. A rule with only selectors denies matching calls; a rule with recipient or path constraints denies
 * only calls that break those constraints. No rule can widen access.
 */
export function evaluatePolicy(config: PluginConfig, call: PolicyInput): PolicyOutcome {
  const violations: string[] = []
  let code: string | undefined
  let next: string | undefined
  const recipients = extractRecipients(call.operation, call.input)
  const paths = localPaths(call.input)

  for (const rule of config.policy.rules) {
    if (!selected(rule, call)) continue
    if (!references(rule)) {
      violations.push(`rule ${rule.id} denies this operation`)
      continue
    }
    const constrained = recipientRule(rule)
    if (constrained && (call.category === "send" || call.category === "share")) {
      if (rule.allowPublicSharing === false && recipients!.public) {
        violations.push(`rule ${rule.id} forbids public link sharing`)
      }
      const hasRecipientConstraint =
        rule.allowedRecipients !== undefined ||
        rule.allowedRecipientDomains !== undefined ||
        rule.deniedRecipientDomains !== undefined ||
        rule.allowExternalRecipients === false
      if (hasRecipientConstraint) {
        if (recipients!.unknown !== undefined) {
          violations.push(`recipients are unknown: ${recipients!.unknown}`)
          code ??= "RECIPIENTS_UNKNOWN"
          next ??= "Name every recipient exactly in the request flags (to, cc, bcc, attendeeEmails, memberEmail or emailAddress), or tell the user the policy rule refuses this operation."
        }
        if (rule.allowedRecipients !== undefined) {
          const allowed = new Set(rule.allowedRecipients.map((item) => preserveLocal(item)))
          const bad = recipients!.known.filter((email) => !allowed.has(email))
          if (bad.length > 0) violations.push(`rule ${rule.id} limits recipients to ${[...allowed].join(", ")}`)
        }
        if (rule.allowedRecipientDomains !== undefined) {
          const allowed = new Set(rule.allowedRecipientDomains.map((item) => item.toLowerCase()))
          const bad = recipients!.known.filter((email) => !allowed.has(domainOf(email)))
          if (bad.length > 0) violations.push(`rule ${rule.id} limits recipients to domains ${[...allowed].join(", ")}`)
        }
        if (rule.deniedRecipientDomains !== undefined) {
          const denied = new Set(rule.deniedRecipientDomains.map((item) => item.toLowerCase()))
          if (recipients!.known.some((email) => denied.has(domainOf(email)))) violations.push(`rule ${rule.id} denies recipients in ${[...denied].join(", ")}`)
        }
        if (rule.allowExternalRecipients === false) {
          const domains = call.profile.domains
          if (recipients!.public) {
            violations.push(`rule ${rule.id} forbids public link sharing under the external-recipient restriction`)
          } else if (domains === undefined || domains.length === 0) {
            violations.push(`rule ${rule.id} forbids external recipients and account '${call.account}' names no domains`)
            code ??= "ACCOUNT_DOMAIN_UNKNOWN"
            next ??= `Ask the user to set accounts.${call.account}.domains to the account's email domains, then retry.`
          } else {
            const own = new Set(domains.map((item) => item.toLowerCase()))
            const external = recipients!.known.filter((email) => !own.has(domainOf(email)))
            if (external.length > 0) violations.push(`rule ${rule.id} forbids external recipients (${external.length})`)
          }
        }
      }
    }

    const readRoots = rule.allowedReadRoots
    if (readRoots !== undefined && paths.read.some((path) => !readRoots.some((root) => under(root, path)))) {
      violations.push(`rule ${rule.id} limits read paths`)
    }
    const writeRoots = rule.allowedWriteRoots
    if (writeRoots !== undefined && paths.write.some((path) => !writeRoots.some((root) => under(root, path)))) {
      violations.push(`rule ${rule.id} limits write paths`)
    }
  }

  // Global file access needs an explicit allowed root.
  if (paths.read.length > 0 && config.execution.allowedReadRoots.length === 0) {
    violations.push("no read roots are configured for local files")
    code ??= "POLICY_DENIED"
    next ??= 'Set execution.allowedReadRoots to the directories whose files may be attached or uploaded, then retry.'
  } else if (paths.read.some((path) => !config.execution.allowedReadRoots.some((root) => isAbsolute(path) && under(root, path)))) {
    violations.push("a local input file is outside execution.allowedReadRoots")
    code ??= "POLICY_DENIED"
    next ??= "Use an absolute file path inside execution.allowedReadRoots, or ask the user to allow its directory."
  }
  if (paths.write.length > 0 && config.execution.allowedWriteRoots.length === 0) {
    violations.push("no write roots are configured for local downloads")
    code ??= "POLICY_DENIED"
    next ??= 'Set execution.allowedWriteRoots to the directories downloads may write, then retry.'
  } else if (paths.write.some((path) => !config.execution.allowedWriteRoots.some((root) => isAbsolute(path) && under(root, path)))) {
    violations.push("a download destination is outside execution.allowedWriteRoots")
    code ??= "POLICY_DENIED"
    next ??= "Use an absolute destination path inside execution.allowedWriteRoots, or ask the user to allow its directory."
  }

  return violations.length === 0 ? { effect: "allow", violations: [] } : { effect: "deny", violations, ...(code === undefined ? {} : { code }), ...(next === undefined ? {} : { next }) }
}

export function policyError(outcome: PolicyOutcome): GwsError {
  const detail = outcome.violations.join("; ")
  return new GwsError(outcome.code ?? "POLICY_DENIED", detail, {
    ...(outcome.next === undefined ? {} : { next: outcome.next }),
  })
}
