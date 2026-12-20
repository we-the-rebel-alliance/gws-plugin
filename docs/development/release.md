# Release

Releases are GitHub tags and Releases, never npm.

## Prepare a release

1. Update `package.json` version and `manifest/native.json` tag to `v<version>` with matching asset URLs and digests.
2. Run `npm run fetch:gwscli`, update `native/provenance.json` and `backend.ts` digests together when the linked
   gwscli pin changes, and update `manifest/native.json` with the resulting executable and gzip digests from
   `scripts/build-native.mjs --release`.
3. Update `CHANGELOG.md` and `fixtures/conformance.json` status version.
4. Run `npm run manifest` if the gwscli version or catalogue changed.
5. Run `npm run bundle` and the full `npm run check`.
6. Commit with a signed commit, merge through pull request after CI passes, then tag `vX.Y.Z` on `master`.

The release workflow packs the committed package and publishes the GitHub Release. The native job then downloads the
pinned official gwscli binaries from `dl.google.com`, verifies their SHA-256 and size against `native/provenance.json`,
builds `gwscli-<target>.gz`, checks the resulting module digests match the committed `manifest/native.json`, and
attaches the gzips, `native.json` and `native-provenance.json` to the Release.

## Native binary pin

Official gwscli binaries come from fixed `dl.google.com/workspace-cli/<platform>/gwscli` URLs, which may update in
place. `native/provenance.json` pins the exact SHA-256 and byte size for each platform; `scripts/build-native.mjs`
refuses a changed download. Update the pin deliberately alongside a gwscli version change.
