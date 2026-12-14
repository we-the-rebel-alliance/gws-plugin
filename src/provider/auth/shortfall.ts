import type { Manifest } from "@we-the-rebel-alliance/plugin-contract/manifest"
import { restriction } from "../domain/restricted.js"
import { acceptedScopes, grants } from "../domain/scopes.js"
import type { AccountProfile, Shortfall } from "../domain/types.js"
import { operationWords } from "../domain/words.js"
import { offersWrite, signInScopes } from "./form.js"

/**
 * What an account lacks for a method, and what would allow it (contract
 * §12). A token can lack a scope its Read-only or Read and write sign-in
 * asks for, a scope the account's profile never asks for, or a scope only
 * an app's credentials or domain-wide delegation can hold.
 */
export function shortfallFor(operation: string, profile: AccountProfile, grantedScopes: readonly string[]): Shortfall | undefined {
  const accepted = acceptedScopes(operation)
  if (grants(accepted, grantedScopes)) return undefined
  const what = operationWords(operation)
  const reason = restriction(operation)
  if (reason === "app-only") return { what, fix: "none" }
  if (reason === "domain-wide-delegation") return { what, fix: "provider_admin" }
  const read = signInScopes(profile, "read")
  const write = signInScopes(profile, "write")
  const canRead = accepted.some((scope) => read.includes(scope))
  const canWrite = accepted.some((scope) => write.includes(scope))
  // Neither choice asks for the scope: the account's profile does not allow it, so a sign-in cannot.
  if (!canRead && !canWrite) return { what, fix: "settings" }
  if (profile.mode === "broker") {
    if (!canRead && !offersWrite(profile)) return { what, fix: "settings" }
    return { what, fix: "provider_admin" }
  }
  if (canRead) return { what, fix: "sign_in", signIn: { access: "read" } }
  // Write is what is missing, but only a profile that offers it can ask for it.
  if (!offersWrite(profile)) return { what, fix: "settings" }
  return { what, fix: "sign_in", signIn: { access: "write" } }
}

/** Every operation the plugin declares through its methods, actions and sources. */
export function declaredOperations(manifest: Manifest): string[] {
  const operations = new Set<string>()
  for (const method of Object.values(manifest.methods)) {
    for (const operation of method.operations ?? []) operations.add(operation)
  }
  for (const action of manifest.actions) {
    for (const name of [action.preview, action.commit]) {
      for (const operation of manifest.methods[name]?.operations ?? []) operations.add(operation)
    }
  }
  for (const source of manifest.sources) {
    for (const operation of source.operations ?? []) operations.add(operation)
  }
  return [...operations]
}

/** One shortfall per thing the account cannot do, with the fix that allows the most of it. */
export function statusShortfalls(manifest: Manifest, profile: AccountProfile, grantedScopes: readonly string[]): Shortfall[] {
  const found = new Map<string, Shortfall>()
  for (const operation of declaredOperations(manifest)) {
    const shortfall = shortfallFor(operation, profile, grantedScopes)
    if (shortfall === undefined) continue
    const held = found.get(shortfall.what)
    found.set(shortfall.what, held === undefined ? shortfall : wider(held, shortfall))
  }
  return [...found.values()]
}

const FIX_ORDER: Readonly<Record<Shortfall["fix"], number>> = { sign_in: 0, settings: 1, provider_admin: 2, none: 3 }

/** The shortfall that allows more: a sign-in over settings, and write over read for the same words. */
function wider(left: Shortfall, right: Shortfall): Shortfall {
  if (FIX_ORDER[right.fix] < FIX_ORDER[left.fix]) return right
  if (right.fix !== left.fix) return left
  if (left.fix !== "sign_in") return left
  return left.signIn?.["access"] === "write" ? left : right
}
