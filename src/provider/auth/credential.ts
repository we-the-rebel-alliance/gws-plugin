import * as z from "zod"
import { ClientIdSchema, ClientSecretSchema } from "../domain/config.js"
import type { AccessLevel } from "../domain/types.js"
import type { ClientChoice } from "./client.js"
import type { SignInIdentity } from "./identity.js"

/**
 * What a Google sign-in stores in the OpenCode credential's `metadata`,
 * next to the tokens: the client it used (so refresh keeps working when the
 * default changes; a Web client also keeps its redirect URIs), the access
 * level, the scopes it requested and Google granted, and the signed-in email and Workspace domain from the id_token.
 * It lives only in OpenCode's credential store; the plugin writes no credential or client file.
 *
 * It is read two ways:
 * - **every call** reads it with `readSignIn`: the access level, the scopes, the email and the domain. The client is
 *   optional there, because a copy that cannot renew carries none of its secret: a host's copy of a person's sign-in
 *   for an agent (D210) keeps every metadata key but the secret-named ones, so `clientSecret` is left out.
 * - **a renewal** (`refreshGoogle`) and a new sign-in's reuse of the previous client read it with `renewableSignIn`,
 *   which needs the client ID and secret. Without them the sign-in is still read, but never renewed.
 */

const SignInRead = z.object({
  clientId: ClientIdSchema.optional(),
  clientRedirectUris: z.array(z.string()).optional(),
  clientSource: z.enum(["account", "plugin", "pasted"]).optional(),
  access: z.enum(["read", "write"]),
  requestedScopes: z.array(z.string()),
  grantedScopes: z.array(z.string()),
  email: z.string().optional(),
  domain: z.string().optional(),
})

const secretField = "clientSecret"
const SignInRenew = SignInRead.extend({
  clientId: ClientIdSchema,
  [secretField]: ClientSecretSchema,
  clientSource: z.enum(["account", "plugin", "pasted"]),
})

/** What every call reads of a stored sign-in. */
export type SignIn = z.output<typeof SignInRead>
/** A stored sign-in that can be renewed: it carries the client it used, secret included. */
export type RenewableSignIn = z.output<typeof SignInRenew>

export function signInMetadata(input: {
  client: ClientChoice
  access: AccessLevel
  requestedScopes: readonly string[]
  grantedScopes: readonly string[]
  identity?: SignInIdentity | undefined
}): RenewableSignIn {
  const { redirectUris } = input.client.client
  return {
    clientId: input.client.client.clientId,
    clientSecret: input.client.client.clientSecret,
    ...(redirectUris ? { clientRedirectUris: [...redirectUris] } : {}),
    clientSource: input.client.source,
    access: input.access,
    requestedScopes: [...input.requestedScopes],
    grantedScopes: [...input.grantedScopes],
    ...(input.identity?.email ? { email: input.identity.email } : {}),
    ...(input.identity?.domain ? { domain: input.identity.domain } : {}),
  }
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined
}

function scopeList(value: unknown): string[] | undefined {
  if (typeof value === "string") return value.split(/\s+/).filter((scope) => scope !== "")
  if (Array.isArray(value)) return value.filter((scope): scope is string => typeof scope === "string" && scope.trim() !== "")
  return undefined
}

/**
 * The host's MCP OAuth metadata shape: `client.client_id`, `client.client_secret` and a space-delimited `scope`.
 * The host stores this shape when its MCP server performs the OAuth flow, while the plugin's own Google sign-in uses
 * the flat `signInMetadata` shape above. Read both without changing the stored credential.
 */
function hostOAuthSignIn(metadata: Readonly<Record<string, unknown>>): Record<string, unknown> | undefined {
  const client = isRecord(metadata["client"]) ? metadata["client"] : undefined
  const scopes = scopeList(metadata["scope"])
  const hostShape =
    client !== undefined ||
    scopes !== undefined ||
    typeof metadata["serverUrl"] === "string" ||
    typeof metadata["issuer"] === "string" ||
    isRecord(metadata["discovery"])
  if (!hostShape) return undefined
  const clientId = ClientIdSchema.safeParse(metadata["clientId"]).success
    ? (metadata["clientId"] as string)
    : ClientIdSchema.safeParse(client?.["client_id"]).success
      ? (client?.["client_id"] as string)
      : undefined
  const clientSecret = ClientSecretSchema.safeParse(metadata[secretField]).success
    ? (metadata[secretField] as string)
    : ClientSecretSchema.safeParse(client?.["client_secret"]).success
      ? (client?.["client_secret"] as string)
      : undefined
  const source = metadata["clientSource"]
  const clientSource = source === "account" || source === "plugin" || source === "pasted" ? source : "pasted"
  // The host shape records no access choice. Read-only is the safe default, and the granted scopes still gate every call.
  const access = metadata["access"] === "write" ? "write" : "read"
  const requestedScopes = scopeList(metadata["requestedScopes"]) ?? scopes ?? []
  const grantedScopes = scopeList(metadata["grantedScopes"]) ?? scopes ?? []
  const email = nonEmptyString(metadata["email"])
  const domain = nonEmptyString(metadata["domain"])
  return {
    ...(clientId === undefined ? {} : { clientId }),
    ...(clientSecret === undefined ? {} : { [secretField]: clientSecret }),
    clientSource,
    access,
    requestedScopes,
    grantedScopes,
    ...(email === undefined ? {} : { email }),
    ...(domain === undefined ? {} : { domain }),
  }
}

/** The stored sign-in as every call reads it, or undefined when the metadata is missing or malformed. */
export function readSignIn(metadata: Readonly<Record<string, unknown>> | undefined): SignIn | undefined {
  const own = SignInRead.safeParse(metadata)
  if (own.success) return own.data
  if (!isRecord(metadata)) return undefined
  const parsed = SignInRead.safeParse(hostOAuthSignIn(metadata))
  return parsed.success ? parsed.data : undefined
}

/** The stored sign-in with the client a renewal needs, or undefined when it has none (an agent's copy, for one). */
export function renewableSignIn(metadata: Readonly<Record<string, unknown>> | undefined): RenewableSignIn | undefined {
  const own = SignInRenew.safeParse(metadata)
  if (own.success) return own.data
  if (!isRecord(metadata)) return undefined
  const parsed = SignInRenew.safeParse(hostOAuthSignIn(metadata))
  return parsed.success ? parsed.data : undefined
}

/** The client a renewable sign-in used. */
export function signInClient(metadata: RenewableSignIn): ClientChoice {
  const { clientId, clientSecret, clientRedirectUris } = metadata
  return { client: { clientId, clientSecret, ...(clientRedirectUris ? { redirectUris: clientRedirectUris } : {}) }, source: metadata.clientSource }
}
