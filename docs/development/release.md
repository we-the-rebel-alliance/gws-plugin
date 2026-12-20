# Release

Releases are GitHub tags and Releases, never npm.

## Prepare a release

1. Update `package.json` version and `manifest/native.json` tag to `v<version>` with matching asset URLs and digests.
2. Run `npm run fetch:gwscli`, rebuild `native/gwscli-<target>.gz` when the linked gwscli pin changes, and update
   `native/provenance.json` and `backend.ts` digests together.
3. Update `CHANGELOG.md` and `fixtures/conformance.json` status version.
4. Run `npm run manifest` if the gwscli version or catalogue changed.
5. Run `npm run bundle` and the full `npm run check`.
6. Commit with a signed commit, merge through pull request after CI passes, then tag `vX.Y.Z` on `master`.

The release workflow packs the committed package, publishes the GitHub Release, and attaches the committed
`manifest/native.json`, `native/provenance.json` and every `native/gwscli-<target>.gz`. The release job checks that the
committed manifest's tag matches the tag being released and every gzip digest matches.

## Native binary pin

Official gwscli binaries come from fixed `dl.google.com/workspace-cli/<platform>/gwscli` URLs, which may update in
place. `native/provenance.json` pins the exact SHA-256 and byte size for each platform; `scripts/build-native.mjs`
refuses a changed download. Update the pin deliberately alongside a gwscli version change.
