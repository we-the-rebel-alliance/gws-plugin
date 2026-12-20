# Accounts

Accounts are held by the **mcp** mechanism: each alias is one OpenCode MCP server at Google's Gmail endpoint, and the
server's integration holds the OAuth grant. The plugin puts its Google sign-in on that integration, so one sign-in
serves the Gmail tools, the plugin's sources and its remaining services. The plugin never holds a token of its own.

<!-- generated:accounts -->
Accounts are held by the **mcp** mechanism: the vendor's MCP server holds them.

| Field | Type | Required |
|---|---|---|
| `mode` | `interactive` \| `credentials_file` \| `access_token` \| `broker` | no |
| `enabledServices` | array | no |
| `domains` | array | no |
| `access` | value | no |
| `scopes` | array | no |
| `oauthClient` | value | no |
| `credentialsFileEnv` | string | no |
| `tokenEnv` | string | no |
| `redirectUri` | string | no |
| `callbackPort` | integer | no |
| `oauth` | object | no |
| `broker` | object | no |
<!-- /generated:accounts -->

## Sign in

| Alias | Server |
|---|---|
| `default` | `gws` |
| `work` | `gws-work` |

- In OpenCode, run `/connect` and choose **Google Workspace** (or **Google Workspace (work)**). Paste a Desktop OAuth
  client's ID and secret, choose read-only or read and write, and approve the scopes. When a per-service `access` map
  narrows write, the Read and write choice names the services it changes, such as **Read and write for Gmail**.
- A sign-in's credential is labelled with the verified email Google returned, so `opencode auth list` shows
  `ada@example.com`; the alias stays the integration's name (`gws-work`).
- Some methods need a scope neither choice asks for, such as Gmail settings, calendar sharing, the calendar list, Drive
  apps or other contacts. The refusal names the permission and the scope; add it to the account's `scopes` and sign in
  again. Read and write asks for Calendar's `calendar.events`, so a person can answer an invite or change their own
  events; the full `calendar` scope is never requested.
- A refusal carries a shortfall: `sign_in` when signing in again allows it, `settings` when the account's options do
  not, `provider_admin` when a Workspace admin must allow it, and `none` when nothing does. `status` lists the same for
  each ready account.
- From a terminal, `opencode auth login gws-work` starts the same flow.
- Google's Gmail MCP server accepts the token only when the OAuth client is marked **Use this client for an
  AI-powered agent** in Google Auth Platform, and the client's project enables `gmailmcp.googleapis.com` with
  `gmail.googleapis.com`. See
  [Configure Google Workspace MCP servers](https://developers.google.com/workspace/guides/configure-mcp-servers).
  When the server is not connected, the plugin tracks only its status, never OpenCode's raw MCP error, and `status`
  shows a Gmail MCP shortfall on the ready account: mark the OAuth client **Use this client for an AI-powered agent**,
  enable both services, then sign in and reload. The plugin's own gws operations keep working meanwhile.
- The host gives each server a generic OAuth method; the plugin replaces it with the Google form, so the client and the
  scopes are the plugin's.
- A headless profile names `credentialsFileEnv` or `tokenEnv`; the value is read at call time and never stored. It has
  no MCP sign-in, so it keeps the plugin's own Gmail operations, and the Gmail tools ask it to sign in if called.
- An interactive account whose Gmail MCP server is pending, failed, disabled, needs sign-in or missing also keeps the
  plugin's own Gmail operations. Gmail mailbox operations are handed to Google's Gmail MCP tools only while that server
  reports `connected`.
- One OAuth client may serve every alias; set it once in `oauthClient` or paste it at the first sign-in.

## Connection screens for your app

Your app can display the provider, icon and permission descriptions without starting the plugin.
Read the metadata and artwork from the **same installed package**. This Node example works in a
CommonJS module. It loads only JSON and image bytes.

```js
const { readFileSync } = require("node:fs")
const { capabilities } = require("@we-the-rebel-alliance/gws-plugin/package.json")
const presentation = require("@we-the-rebel-alliance/gws-plugin/presentation.v1.json")
const icon = readFileSync(require.resolve("@we-the-rebel-alliance/gws-plugin/icon-128.png"))
```

Check the version and match `provider.id` and `provider.label` to `capabilities.plugin.name` and
`capabilities.plugin.title`. Each `artwork` entry indexes `capabilities.plugin.icons`.
The package exports `./icon.svg`, `./icon-128.png` and `./icon-256.png`. Use the Google mark on
a light background, with the provider name beside it. Keep your app's own name and logo separate.
For browser use, serve the PNG as a static image. Avoid inserting SVG markup into the page.

Use the active account's sign-in method and the user's access choice to determine the permission
request. Look up only those scope IDs in `connection.scopeDescriptions`. Show the raw ID when a
custom scope has no description. Google can grant fewer permissions than requested. After the host
saves the sign-in, check the account with `status` and the relevant source with `probe` before
showing it as ready.

For a managed deployment, configure the OAuth client separately from the end user's connection
screen. The setup hint is for the administrator. A broker account uses the host's managed flow
and offers no local Google form. An interactive account can still use the Desktop client form
when the host has not configured a client.

Apply your brand from trusted app settings to the steps you own. Google renders its own consent
screen. The local callback stays neutral and confirms receipt of approval after the code exchange.
It ignores any branding in the redirect URL.

## Choosing an account

Every method declared `accounts: "optional"` takes `account`. With one account it may be left out; with several,
omitting it is `ACCOUNT_REQUIRED`, whose next step lists the aliases. An unknown alias is `ACCOUNT_UNKNOWN`. A commit
takes no account: the register runs it as the account the plan recorded. A Gmail MCP tool, when its server is
connected and the tool is registered, carries its account in its server name (`gws_...` or `gws-work_...`), so it
takes no `account` input either.

## Status and probe

`status` lists every alias with `ready`, `needs_sign_in` or `error`, and its owner once a probe has answered. A ready
account also lists its shortfalls: what it cannot do yet, in the person's words, and whether a sign-in, the account's
options, a Workspace admin or nothing allows it. A ready interactive account with Gmail enabled also lists a Gmail MCP
shortfall while its Gmail MCP server is not connected: `fix: "sign_in"` when it needs auth, `fix: "settings"` when it
failed (mark the OAuth client **Use this client for an AI-powered agent** and enable `gmailmcp.googleapis.com` with
`gmail.googleapis.com`), and `fix: "none"` when it is pending, disabled or missing. The account stays ready and the
plugin's own gws operations work as fallback. `probe` returns `{ source, account, owner, scopes? }` from the verified
sign-in and reads no content. A sign-in that was revoked is `NEEDS_SIGN_IN` from the first call that needs it.
