import {
  CONNECTOR_TOKEN_URL_ENV,
  DEFAULT_CONNECTOR_TOKEN_SYMBOL,
  DEFAULT_RESOURCE_TOKEN_SYMBOL,
} from "@we-the-rebel-alliance/plugin-contract/credentials"

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)

function hasBridgeSymbol(): boolean {
  try {
    const store = globalThis as unknown as Record<symbol, unknown>
    const direct = store[Symbol.for(DEFAULT_CONNECTOR_TOKEN_SYMBOL)]
    if (typeof direct === "function") return true
    if (isRecord(direct) && (typeof direct["connectorToken"] === "function" || typeof direct["token"] === "function")) return true
    const shared = store[Symbol.for(DEFAULT_RESOURCE_TOKEN_SYMBOL)]
    return isRecord(shared) && typeof shared["connectorToken"] === "function"
  } catch {
    return false
  }
}

/** True when a host connector-token endpoint or global bridge is present for this account. */
export function hasHostBroker(endpoint: string | undefined, env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  const trimmedEndpoint = endpoint?.trim()
  const url = trimmedEndpoint !== undefined && trimmedEndpoint !== "" ? trimmedEndpoint : env[CONNECTOR_TOKEN_URL_ENV]?.trim()
  return (url !== undefined && url !== "") || hasBridgeSymbol()
}
