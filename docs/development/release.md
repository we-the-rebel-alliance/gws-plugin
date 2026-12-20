# Release

Releases are tags, not npm packages. A consumer pins the tag:

```sh
opencode plugin add github:we-the-rebel-alliance/gws-plugin#v0.0.11
```

## Cutting a release

A release is prepared in one pull request, `chore(release): prepare vX.Y.Z`, with:

- the version in `package.json` and `package-lock.json`;
- the `CHANGELOG.md` section;
- `npx plugin-kit docs` if the manifest changed;
- the `native/provenance.json` record for the `gws` version, and the candidate `manifest/native.json` the `native`
  workflow produced on `master`, when the `gws` version changed;
- `manifest/native.json` rewritten to the release tag with `node scripts/release-native.mjs --tag vX.Y.Z`, keeping the
  build record and digests, so the committed manifest names the release tag and asset URLs before the package is
  packed.

The owner pushes the tag after `master`'s CI passed. The release workflow calls the organisation's reusable plugin
release, pinned by commit, with `runner: boxd-public` and `contents: write` on the calling job. That workflow:

1. checks that the tag is on the default branch and names the package's version;
2. writes the conformance report with `npx plugin-kit check --json` from the committed `dist/`, and packs the package;
3. writes `SHA256SUMS` from inside the release folder, so each sum names its file by bare name, and checks it with
   `sha256sum -c SHA256SUMS`;
4. creates the non-draft GitHub Release with the tarball, `conformance.json` and `SHA256SUMS`.

The `native` job then verifies and attaches the files the native install downloads, after the Release exists: it checks
that the committed `manifest/native.json` names the release tag and asset URLs equal `$TAG`, then attaches `native.json`
for the tag being released, `native-provenance.json`, and every `gws-<target>.gz`. Each gzip is checked against the
SHA-256 the committed `manifest/native.json` pins before it is uploaded, and the manifest pins each one again at
install time. The reusable `SHA256SUMS` covers the package files; `native.json` is the pin for the native ones. The
packed tarball is not rewritten after the fact: the release prep commit carries the matching committed manifest.

The `gws` files are the pinned upstream binaries, built once by the `native` workflow on `master`; a release does not
rebuild them. Release prep runs `node scripts/release-native.mjs --tag v<package.json version>` to rewrite the committed
`manifest/native.json` to the release tag, keeping the build record and digests. The release workflow's `native` job
verifies the committed manifest and produces the tag copy it attaches. A tag that is not `v<package.json version>` is
refused. `npm run release:dry-run` prints the release manifest for the next release and writes nothing.

Never push a tag or publish by hand. Only the owner decides a release; an agent never pushes a tag on its own.

## The version line

Only the latest release on plugin-contract v0 is supported. While the plugin is `0.x`, a minor release may break; a
vulnerability fix ships as a patch release on that line.
