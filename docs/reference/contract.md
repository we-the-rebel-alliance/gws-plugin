# Contract

This repository implements the plugin contract from
[`plugin-contract`](https://github.com/we-the-rebel-alliance/plugin-contract). The boundary holds in code: this plugin
imports only the contract's published modules.

## For

Google Workspace in OpenCode through the official Google Workspace CLI (`gwscli`): Gmail, Calendar, Drive, Docs,
Sheets, Slides, Chat, Tasks and People. The plugin holds several account aliases through OpenCode integrations and makes
every change a preview plan followed by one matching commit.

## Not for

The OpenCode host's own code, the plugin contract itself, or the managed deployment repository. OpenCode enforces
sessions and permissions; `plugin-contract` defines the manifest, access and (optionally confirmed) action model; the
deployment repository decides which release pin a host installs.

## Publishes

GitHub Releases are the only publication. A release is a tag `vX.Y.Z` on `master` whose commit passed CI and whose
`package.json` version is `X.Y.Z`. Install a tag with:

```sh
opencode plugin add github:we-the-rebel-alliance/gws-plugin#v0.1.1
```

Each release carries the packed package, `conformance.json`, `SHA256SUMS`, the official `gwscli` gzip for each target
(`darwin-arm64`, `darwin-x64`, `linux-arm64-gnu`, `linux-x64-gnu`) built and verified from `dl.google.com` by the
release workflow, `native.json` and `native-provenance.json`.

## Consumes

| What | From | Pin |
|---|---|---|
| `@we-the-rebel-alliance/plugin-contract` | plugin-contract | `v0.0.0-beta` in `package.json`, commit `06404083bb6a9f201e05c95410afefcbee0ca570` in `package-lock.json` |
| OpenCode | OpenCode | `>=2.5.1 <2.7.0`, through `@opencode/plugin` 2.6.4 and `@opencode/sdk` 2.6.4 |
| Official Google Workspace CLI | Google | `gwscli` `1.0.24.1047115588` from `dl.google.com/workspace-cli`, pinned by SHA-256 and size in `native/provenance.json` and `manifest/native.json` |

The OAuth client is the user's own Desktop app client marked **Use this client for an AI-powered agent**, or an
organisation-managed client supplied through plugin options. None ships with the package.

## Run by

A person installs a release tag into OpenCode. The host loads the committed `dist/index.js` and needs no build step.
