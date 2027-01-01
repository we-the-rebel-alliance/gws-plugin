import { syntheticProviderFixture, type SyntheticProviderFixture, type SyntheticProviderFixtureSpec } from "@we-the-rebel-alliance/plugin-contract/conformance"
import {
  gwsSyntheticProviderFixtureSpec,
  type GwsFixtureOptions,
  type GwsPublicSyntheticProviderFixture,
} from "../support/gws-conformance-fixture.js"

type JsonObject = Record<string, unknown>

function snapshot<T>(value: T): T {
  if (Array.isArray(value)) return value.map((item) => snapshot(item)) as T
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as JsonObject).map(([key, item]) => [key, snapshot(item)])) as T
  }
  return value
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const item of Object.values(value as JsonObject)) deepFreeze(item)
    Object.freeze(value)
  }
  return value
}

function fail(message: string): never {
  throw new Error(`SYNTHETIC_FIXTURE_INVALID: ${message}`)
}

function assertFrozenData(value: unknown, path: string, active = new Set<object>()): void {
  if (value === null || typeof value === "string" || typeof value === "boolean") return
  if (typeof value === "number") {
    if (!Number.isFinite(value)) fail(`${path} is not a finite number`)
    return
  }
  if (typeof value !== "object") fail(`${path} must be JSON data`)
  if (!Object.isFrozen(value)) fail(`${path} must be recursively frozen`)
  if (active.has(value)) fail(`${path} contains a cycle`)
  const array = Array.isArray(value)
  const prototype = Object.getPrototypeOf(value) as unknown
  if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) fail(`${path} has an unexpected prototype`)
  const keys = Reflect.ownKeys(value)
  const names: string[] = []
  const descriptors = new Map<string, PropertyDescriptor>()
  for (const rawKey of keys) {
    if (typeof rawKey !== "string") fail(`${path} has a symbol property`)
    const key = rawKey
    names.push(key)
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    if (descriptor === undefined || !("value" in descriptor) || descriptor.writable || descriptor.configurable) {
      fail(`${path}.${key} must be a frozen own data descriptor`)
    }
    descriptors.set(key, descriptor)
  }
  if (array) {
    const length = descriptors.get("length")
    if (length === undefined || length.enumerable || length.writable || length.configurable) fail(`${path} has an invalid array length descriptor`)
    if (keys.length !== (value as unknown[]).length + 1) fail(`${path} has hidden array properties`)
    for (let index = 0; index < (value as unknown[]).length; index += 1) {
      const descriptor = descriptors.get(String(index))
      if (descriptor === undefined || !descriptor.enumerable) fail(`${path}[${index}] must be an enumerable data property`)
    }
  } else {
    for (const [key, descriptor] of descriptors) {
      if (!descriptor.enumerable) fail(`${path}.${key} must be enumerable`)
    }
  }
  active.add(value)
  for (const key of names) {
    if (array && key === "length") continue
    assertFrozenData((descriptors.get(key)!.value as unknown), array ? `${path}[${key}]` : `${path}.${key}`, active)
  }
  active.delete(value)
}

function sameData(actual: unknown, expected: unknown, path: string): void {
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual)) fail(`${path} must be an array`)
    if (actual.length !== expected.length) fail(`${path} must have ${expected.length} entries`)
    for (let index = 0; index < expected.length; index += 1) {
      sameData((actual as unknown[])[index], expected[index], `${path}[${index}]`)
    }
    return
  }
  if (expected !== null && typeof expected === "object") {
    if (actual === null || typeof actual !== "object" || Array.isArray(actual)) fail(`${path} must be an object`)
    const actualRecord = actual as JsonObject
    const expectedRecord = expected as JsonObject
    const actualKeys = Object.keys(actualRecord).sort()
    const expectedKeys = Object.keys(expectedRecord).sort()
    if (actualKeys.length !== expectedKeys.length || actualKeys.some((key, index) => key !== expectedKeys[index])) {
      fail(`${path} must have the exact expected keys`)
    }
    for (const key of expectedKeys) sameData(actualRecord[key], expectedRecord[key], `${path}.${key}`)
    return
  }
  if (!Object.is(actual, expected)) fail(`${path} differs from the independent reference`)
}

function ownValue(value: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, key)
  if (descriptor === undefined || !("value" in descriptor)) fail(`fixture.${key} must be an own data property`)
  return descriptor.value
}

function validateFixture(
  fixture: SyntheticProviderFixture,
  spec: SyntheticProviderFixtureSpec,
): SyntheticProviderFixture {
  assertFrozenData(fixture, "fixture")
  if (fixture === null || typeof fixture !== "object" || Array.isArray(fixture)) fail("fixture must be an object")
  const keys = Reflect.ownKeys(fixture)
  if (keys.some((key) => typeof key !== "string")) fail("fixture must not carry symbol fields")
  const required = ["accounts", "expectedEffects", "inputs", "kind", "plugin", "state"]
  const optionalEmpty = ["mcpStatus", "options"]
  for (const key of keys as string[]) {
    if (!required.includes(key) && !optionalEmpty.includes(key)) fail(`fixture has unexpected field ${key}`)
  }
  for (const key of required) {
    if (!keys.includes(key)) fail(`fixture is missing field ${key}`)
  }
  if (ownValue(fixture, "kind") !== "synthetic-provider-fixture") fail("fixture kind differs from the independent reference")
  for (const key of optionalEmpty) {
    if (!keys.includes(key)) continue
    const value = ownValue(fixture, key)
    if (value === null || typeof value !== "object" || Array.isArray(value) || Object.keys(value as JsonObject).length !== 0) {
      fail(`fixture.${key} must be the empty default object`)
    }
  }
  sameData(ownValue(fixture, "plugin"), spec.plugin, "fixture.plugin")
  sameData(ownValue(fixture, "accounts"), spec.accounts, "fixture.accounts")
  sameData(ownValue(fixture, "state"), spec.state, "fixture.state")
  sameData(ownValue(fixture, "inputs"), spec.inputs, "fixture.inputs")
  sameData(ownValue(fixture, "expectedEffects"), spec.expectedEffects, "fixture.expectedEffects")
  return fixture
}

/**
 * Build the Google Workspace programmatic conformance fixture through the caller's public factory.
 *
 * The factory is called once with the sole frozen specification argument. Its public result is validated, without
 * invoking accessors, against that pre-factory reference: exact frozen own data descriptors, exact fields and values,
 * and the absence of extra, hidden or symbol properties. A caller injecting a separately loaded public factory retains
 * trust in that factory's own verifier; hidden callbacks, MCP tools and uncertainty live behind its private WeakMap and
 * are checked by the matching module's test-only serialization harness, not by copying a trust marker here.
 *
 * The pinned contract v0.8.3 worker cannot observe the spawned gwscli process, local files, dynamic account storage or
 * revocation callbacks; the unit suite exercises the real registered plugin callbacks and fake gwscli directly.
 */
export function createFixture(
  factory: GwsPublicSyntheticProviderFixture = syntheticProviderFixture,
  options: GwsFixtureOptions = {},
): SyntheticProviderFixture {
  if (typeof factory !== "function") fail("factory must be a function")
  const spec = deepFreeze(snapshot(gwsSyntheticProviderFixtureSpec(options)) as SyntheticProviderFixtureSpec)
  const fixture = factory(spec)
  return validateFixture(fixture, spec)
}
