import { catalogue } from "../catalogue.js"
import { acceptedScopes, grants } from "../domain/scopes.js"
import type { AccountProfile, Shortfall } from "../domain/types.js"
import { operationWords } from "../domain/words.js"
import { offersWrite, signInScopes } from "./form.js"

/** What an account lacks for a method, and what would allow it (contract §12). */
export function shortfallFor(operation: string, profile: AccountProfile, grantedScopes: readonly string[]): Shortfall | undefined {
  const accepted = acceptedScopes(operation)
  if (grants(accepted, grantedScopes)) return undefined
  const what = operationWords(operation)
  const read = signInScopes(profile, "read")
  const write = signInScopes(profile, "write")
  const canRead = accepted.some((scope) => read.includes(scope))
  const canWrite = accepted.some((scope) => write.includes(scope))
  if (!canRead && !canWrite) return { what, fix: "settings" }
  if (profile.mode === "broker" || profile.mode === "service_account") return { what, fix: "provider_admin" }
  if (profile.mode === "access_token") return { what, fix: "settings" }
  if (canRead) return { what, fix: "sign_in", signIn: { access: "read" } }
  if (!offersWrite(profile)) return { what, fix: "settings" }
  return { what, fix: "sign_in", signIn: { access: "write" } }
}

/** One shortfall per thing the account cannot do, with the fix that allows the most of it. */
export function statusShortfalls(profile: AccountProfile, grantedScopes: readonly string[]): Shortfall[] {
  if (profile.mode !== "interactive" && profile.mode !== "broker") return []
  const found = new Map<string, Shortfall>()
  for (const command of catalogue().commands) {
    const shortfall = shortfallFor(command.id, profile, grantedScopes)
    if (shortfall === undefined) continue
    const held = found.get(shortfall.what)
    found.set(shortfall.what, held === undefined ? shortfall : wider(held, shortfall))
  }
  return [...found.values()].slice(0, 20)
}

const FIX_ORDER: Readonly<Record<Shortfall["fix"], number>> = { sign_in: 0, settings: 1, provider_admin: 2, none: 3 }

function wider(left: Shortfall, right: Shortfall): Shortfall {
  if (FIX_ORDER[right.fix] < FIX_ORDER[left.fix]) return right
  if (right.fix !== left.fix) return left
  if (left.fix !== "sign_in") return left
  return left.signIn?.["access"] === "write" ? left : right
}
