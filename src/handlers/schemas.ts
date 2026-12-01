import * as z from "zod"
import { STATUS_SCHEMA } from "@we-the-rebel-alliance/plugin-contract/accounts"
import { EVENTS_LIST_INPUT_SCHEMA, PAGE_SCHEMA, PROBE_SCHEMA } from "@we-the-rebel-alliance/plugin-contract/events"
import type { JsonSchema } from "@we-the-rebel-alliance/plugin-contract/manifest"
import { CatalogInput, CatalogOutput, ReadOutput, RequestInput, SchemaInput, SchemaOutput } from "../provider/domain/contract.js"
import { REPLY_TO_MAX } from "../provider/domain/mail.js"

/**
 * The handler table's schemas. Inputs omit `account`: the register adds the selector to every method declared
 * `accounts: "optional"`. The status, page and probe answers are the contract's own schemas, never a copy.
 */
function json(schema: z.ZodType): JsonSchema {
  const { $schema: _schema, ...rest } = z.toJSONSchema(schema, { io: "input", target: "draft-2020-12" }) as Record<string, unknown>
  return rest as JsonSchema
}


export const STATUS_OUTPUT = STATUS_SCHEMA
export const PAGE_OUTPUT = PAGE_SCHEMA
export const PROBE_OUTPUT = PROBE_SCHEMA

export const CATALOG_INPUT = json(CatalogInput)
export const CATALOG_OUTPUT = json(CatalogOutput)
export const SCHEMA_INPUT = json(SchemaInput.omit({ account: true }))
export const SCHEMA_OUTPUT = json(SchemaOutput)
export const READ_INPUT = json(RequestInput.omit({ account: true }))
export const READ_OUTPUT = json(ReadOutput)
export const PLAN_INPUT = json(RequestInput.omit({ account: true }))
export const EVENTS_INPUT = EVENTS_LIST_INPUT_SCHEMA
export const PROBE_INPUT: JsonSchema = {
  type: "object",
  properties: { source: { type: "string", description: "A declared source name: gmail, gmail-attention, calendar, calendar-today or image." } },
  additionalProperties: false,
}
export const CALENDAR_TODAY_INPUT: JsonSchema = {
  type: "object",
  properties: { source: { const: "calendar-today" } },
  additionalProperties: false,
}
export const GMAIL_ATTENTION_INPUT: JsonSchema = {
  type: "object",
  properties: { source: { const: "gmail-attention" } },
  additionalProperties: false,
}
export const IMAGES_READ_INPUT: JsonSchema = {
  type: "object",
  properties: {
    source: { const: "image" },
    url: { type: "string", minLength: 9, maxLength: 2048, description: "A Drive file link, or an address on Google's image servers that Google returned to the account." },
  },
  required: ["url"],
  additionalProperties: false,
}

const ENVELOPE: JsonSchema = {
  type: "object",
  required: ["data", "asOf", "trust"],
  properties: {
    data: { type: "object" },
    asOf: { type: "string" },
    cost: { type: "object" },
    trust: { const: "untrusted" },
  },
  additionalProperties: false,
}

export const SNAPSHOT_OUTPUT = ENVELOPE
export const PLAN_OUTPUT: JsonSchema = { type: "object", additionalProperties: true }

/** A commit takes only the planId its preview answered; the register, not the handler, checks it. */
export const COMMIT_INPUT: JsonSchema = {
  type: "object",
  properties: { planId: { type: "string", minLength: 1 } },
  required: ["planId"],
  additionalProperties: false,
}

/** `gws.mail.reply`'s input and output: one thread, the person's text, and the recipients the reply reaches. */
export const MAIL_REPLY_INPUT: JsonSchema = {
  type: "object",
  properties: {
    threadId: { type: "string", minLength: 1, maxLength: 128, description: "The Gmail thread id, as the attention feed item's id gives it." },
    body: { type: "string", minLength: 1, maxLength: 20_000, description: "The reply's plain text." },
  },
  required: ["threadId", "body"],
  additionalProperties: false,
}
export const MAIL_REPLY_OUTPUT: JsonSchema = {
  type: "object",
  properties: {
    threadId: { type: "string", minLength: 1, maxLength: 128 },
    subject: { type: "string", minLength: 1, maxLength: 200 },
    to: { type: "array", minItems: 1, maxItems: REPLY_TO_MAX, items: { type: "string", minLength: 3, maxLength: 320 } },
    body: { type: "string", minLength: 1, maxLength: 20_000 },
  },
  required: ["threadId", "subject", "to", "body"],
  additionalProperties: false,
}

/** `gws.mail.archive`'s input and output: one thread, and what the preview named before it left the inbox. */
export const MAIL_ARCHIVE_INPUT: JsonSchema = {
  type: "object",
  properties: {
    threadId: { type: "string", minLength: 1, maxLength: 128, description: "The Gmail thread id, as the attention feed item's id gives it." },
  },
  required: ["threadId"],
  additionalProperties: false,
}
export const MAIL_ARCHIVE_OUTPUT: JsonSchema = {
  type: "object",
  properties: {
    threadId: { type: "string", minLength: 1, maxLength: 128 },
    subject: { type: "string", minLength: 1, maxLength: 200 },
    from: { type: "string", minLength: 1, maxLength: 120 },
    url: { type: "string", minLength: 1, maxLength: 2048 },
  },
  required: ["threadId", "subject", "from", "url"],
  additionalProperties: false,
}

/** A commit's answer for an action: the answer the person saw inside `output`, and the contract's untrusted mark. */
export function actionCommitOutput(output: JsonSchema): JsonSchema {
  return {
    type: "object",
    properties: { output, trust: { const: "untrusted" } },
    required: ["output", "trust"],
    additionalProperties: false,
  }
}

const FileInfo = z.object({ path: z.string(), bytes: z.number(), sha256: z.string() })
export const COMMIT_OUTPUT = json(
  z.object({
    ok: z.literal(true),
    category: z.enum(["write", "send", "share", "delete", "export", "admin"]),
    operation: z.string(),
    result: z.unknown(),
    trust: z.literal("untrusted"),
    file: FileInfo.optional(),
    cleanupDegraded: z.boolean().optional(),
  }),
)
