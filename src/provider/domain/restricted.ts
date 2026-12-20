/**
 * The official gwscli service commands all accept user-delegated OAuth tokens and domain-wide delegation tokens.
 * There are no app-only methods or services that require admin delegation in its nine-service command set.
 */
export type Restriction = "app-only" | "domain-wide-delegation"

export function restriction(_operation: string): Restriction | undefined {
  return undefined
}

export function delegationRequired(_services: readonly string[], _scopes: readonly string[]): string[] {
  return []
}
