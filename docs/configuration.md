# Configuration

Options are set in `opencode.json`. The generated table lists every option and profile field.

<!-- generated:configuration -->
| Option | Type | Default | Description |
|---|---|---|---|
| `access` | `all` \| `ask-changes` \| `read-only` | `"all"` | How much the plugin's methods may do: everything, reads without asking and changes after an ask, or reads only. |
| `accounts` | object | none | One profile per account alias. With no accounts option there is one default interactive account. |
| `allowUntestedHost` | boolean | `false` | Accepted and has no effect. The plugin starts on other OpenCode versions, and status reports them as untested. |
| `services` | array | none | The services the model may see. Default: every service the accounts enable. |
| `oauthClient` | value | none | A Google OAuth client marked Use this client for an AI-powered agent. None ships with the plugin. |
| `redirectUri` | string | none | The absolute URL Google redirects to, when the host supplies one. |
| `callbackPort` | integer | none | The local port the redirect reaches. |
| `oauth` | object | none | The OAuth redirect URI and callback port pair for a hosted sign-in, overriding redirectUri and callbackPort. |
| `connectorTokenEndpoint` | string | none | Optional host connector-token broker URL for broker-mode accounts. |
| `policy` | object | `{}` | Deny-only content, recipient and path rules. |
| `execution` | object | `{}` | Limits, timeout and allowed local file roots for gwscli runs. |
| `audit` | object | `{}` | Whether to record local audit metadata, where, and its 30-day retention. |
| `binary` | object | `{}` | An alternative official gwscli 1.0.24.1047115588 executable. With access all the pinned download runs on first use. At ask-changes or read-only, run /gws-install once or set binary.path. |
<!-- /generated:configuration -->

## Example

```json
{
  "access": "ask-changes",
  "accounts": {
    "work": {
      "mode": "interactive",
      "enabledServices": ["gmail", "calendar", "drive", "docs", "sheets"],
      "access": "write",
      "oauthClient": {
        "clientId": "1234567890-abc.apps.googleusercontent.com",
        "clientSecret": "GOCSPX-example"
      }
    },
    "headless": {
      "mode": "access_token",
      "enabledServices": ["drive"],
      "tokenEnv": "WORK_GOOGLE_ACCESS_TOKEN"
    }
  },
  "execution": {
    "allowedReadRoots": ["/home/me/Documents"],
    "allowedWriteRoots": ["/home/me/Downloads"]
  }
}
```

## Modes

- `interactive`: sign in through OpenCode with `/connect`. OpenCode holds and refreshes the OAuth credential.
- `access_token`: read a short-lived Google access token from `tokenEnv` at call time. The token must come from an
  OAuth client marked for an AI-powered agent, or from a service account with domain-wide delegation.
- `service_account`: read a service-account key JSON from `credentialsFileEnv`, impersonate `subject` through
  domain-wide delegation, and mint short-lived access tokens in memory only.
- `broker`: ask the host connector-token broker for a short-lived token. Use `broker.endpoint` or the top-level
  `connectorTokenEndpoint` when the host exposes it.

## Policy

`policy.rules` is deny-only. A rule with only selectors (`categories`, `services`, `operations`, `accounts`) denies the
matching calls. A rule with recipient or path constraints denies calls that break those constraints. Recipient rules
cover send and share operations with parseable recipients; an operation whose recipients cannot be parsed is refused
when a recipient rule applies. `allowExternalRecipients: false` needs `accounts.<alias>.domains`. Local file input needs
`execution.allowedReadRoots`; export needs `execution.allowedWriteRoots`.

## Local data

The audit log is written to `$XDG_DATA_HOME/opencode/plugin-data/gws/events.jsonl` unless `audit.path` names another
file. The plugin keeps metadata for at most 30 days and prunes older entries on startup and periodically. Revoking an
account deletes its plugin metadata entries. The log never contains message bodies, tokens or file contents.
