/**
 * Parses gwscli's human-in-the-loop confirmation prompt from standard error and turns it into choices for the trusted
 * OpenCode session form. The CLI prints the prompt to stderr and waits for a choice identifier on stdin.
 */

export interface ApprovalChoice {
  readonly value: string
  readonly label: string
}

export interface ParsedApprovalPrompt {
  /** Plain text shown before the option list, with control characters removed. */
  readonly text: string
  readonly choices: readonly ApprovalChoice[]
}

const CHOICE_LABELS: Readonly<Record<string, string>> = {
  ALLOW_ONCE: "Allow once",
  DENY_ONCE: "Don't allow",
  ALLOW_TOOL_ALWAYS: "Always allow this tool",
  ALLOW_AUDIENCE_ALWAYS: "Always allow this audience",
  ALLOW_RESOURCE_ALWAYS: "Always allow this resource",
  ALLOW_OWNER_ALWAYS: "Always allow this owner",
}

function labelOf(value: string): string {
  if (CHOICE_LABELS[value]) return CHOICE_LABELS[value]!
  return value
    .toLowerCase()
    .split("_")
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ")
}

const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[ -/]*[@-~]`, "gu")

/** Remove ANSI colour and cursor sequences from gwscli stderr. */
export function stripAnsi(text: string): string {
  return text.replace(ANSI, "")
}

/** Remove non-printing control characters except newlines and tabs. */
export function clean(text: string): string {
  let out = ""
  for (const character of text.replace(/\r\n?/g, "\n")) {
    const code = character.codePointAt(0) ?? 0
    if ((code < 32 && code !== 10 && code !== 9) || code === 127) continue
    out += character
  }
  return out.trim().slice(0, 1500)
}

/**
 * The approval prompt in `buffer`, or undefined while the prompt is still incomplete. A complete prompt carries an
 * `(Options: ...)` line. Option identifiers are uppercase words; when the server prints labels only, the known labels
 * map back to identifiers.
 */
export function parseApprovalPrompt(buffer: string): ParsedApprovalPrompt | undefined {
  const optionsMatch = /\(Options:\s*([^)\n]*)\)\s*:?\s*(?:\n|$)/u.exec(buffer)
  if (optionsMatch === null) return undefined
  const optionText = optionsMatch[1] ?? ""
  const values: string[] = []
  for (const match of optionText.matchAll(/\b([A-Z][A-Z0-9_]{2,})\b/gu)) {
    const value = match[1]!
    if (!values.includes(value)) values.push(value)
  }
  if (values.length === 0) {
    for (const match of buffer.matchAll(/\(([A-Z][A-Z0-9_]{2,})\)/gu)) {
      const value = match[1]!
      if (!values.includes(value)) values.push(value)
    }
  }
  if (values.length === 0) {
    const lower = buffer.toLowerCase()
    if (lower.includes("allow once")) values.push("ALLOW_ONCE")
    if (lower.includes("always allow this tool")) values.push("ALLOW_TOOL_ALWAYS")
    if (lower.includes("always allow this audience")) values.push("ALLOW_AUDIENCE_ALWAYS")
    if (lower.includes("always allow this resource")) values.push("ALLOW_RESOURCE_ALWAYS")
    if (lower.includes("always allow this owner")) values.push("ALLOW_OWNER_ALWAYS")
    if (lower.includes("don't allow") || lower.includes("do not allow")) values.push("DENY_ONCE")
  }
  if (values.length === 0) values.push("ALLOW_ONCE", "DENY_ONCE")
  // Allow once first, refuse last; preserve any other server order.
  const ordered = [...values].sort((left, right) => {
    const rank = (value: string): number => (value === "ALLOW_ONCE" ? 0 : value === "DENY_ONCE" ? 2 : 1)
    return rank(left) - rank(right)
  })
  const beforeOptions = buffer.slice(0, optionsMatch.index).replace(/\n\s*approval_choice\s*$/u, "")
  return {
    text: clean(beforeOptions),
    choices: ordered.map((value) => ({ value, label: labelOf(value) })),
  }
}

/** A stable identifier for a parsed prompt, so an unchanged partial prompt is not handled twice. */
export function promptKey(prompt: ParsedApprovalPrompt): string {
  return `${prompt.choices.map((choice) => choice.value).join(",")}\0${prompt.text}`
}
