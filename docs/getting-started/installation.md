# Installation

You need OpenCode `>=2.5.1 <2.7.0`, the plugin's tested range, and Node 24. The plugin has no runtime dependency and
the built entry is committed, so the install needs no build step.

## Add the plugin

```sh
opencode plugin add github:we-the-rebel-alliance/gws-plugin#v0.0.11
```

The tag selects the exact release to install. `v0.0.11` is the latest release.

## Sign in

Each account is one OpenCode MCP server: `gws` for the default account, `gws-work` for an account named `work`. In
OpenCode, run `/connect` and choose **Google Workspace** (or **Google Workspace (work)**), paste a Desktop OAuth
client's ID and secret, choose read-only or read and write, and approve the scopes. One client can serve every alias.

Google requires two settings on that client before its Gmail MCP server accepts the token:

- in **Google Auth Platform → Clients**, select **Use this client for an AI-powered agent**;
- in the client's Google Cloud project, enable `gmailmcp.googleapis.com` with `gmail.googleapis.com`.

[Google's setup guide](https://developers.google.com/workspace/guides/configure-mcp-servers) lists the other services.
If either setting is missing, Google's Gmail MCP server fails and its tools do not register. The plugin keeps its own
Gmail operations working as fallback, and `status` shows a Gmail MCP shortfall on the ready account naming this fix:
mark the OAuth client **Use this client for an AI-powered agent**, enable `gmailmcp.googleapis.com` with
`gmail.googleapis.com`, then sign in and reload.

From a terminal, `opencode auth login gws-work` starts the same flow.

## The executable

With the default `access` of `all`, the first call that needs `gws` downloads the pinned 0.22.5 build from its release
assets and checks it against `native/provenance.json` and the release manifest `manifest/native.json`. At `ask-changes`
or `read-only`, a call does not download it: run `/gws-install` once, which downloads and verifies the binary without
calling a Google API. `binary.path` can name an absolute system copy instead. It must be a gws 0.22.5 executable that
is not group or world writable and is outside the project directory. The plugin never runs a `gws` found on `PATH`, and
it refuses a writable or project-local copy. `status` never downloads; it reports a missing or mismatched binary as a
problem.

## Several accounts

One alias per Google account, each signed in on its own:

```json
{
  "options": {
    "accounts": {
      "work": { "enabledServices": ["gmail", "calendar", "drive"] },
      "personal": { "mode": "access_token", "enabledServices": ["drive"], "tokenEnv": "GWS_PERSONAL_TOKEN" }
    }
  }
}
```

Each alias is one Gmail MCP server, `gws` for the default account and `gws-<alias>` for the others, and each is signed
in with `/connect`. A headless profile reads a credentials file or an access token from the environment variable its
profile names; it needs no browser and keeps the plugin's own Gmail operations. An interactive account whose Gmail MCP
server is not connected keeps those operations too. See [Accounts](../accounts.md) for the profile and the server
names.

## Check the sign-in

Ask OpenCode for the plugin's status, or call it in Code Mode:

```js
await tools.gws.status()
```

Every account's state is one line. An account that needs a new sign-in reads `needs_sign_in` and names the server to
choose in `/connect`. A ready account with Gmail enabled also warns when its Gmail MCP server is not connected: `fix` is
`settings` for a failed server, `sign_in` when it needs auth, and `none` while pending, disabled or missing. The
fallback works while the warning shows.

## Next

- [Quickstart](quickstart.md): the first read and the first change.
- [Configuration](../configuration.md): every option and a full example.
