# Contributing

The plugin follows [the plugin standard](https://github.com/we-the-rebel-alliance/plugin-contract/blob/master/docs/reference/plugin-standard.md)
on plugin-contract v2 (manifest version 2). Read `AGENTS.md` first for the layout, rules and contract wiring.

## Change a capability

1. Edit `package.json` `capabilities` first, including operation lists for each read and plan/commit method.
2. When the gwscli pin changes, run `npm run manifest` from the verified binary.
3. Add or change handlers in `src/handlers/` and provider logic in `src/provider/`.
4. Add synthetic unit tests and host tests. Never record real Workspace content.
5. Run `npx plugin-kit docs`, then `npm run check`. Both must be green.

## Checks

| Command | Runs |
|---|---|
| `npm run check` | fetch gwscli, lint, typecheck, bundle, unit tests, plugin-kit check, host tests, pack smoke, docs drift |
| `npx plugin-kit check` | manifest, methods, accounts, bus, status, T0 and T1 |
| `npx plugin-kit docs --check` | generated sections are current |
| `npm run test:host` | built bundle in the real OpenCode 2.6.7 host |
| `npm run test:pack` | packed tarball installs and loads |
| `.venv/bin/mkdocs build --strict` | docs site builds strictly |

## Releases

Releases are signed tags on `master`. Follow [docs/development/release.md](docs/development/release.md). Never commit
real credentials or Workspace data.
