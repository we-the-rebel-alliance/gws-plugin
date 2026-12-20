import { expect } from "vitest"

/**
 * Find the first path whose value is undefined, including an own property
 * whose value is undefined or a hole in an array. JSON cannot carry either.
 */
function undefinedPath(value: unknown, path: string): string | undefined {
  if (value === undefined) return path === "" ? "value" : path
  if (value === null || typeof value !== "object") return undefined
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      if (!(index in value)) return `${path}[${index}]`
      const found = undefinedPath(value[index], `${path}[${index}]`)
      if (found !== undefined) return found
    }
    return undefined
  }
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    const found = undefinedPath(child, path === "" ? key : `${path}.${key}`)
    if (found !== undefined) return found
  }
  return undefined
}

/** Assert that a tool answer contains no undefined value and survives a JSON round trip unchanged. */
export function expectJsonClean(value: unknown): void {
  const found = undefinedPath(value, "")
  expect(found, `value contains an undefined at ${found ?? "value"}`).toBeUndefined()
  const serialized = JSON.stringify(value)
  expect(serialized, "value is not JSON serializable").toBeTypeOf("string")
  expect(JSON.parse(serialized as string)).toEqual(value)
}
