import * as z from "zod"
import { ClientIdSchema, ClientSecretSchema } from "../domain/config.js"
import type { AccessLevel } from "../domain/types.js"
import type { ClientChoice } from "./client.js"
import type { SignInIdentity } from "./identity.js"

/**
 * What a Google sign-in stores in the OpenCode credential's `metadata`, next to the tokens: the client it used, the
 * access level, the scopes requested and granted, and the signed-in email and Workspace domain from the id_token.
 * It lives only in OpenCode's credential store; the plugin writes no credential or client file.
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

/** The stored sign-in as every call reads it, or undefined when the metadata is missing or malformed. */
export function readSignIn(metadata: Readonly<Record<string, unknown>> | undefined): SignIn | undefined {
  const parsed = SignInRead.safeParse(metadata)
  return parsed.success ? parsed.data : undefined
}

/** The stored sign-in with the client a renewal needs, or undefined when it has none. */
export function renewableSignIn(metadata: Readonly<Record<string, unknown>> | undefined): RenewableSignIn | undefined {
  const parsed = SignInRenew.safeParse(metadata)
  return parsed.success ? parsed.data : undefined
}

/** The client a renewable sign-in used. */
export function signInClient(metadata: RenewableSignIn): ClientChoice {
  const { clientId, clientSecret, clientRedirectUris } = metadata
  return { client: { clientId, clientSecret, ...(clientRedirectUris ? { redirectUris: clientRedirectUris } : {}) }, source: metadata.clientSource }
}
