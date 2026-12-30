# Release

Releases are GitHub tags and Releases, never npm. Beta releases use the `v0.0.N-beta` tag line with package version
`0.0.N-beta`, then `v0.0.N-beta.1` with `0.0.N-beta.1`, and so on. A beta release reuses the four pinned `gwscli` files from release `v0.1.1` (whose digests and sizes live
in `native/pins.json` and `manifest/native.json`), so a normal install downloads and verifies them directly.

## Prepare a release

1. Update `package.json` version. For a beta release that reuses `v0.1.1`, keep `manifest/native.json` pointing to tag
   `v0.1.1` and its four release asset URLs.
2. When the linked `gwscli` pin changes for a new stable release, run `npm run fetch:gwscli`, update
   `native/provenance.json`, `native/pins.json`, `backend.ts` digests and `scripts/verify-native.mjs` together, and
   verify with `node scripts/verify-native.mjs`. The version grammar in `process/install.ts` and `release-native.mjs`
   accepts canonical `X.Y.Z` stable versions and the `0.0.N-beta` line with its numbered betas; malformed prereleases are
   refused.
3. For a beta release whose `manifest/native.json` names `v0.1.1`, the `native` job in `.github/workflows/release.yml`
   skips rebuilding and uploading native assets so the Release succeeds without attaching duplicate files. For a stable
   release, the `native` job rebuilds the pinned gzips, checks that they match `manifest/native.json`, and attaches them.
4. Update `CHANGELOG.md` and `fixtures/conformance.json` status version.
5. Run `npm run manifest` if the gwscli version or catalogue changed.
6. Run `npm run bundle` and the full `npm run check`.
7. An annotated tag `v<version>` on a green commit of `master` starts `release.yml`.

## Native binary pins

`manifest/native.json` names the `v0.1.3` release tag and its four `gwscli-<target>.gz` assets. On first use (or via
`/gws-install`), the plugin downloads the asset for the current platform, checks the compressed file's size and SHA-256
against `manifest/native.json`, decompresses it, checks the executable's size and SHA-256 against both
`manifest/native.json` and the built-in pins in `src/provider/domain/backend.ts`, and verifies the cached executable on
every subsequent use. An explicit operator-provided `binary.path` remains supported.

The official gwscli binaries come from fixed `dl.google.com/workspace-cli/<platform>/gwscli` URLs, which may update in
place. `native/provenance.json` and `native/pins.json` pin the exact SHA-256 and byte sizes of the four executables and
gzips, and `scripts/verify-native.mjs` verifies those pins and URLs offline.

