# Testing

## Commands

```sh
npm ci --ignore-scripts
npm run fetch:gwscli
npm run check
```

`npm run check` runs brand guard, the gwscli fetch, lint, typecheck, bundle, unit tests, `plugin-kit check`,
`plugin-kit docs --check`, host tests and pack smoke. The contract gate alone is `npx plugin-kit check`.

## Synthetic data only

All tests and fixtures must be synthetic. Do not record real Gmail, Calendar, Drive or other Workspace data into the
repository. A test binary or fixture uses invented domains such as `example.test`, invented ids and generated keys. The
Google Workspace AI Tools Addendum forbids using Workspace data to build evaluation or training datasets.

## What the suites prove

- Unit tests cover flag validation and argv building, category mapping, plan previews and redaction, policy recipient
  and path checks, service-account JWT minting with a fake token endpoint, audit retention and per-account purge, HITL
  prompt parsing, process approval handling with a synthetic script, and handler error mapping.
- Host tests load `dist/index.js` in OpenCode 2.6.7 through the contract harness and prove the method table, two-account
  refusals, status shape, and a synthetic fake-gwscli read/plan/commit with a session approval form.
- Pack smoke packs the tarball, installs it and loads it on the supported 2.6.7 host, checking tool count, status and
  release manifest version consistency.

## Fake gwscli

Unit and host tests may write a small executable script outside the project directory (for example under `~/.gws-...`)
and pass its path as `binary.path`. The runtime probes `gwscli version`, so the fake prints the pinned version line and
implements only the commands the test calls. No test needs Google credentials or network access.


## Fixtures

`fixtures/conformance.json` is synthetic evidence for the conformance kit; it contains no real Workspace data or
provider credential. Run `npx plugin-kit record --check` to check its redaction and replay it with `plugin-kit check`.

## The contract pin

`package.json` pins the contract to `git+https://github.com/we-the-rebel-alliance/plugin-contract.git#v0.0.0-beta.4`. Move the pin to the contract's next release tag; never follow a branch, and never copy a contract module into this repository.
