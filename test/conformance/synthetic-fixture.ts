import { syntheticProviderFixture, type SyntheticProviderFixture } from "@we-the-rebel-alliance/plugin-contract/conformance"
import {
  gwsSyntheticProviderFixtureSpec,
  type GwsFixtureOptions,
  type GwsPublicSyntheticProviderFixture,
} from "../support/gws-conformance-fixture.js"

/**
 * Build the Google Workspace programmatic conformance fixture through the caller's public factory.
 *
 * Passing the same public `syntheticProviderFixture` factory (or a compatible wrapper of it) keeps this trusted
 * fixture and `runConformance` on one trusted fixture identity. The pinned contract v0.8.3 worker cannot observe the
 * spawned gwscli process, local files, dynamic account storage or revocation callbacks; the unit suite exercises the
 * real registered plugin callbacks and fake gwscli directly and documents that limitation.
 */
export function createFixture(
  factory: GwsPublicSyntheticProviderFixture = syntheticProviderFixture,
  options: GwsFixtureOptions = {},
): SyntheticProviderFixture {
  return factory(gwsSyntheticProviderFixtureSpec(options))
}
