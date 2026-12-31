/**
 * Shared provider types. Host-agnostic: nothing here knows about OpenCode.
 */

import type { Access } from "./access.js"

/** What a sign-in may do: read only, or read and write. */
export type AccessLevel = "read" | "write"

/** The change classes the plugin can plan and commit. */
export const COMMIT_CATEGORIES = ["write", "send", "share", "delete", "export"] as const
export type CommitCategory = (typeof COMMIT_CATEGORIES)[number]

/** Every operation class, including read. */
export type Category = "read" | CommitCategory

/** Who can allow what an account lacks (contract §12). */
type ShortfallFix = "sign_in" | "settings" | "provider_admin" | "none"

/** What an account lacks for one act, and what would allow it (contract §12). */
export interface Shortfall {
  /** In the person's words: "Google Calendar: change your events". */
  what: string
  /** Who can allow it. A host offers a sign-in only for `sign_in`. */
  fix: ShortfallFix
  /** Answers to the plugin's own sign-in that would allow it, such as `{ access: "write" }`. */
  signIn?: Record<string, unknown>
}

/** A Google OAuth client: a Desktop app client, or a Web application client with redirect URIs. */
export interface OAuthClient {
  clientId: string
  clientSecret: string
  redirectUris?: string[]
}

/** Where Google sends the browser after consent, when the host supplies it. */
export interface RedirectConfig {
  redirectUri?: string
  callbackPort?: number
}

type AccountMode = "interactive" | "access_token" | "broker" | "service_account"

export interface AccountProfile {
  mode: AccountMode
  enabledServices: string[]
  /** The account's own email domains, lowercased, for external-recipient policy. */
  domains?: string[]
  /** The access the sign-in form offers by default, or the broker/service-account scope set. */
  access: AccessLevel | Record<string, AccessLevel>
  /** True when the account config set `access`; an omitted value still lets the sign-in offer write. */
  accessSpecified?: boolean
  /** Extra Google scope URLs requested by every interactive/broker/service-account grant. */
  scopes: string[]
  /** Interactive accounts: the OAuth client for this account, over the plugin-level one. */
  oauthClient?: OAuthClient
  /** Interactive accounts: per-account redirect overriding the plugin-level redirect. */
  redirect?: RedirectConfig
  /** access_token and service_account accounts: environment variable holding the token or key JSON. */
  tokenEnv?: string
  credentialsFileEnv?: string
  /** service_account accounts: the Workspace user to impersonate through domain-wide delegation. */
  subject?: string
  /** Broker accounts: optional explicit connector-token broker settings. */
  brokerEndpoint?: string
  brokerOrgId?: string
  brokerConnectorKind?: string
  /** True when broker mode was chosen automatically from a host connector-token bridge. */
  autoBroker?: true
  /** True when resolved from a runtime-added account profile. */
  dynamic?: true
}

export interface PolicyRule {
  id: string
  effect: "deny"
  categories?: Category[]
  accounts?: string[]
  services?: string[]
  operations?: string[]
  allowedRecipientDomains?: string[]
  allowedRecipients?: string[]
  deniedRecipientDomains?: string[]
  allowExternalRecipients?: boolean
  allowPublicSharing?: boolean
  allowedReadRoots?: string[]
  allowedWriteRoots?: string[]
}

interface PolicyConfig {
  rules: PolicyRule[]
}

interface ExecutionConfig {
  timeoutMs: number
  maxStdoutBytes: number
  maxStderrBytes: number
  maxInlineBytes: number
  maxUploadBytes: number
  maxDownloadBytes: number
  allowedReadRoots: string[]
  allowedWriteRoots: string[]
}

interface AuditConfig {
  enabled: boolean
  path?: string
}

interface BinaryConfig {
  /** Absolute path to a system gwscli 1.0.24.1047115588, used instead of the packaged binary. */
  path?: string
}

export interface PluginConfig {
  accounts: Record<string, AccountProfile>
  /** Optional model-facing service allowlist. Defaults to the union of account enabledServices. */
  services?: string[]
  /** The OAuth client for every interactive account without its own. */
  oauthClient?: OAuthClient
  /** The sign-in redirect and callback port; unset means a loopback redirect on a random port. */
  redirect: RedirectConfig
  /** Optional host connector-token broker endpoint URL for `mode: "broker"` accounts. */
  connectorTokenEndpoint?: string
  binary: BinaryConfig
  /** Accepted and has no effect. The plugin starts on other OpenCode versions, and status reports them as untested. */
  allowUntestedHost: boolean
  /** What the generated default rules allow: everything, changes ask, or read-only. */
  access: Access
  policy: PolicyConfig
  execution: ExecutionConfig
  audit: AuditConfig
}

/** One operation request, with its account resolved by the caller. */
export interface RequestInput {
  operation: string
  input?: Record<string, unknown>
  /** Persistent download only: replace an existing destination file. */
  overwrite?: boolean
}

export interface ProcessResult {
  exitCode: number | null
  signal: NodeJS.Signals | null
  stdout: Buffer
  stderr: Buffer
  durationMs: number
  timedOut: boolean
  outputCapped: boolean
  /** True when the call signal cancelled the running process after it started. */
  cancelled?: boolean
  /** True when gwscli's own human-in-the-loop prompt was declined. */
  approvalDenied?: boolean
}
