# Google Workspace through official gwscli

This plugin connects OpenCode to Google Workspace through Google's official Workspace CLI (`gwscli`). It covers Gmail,
Calendar, Drive, Docs, Sheets, Slides, Chat, Tasks and People, with plan and commit tools, several account aliases and a
trusted bridge for Google's own approval prompts.

## Why official gwscli

From 1 February 2027 Google's Workspace AI Tools Addendum requires external AI agents and harnesses to reach Workspace
data through Google Workspace MCP servers or the official `gwscli`, not direct REST clients. The plugin downloads and
verifies the official binary from `dl.google.com`, pins version `1.0.24.1047115588`, and passes each account token in
`GWSCLI_OAUTH_TOKEN`. It never bundles an OAuth client.

## What you get

- 101 gwscli service commands across nine services, discovered through `catalog` and inspected live through `schema`.
- `read` for reads, and plan/commit pairs for five change classes: `write`, `send`, `share`, `delete` and `export`.
- Eight sources (four feeds and four snapshots), 29 actions with complete v2 metadata, and 69 methods in manifest v2.
- All 38 requested scopes described specifically in the presentation sidecar, with neutral and alternate-brand fixtures.
- Interactive OpenCode integration sign-in, environment access tokens, host broker tokens, and service accounts with
  domain-wide delegation.
- Deny-only recipient, path and operation policy.
- Local audit metadata retained for at most 30 days and purged for an account when it is revoked.
- Google approval prompts rendered as trusted OpenCode session forms, never answered by the model.

## Next steps

- [Install](getting-started/installation.md)
- [Quickstart](getting-started/quickstart.md)
- [Accounts](accounts.md)
- [Security](security.md)
