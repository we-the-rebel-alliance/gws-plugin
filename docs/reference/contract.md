# Contract

This repository implements the plugin contract from
[`plugin-contract`](https://github.com/we-the-rebel-alliance/plugin-contract). The boundary holds in code: this plugin
imports only the contract's published modules.

## For

Google Workspace in OpenCode through the official Google Workspace CLI (`gwscli`): Gmail, Calendar, Drive, Docs,
Sheets, Slides, Chat, Tasks and People. The plugin holds several account aliases through OpenCode integrations and makes
every change a preview plan followed by one matching commit. Its `capabilities` manifest is version 2, with 72 methods,
9 personal sources, 29 actions and presentation sidecar version 1, for the exact OpenCode 2.6.7 host.

## Not for

The OpenCode host's own code, the plugin contract itself, or the managed deployment repository. OpenCode enforces
sessions and permissions; `plugin-contract` defines the manifest, access and (optionally confirmed) action model; the
deployment repository decides which release pin a host installs.

## Publishes

GitHub Releases are the only publication. A release is a tag `vX.Y.Z` on `master` whose commit passed CI and whose
`package.json` version is `X.Y.Z`. Install a tag with:

```sh
opencode plugin add github:we-the-rebel-alliance/gws-plugin#v0.0.0-beta.11
```

Each release carries the packed package, `conformance.json`, `SHA256SUMS`, the official `gwscli` gzip for each target
(`darwin-arm64`, `darwin-x64`, `linux-arm64-gnu`, `linux-x64-gnu`) built and verified from `dl.google.com`,
`native.json` and `native-provenance.json`. The beta release reuses the four pinned `gwscli` files from release `v0.1.1`,
listed in `manifest/native.json` and `native/pins.json`, and verifies both the downloaded archive and the executable
(including cached copies) against their SHA-256 digests and byte sizes.

## Consumes

| What | From | Pin |
|---|---|---|
| `@we-the-rebel-alliance/plugin-contract` | plugin-contract | `@we-the-rebel-alliance/plugin-contract` v0.0.0-beta.8, at commit `e8a2dbce6b531a683e8015b1d7c0f1b91029b831` |
| OpenCode | OpenCode | exact `2.6.7`, through `@opencode/plugin` 2.6.7 and `@opencode/sdk` 2.6.7 |
| Official Google Workspace CLI | Google | `gwscli` `1.0.24.1047115588` from `dl.google.com/workspace-cli`, pinned by SHA-256 and size in `native/provenance.json` and `manifest/native.json` |

The OAuth client is the user's own Desktop app client marked **Use this client for an AI-powered agent**, or an
organisation-managed client supplied through plugin options. None ships with the package.

## Run by

A person installs a release tag into OpenCode. The host loads the committed `dist/index.js` and needs no build step.
