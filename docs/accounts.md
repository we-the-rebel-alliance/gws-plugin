# Accounts

Accounts are held by the OpenCode **integration** mechanism: the plugin registers one integration per alias, `gws` for
`default` and `gws-<alias>` for another alias. OpenCode stores the credential; the plugin reads the short-lived access
token at call time and puts it only into the gwscli child environment through `GWSCLI_OAUTH_TOKEN`.

<!-- generated:accounts -->
Accounts are held by the **integration** mechanism: the plugin holds the credentials.

| Field | Type | Required |
|---|---|---|
| `mode` | `interactive` \| `access_token` \| `broker` \| `service_account` | no |
| `enabledServices` | array | no |
| `domains` | array | no |
| `access` | value | no |
| `scopes` | array | no |
| `oauthClient` | value | no |
| `redirectUri` | string | no |
| `callbackPort` | integer | no |
| `oauth` | object | no |
| `tokenEnv` | string | no |
| `credentialsFileEnv` | string | no |
| `subject` | string | no |
| `broker` | object | no |
<!-- /generated:accounts -->

## Sign in

| Alias | Integration |
|---|---|
| `default` | `gws` |
| `work` | `gws-work` |

- Interactive: run `/connect`, choose **Google Workspace** or **Google Workspace (alias)**, enter a Desktop OAuth client
  marked **Use this client for an AI-powered agent**, choose read-only or read and write, approve the exact scopes and
  confirm write access.
- From a terminal, `opencode auth login gws-work` starts the same flow.
- Headless: set `mode` to `access_token`, `service_account` or `broker` and configure the matching fields. No local
  sign-in form is registered for those aliases.

## OAuth client requirement

Google requires an OAuth client marked **Use this client for an AI-powered agent** for Workspace MCP and gwscli access.
In Google Auth Platform create a Desktop app client with that mark, and enable each service's API and its
`*mcp.googleapis.com` service in the project. The plugin never ships a client.

## Picking an account

Every method declared `accounts: "optional"` takes `account`. With one alias it may be omitted. With several aliases,
omitting it returns `ACCOUNT_REQUIRED` listing the aliases, and an unknown alias returns `ACCOUNT_UNKNOWN`. A commit
takes no account: the register runs it as the account the plan recorded.

## Status and probe

`status` lists each alias as `ready`, `needs_sign_in` or `error`, with its integration ID, owner email when known, and
scope shortfalls for interactive accounts. `probe` returns the account owner email without reading Workspace content.
`plan_revoke` and `commit_revoke` preview and revoke an interactive alias's sign-in and purge its plugin audit metadata.

## Connection screens for your app

Read `./package.json`, `./presentation.v1.json` and the exported icons from the installed package without loading the
plugin server. Check `schemaVersion` and match `provider.id` and `provider.label` to the manifest. Use the signed-in
account's granted scopes to pick descriptions from `connection.scopeDescriptions`; every scope the nine services request,
plus the identity scopes, has a specific description (38 entries, no generic placeholder), and a custom scope shows its
raw ID. The setup hint is for administrators who configure the OAuth client and the Google Cloud project.

Render the neutral and deployment-branded connection screens with the host's own branding. A callback means the
connection is still being verified; only a fresh matching host, subject, workspace, provider, alias and attempt shows
connected. A mismatched verified subject, an expired attempt, reduced scopes or a revoked grant fails closed and asks
the person to start again. The synthetic fixtures in `fixtures/presentation/` cover a neutral host, two alternate
brands and a wrong-account callback. Requested scopes are shown at review and verified granted scopes after connection;
missing scopes are reported as limited access.

```js
const { readFileSync } = require("node:fs")
const { capabilities } = require("@we-the-rebel-alliance/gws-plugin/package.json")
const presentation = require("@we-the-rebel-alliance/gws-plugin/presentation.v1.json")
const icon = readFileSync(require.resolve("@we-the-rebel-alliance/gws-plugin/icon-128.png"))
```
