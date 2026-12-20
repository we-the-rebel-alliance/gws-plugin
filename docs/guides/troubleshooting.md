# Troubleshooting

Each answer names the failure and the next step. This page covers the common ones; [Errors](../reference/errors.md)
has the shape of every code.

## The plugin does not start

- **`HOST_UNTESTED`**: the running OpenCode is outside `>=2.5.1 <2.7.0`. Install a supported release, or set
  `allowUntestedHost: true` if you accept an untested host. An in-range release such as 2.5.2 starts, and `status`
  reports it as untested.
- **`OPTIONS_INVALID`**: the options do not match their schema. The next step names the option; compare it with
  [Configuration](../configuration.md).
- **`SCHEMA_VIOLATION` from setup**: a bundled `skills/<id>/SKILL.md` has invalid YAML, or a missing name, description
  or body. The error names the file; fix it and reload the plugin.

## Sign-in

- **`NEEDS_SIGN_IN`**: run `/connect`, choose Google Workspace for the account and approve every scope.
- **`SCOPE_MISSING`**: the grant does not cover the call. The refusal carries the account and a shortfall, with one
  `fix`: `sign_in` when signing in again with the named access allows it, `settings` when the account's own options keep
  the sign-in from asking, `provider_admin` when a Workspace admin must allow it, and `none` when nothing allows it.
  For a per-service `access` map, the Read and write choice names the services it changes. `status` lists the same
  shortfalls for each ready account.
- **A scope neither choice asks for**: the call needs a scope such as Gmail settings or other contacts. The refusal
  names it; add it to `accounts.<alias>.scopes` and sign in again.
- **Google refuses the token**: the OAuth client is not marked **Use this client for an AI-powered agent**, or its
  project does not enable `gmailmcp.googleapis.com` with `gmail.googleapis.com`. The plugin's Gmail MCP server reports
  `failed`; `status` shows a Gmail MCP shortfall on the ready account with `fix: "settings"` and this next step: mark
  the OAuth client **Use this client for an AI-powered agent** in Google Auth Platform, enable
  `gmailmcp.googleapis.com` with `gmail.googleapis.com`, then sign in and reload. OpenCode's raw MCP error is never
  stored or echoed. The plugin's own gws operations keep working meanwhile. See
  [Installation](../getting-started/installation.md).
- **The Gmail MCP server needs sign-in**: `status` shows the shortfall with `fix: "sign_in"`. Run `/connect` and
  choose Google Workspace. When it is pending, disabled or missing, the shortfall has `fix: "none"` and says to read
  status and reload. Gmail mailbox operations stay on the plugin's own gws pipeline until the server reports
  `connected`.

## Accounts

- **`ACCOUNT_REQUIRED`**: more than one alias is configured and the call named none. Pass `account`; the refusal's next
  step lists the aliases.
- **`ACCOUNT_UNKNOWN`**: the alias is not one `options.accounts` declares.
- **`ACCOUNT_MISMATCH`**: the item belongs to another account. Read it with the account that owns it.

## The executable

- **`GWS_UNAVAILABLE`**: no verified gws binary is available yet, or the first-use download was refused. With
  `access: "all"` the first call downloads it. At `ask-changes` or `read-only`, run `/gws-install` once, or set
  `binary.path` to an absolute path to a gws 0.22.5 executable that is not group or world writable and is outside the
  project directory. If the release asset is missing, check `binary.path` and the release's `manifest/native.json`.
- **`BINARY_TRUST_FAILED`**: the configured `binary.path` is not a trusted 0.22.5 executable, the cached copy is
  writable or failed a trust check, or the release manifest does not name this plugin version's tag. Remove the cached
  copy under the plugin cache and run `/gws-install`, point `binary.path` at a trusted copy, or reinstall the plugin
  from a valid release.

## Changes

- **`PLAN_INVALID`**: the plan is missing, expired or belongs to another method or class. Plan again and show the new
  preview.
- **`PLAN_USED`**: the plan was already committed. Read the current state before repeating a change.
- **`PERMISSION_DENIED`**: a deny-only policy rule, the admin gate or the session's rules refused the call. Tell the
  person; do not rephrase the call to get around it.
- **`GRANT_INVALID`**: the action grant did not verify, or was already spent. The person confirms again.

## Answers

- **`RATE_LIMITED`**: Google asked the plugin to slow down. Wait, do not retry in a loop.
- **`CURSOR_INVALID`, `CURSOR_EXPIRED`**: a cursor belongs to the account, source and scope that issued it. Pass it
  with the same account, or start again without one.
- **`TOO_LARGE`**: the answer is larger than the source's `maxBytes`. Narrow the read, or export it to a file.
- **`UNAVAILABLE`**: the provider, the `gws` process or a guard failed. While an interactive account's Gmail MCP server
  is connected, a covered Gmail operation's next step names the Gmail MCP tool to call instead. When that server is not
  connected, the plugin's own gws operations run covered Gmail operations, so no MCP tool is named. Otherwise retry
  once, then read `status` and the audit log.
