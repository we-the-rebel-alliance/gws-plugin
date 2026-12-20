import { STATUS_SCHEMA } from "@we-the-rebel-alliance/plugin-contract/accounts"
import { PROBE_SCHEMA } from "@we-the-rebel-alliance/plugin-contract/events"
import type { JsonSchema } from "@we-the-rebel-alliance/plugin-contract/manifest"

const CATEGORIES = ["read", "write", "send", "share", "delete", "export"] as const
const COMMIT_CATEGORIES = ["write", "send", "share", "delete", "export"] as const

export const STATUS_OUTPUT = STATUS_SCHEMA
export const PROBE_OUTPUT = PROBE_SCHEMA

export const REQUEST_INPUT: JsonSchema = {
  type: "object",
  properties: {
    operation: {
      type: "string",
      minLength: 1,
      maxLength: 200,
      description: "A gwscli service command id from catalog, such as gmail.search_threads or drive.create_file.",
    },
    input: {
      type: "object",
      additionalProperties: true,
      description: "Flags for the gwscli command; call schema for the exact flag names and types.",
    },
    overwrite: {
      type: "boolean",
      description: "Export only: true replaces an existing destination file after the preview.",
    },
  },
  required: ["operation"],
  additionalProperties: false,
}

export const READ_INPUT = REQUEST_INPUT

export const READ_OUTPUT: JsonSchema = {
  type: "object",
  properties: {
    ok: { const: true },
    account: { type: "string", minLength: 1 },
    operation: { type: "string", minLength: 1 },
    service: { type: "string", minLength: 1 },
    data: { description: "Parsed JSON from gwscli, or its plain text output." },
    trust: { const: "untrusted" },
  },
  required: ["ok", "account", "operation", "service", "data", "trust"],
  additionalProperties: false,
}

export const CATALOG_INPUT: JsonSchema = {
  type: "object",
  properties: {
    query: { type: "string", maxLength: 200, description: "Words matched against operation ids and descriptions." },
    service: { type: "string", minLength: 1, description: "Limit to one service such as gmail, drive or calendar." },
    category: { type: "string", enum: [...CATEGORIES], description: "Limit to one operation class." },
    limit: { type: "integer", minimum: 1, maximum: 200, description: "Maximum entries; default 50." },
  },
  additionalProperties: false,
}

export const CATALOG_OUTPUT: JsonSchema = {
  type: "object",
  properties: {
    entries: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: { type: "string", minLength: 1 },
          service: { type: "string", minLength: 1 },
          tool: { type: "string", minLength: 1 },
          category: { type: "string", enum: [...CATEGORIES] },
          description: { type: "string" },
          flags: { type: "array", items: { type: "string" } },
          planTool: { type: "string" },
          commitTool: { type: "string" },
        },
        required: ["id", "service", "tool", "category", "description", "flags"],
        additionalProperties: false,
      },
    },
    total: { type: "integer", minimum: 0 },
    relaxed: { const: true },
  },
  required: ["entries", "total"],
  additionalProperties: false,
}

export const SCHEMA_INPUT: JsonSchema = {
  type: "object",
  properties: {
    operation: { type: "string", minLength: 1, maxLength: 200, description: "A gwscli command id from catalog." },
  },
  required: ["operation"],
  additionalProperties: false,
}

export const SCHEMA_OUTPUT: JsonSchema = {
  type: "object",
  properties: {
    ok: { const: true },
    account: { type: "string", minLength: 1 },
    operation: { type: "string", minLength: 1 },
    service: { type: "string", minLength: 1 },
    category: { type: "string", enum: [...CATEGORIES] },
    flags: {
      type: "array",
      items: {
        type: "object",
        properties: {
          name: { type: "string", minLength: 1 },
          type: { type: "string", minLength: 1 },
          required: { type: "boolean" },
        },
        required: ["name", "type"],
        additionalProperties: false,
      },
    },
    scopes: { type: "array", items: { type: "string" } },
    help: { type: "string" },
    outputSchema: { description: "Parsed gwscli --schema output, or its text." },
    trust: { const: "untrusted" },
  },
  required: ["ok", "account", "operation", "service", "category", "flags", "scopes", "help", "outputSchema", "trust"],
  additionalProperties: false,
}

export const PROBE_INPUT: JsonSchema = {
  type: "object",
  properties: {},
  additionalProperties: false,
}

const COMMIT_RESULT: JsonSchema = {
  type: "object",
  properties: {
    ok: { const: true },
    category: { type: "string", enum: [...COMMIT_CATEGORIES] },
    operation: { type: "string", minLength: 1 },
    service: { type: "string", minLength: 1 },
    result: { description: "Parsed gwscli output for the committed command." },
    trust: { const: "untrusted" },
    file: {
      type: "object",
      properties: {
        path: { type: "string", minLength: 1 },
        bytes: { type: "integer", minimum: 0 },
        sha256: { type: "string", minLength: 64, maxLength: 64 },
      },
      required: ["path", "bytes", "sha256"],
      additionalProperties: false,
    },
  },
  required: ["ok", "category", "operation", "service", "result", "trust"],
  additionalProperties: false,
}

export const COMMIT_OUTPUT = COMMIT_RESULT

export const PLAN_HANDLER_OUTPUT: JsonSchema = { type: "object", additionalProperties: true }

export const REVOKE_PLAN_OUTPUT: JsonSchema = {
  type: "object",
  properties: {
    method: { const: "commit_revoke" },
    output: {
      type: "object",
      properties: {
        account: { type: "string", minLength: 1 },
        revoked: { const: true },
      },
      required: ["account", "revoked"],
      additionalProperties: false,
    },
    changes: { type: "array", items: { type: "string", minLength: 1, maxLength: 500 } },
    cost: { type: "string" },
    trust: { const: "untrusted" },
  },
  required: ["method", "output", "changes", "cost", "trust"],
  additionalProperties: false,
}

export const REVOKE_OUTPUT: JsonSchema = {
  type: "object",
  properties: {
    ok: { const: true },
    account: { type: "string", minLength: 1 },
    revoked: { const: true },
    trust: { const: "untrusted" },
  },
  required: ["ok", "account", "revoked", "trust"],
  additionalProperties: false,
}

export const ACCOUNTS_LIST_OUTPUT: JsonSchema = {
  type: "object",
  properties: {
    accounts: {
      type: "array",
      items: {
        type: "object",
        properties: {
          account: { type: "string", minLength: 1 },
          email: { type: "string", minLength: 1 },
          name: { type: "string", minLength: 1 },
          scopes: { type: "array", items: { type: "string" } },
          active: { type: "boolean" },
        },
        required: ["account", "scopes", "active"],
        additionalProperties: false,
      },
    },
    trust: { const: "untrusted" },
  },
  required: ["accounts", "trust"],
  additionalProperties: false,
}

export const EMPTY_INPUT: JsonSchema = { type: "object", properties: {}, additionalProperties: false }

export { COMMIT_CATEGORIES }
