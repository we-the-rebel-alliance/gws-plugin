# CI

Every check runs on the organisation's own runners: the `boxd-public` scale set for this public repository. No job uses
a GitHub-hosted runner. The organisation's reusable workflows are called at `master`, apart from the release workflow,
which pins the commit this repository reviewed, and every action is pinned by commit.

## The required check

`ci` is the one required check. It needs `actionlint`, `brand`, `check`, `docs` and `repo-check`, runs even when one of
them fails, and fails unless each succeeded: a skipped check would report a pass, so the aggregate tests every result
itself. It also runs on the merge queue (`merge_group`), so the queue sees the same check.

| Job | Runs |
| --- | --- |
| `docs` | `mkdocs build --strict` with the pinned requirements in `docs/requirements.txt`, then `node scripts/check-site.mjs site` proves the built site carries the OpenMono and Inter faces and their licences, names OpenMono for code, and asks no font host |
| `brand` | `npm run check:brand`, the guard's `--self-test` and then its scan of every tracked path and file |
| `check` | the whole gate: the pinned executable, lint, typecheck, the bundle and its freshness, the unit tests, conformance and fixtures, the host test, the pack check and the generated docs drift |
| `actionlint` | the organisation's reusable actionlint workflow, called at `master` |
| `repo-check` | the organisation's repository standards check, called at `master` with `kind: plugin`: the README's sections and managed header, the `AGENTS.md` baseline, CODEOWNERS, the docs' pins and the house style |
| `ci` | the aggregate: fails unless `actionlint`, `brand`, `check`, `docs` and `repo-check` all succeeded |

The gate is the same one a person runs locally with `npm ci --ignore-scripts && npm run check`; see
[Testing](testing.md). The brand guard runs in its own job, before any install, because it reads tracked files only.

## The other workflows

- `docs` runs on a push to `master` and on a manual run. It builds the site strictly, and publishes it to GitHub Pages
  only from a push to `master`, never from a pull request or another branch. The master turns Pages on.
- `release` runs on a tag `v*`. It calls the organisation's reusable plugin release, pinned to the reviewed commit,
  which checks that the tag is on `master` and names `package.json`'s version, then publishes the tarball,
  `conformance.json` and bare-filename `SHA256SUMS`. A second job then attaches the native files the reusable release
  does not carry. See [Release](release.md).
- `native` runs on `master` only. It builds the `gws` release files for every platform, attests them and uploads them
  as artifacts; it publishes nothing.

## Pull requests

A pull request from a fork waits for approval before its jobs run. CI checks `master` and every pull request; it never
pushes to a branch.
