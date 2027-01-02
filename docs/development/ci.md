# CI

The GitHub Actions workflow `.github/workflows/ci.yml` has five jobs plus an aggregate `ci` check:

- `docs` builds the MkDocs site with `--strict` and verifies fonts and no external font host.
- `brand` runs the brand guard.
- `check` runs the full `npm run check` gate after `npm ci --ignore-scripts` and verifies `dist/` is current.
- `actionlint` lints workflows.
- `repo-check` runs the organisation's repository standards check v2, pinned to one reviewed commit with `scripts_ref` and the site asset and llms checks enabled.

Pull requests use the public runner. The aggregate check `ci` requires every job to pass and is the required status check.
The native binary workflow `.github/workflows/native.yml` is manual and fetches official gwscli binaries from
`dl.google.com`, verifies them against `native/provenance.json`, and builds gzip assets. For beta tags whose
`manifest/native.json` names an existing stable release (such as `v0.1.1`), `.github/workflows/release.yml` skips
rebuilding and uploading native files; runtime resolution still checks both the gzip archive and executable SHA-256
digests and byte sizes on download and from cache.
