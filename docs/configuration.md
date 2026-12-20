# Configuration

The plugin's options are validated at setup. `access`, `accounts` and `allowUntestedHost` are the contract's; the rest
are gws-specific.

<!-- generated:configuration -->
| Option | Type | Default | Description |
|---|---|---|---|
| `access` | `all` \| `ask-changes` \| `read-only` | `"all"` | How much the plugin's methods may do: everything, reads without asking and changes after an ask, or reads only. |
| `accounts` | object | none | One profile per account alias. With no accounts option there is one default account. |
| `allowUntestedHost` | boolean | `false` | Start outside the tested OpenCode range. |
| `services` | array | none | The services the model may see, such as gmail or drive. Default: every service the accounts enable. |
| `oauthClient` | value | none | A Google OAuth client: a Desktop app's ID and secret, or Google's downloaded client JSON. None ships with the plugin. |
| `redirectUri` | string | none | The absolute URL Google redirects to, when the host supplies one. |
| `callbackPort` | integer | none | The local port the redirect reaches. |
| `oauth` | object | none | Optional OAuth redirect settings when OpenCode runs on a remote host whose HTTPS proxy forwards callbacks to `127.0.0.1:<callbackPort>`. |
| `connectorTokenEndpoint` | string | none | Optional host connector-token broker URL for broker-mode accounts. |
| `policy` | object | `{}` | Deny-only content and recipient rules, and how long a plan stays committable. |
| `execution` | object | `{}` | Limits and the timeout for gws runs and file transfers. |
| `audit` | object | `{}` | Whether to record one JSON line per call, and where. |
| `binary` | object | `{}` | An alternative gws 0.22.5 executable. With access all the pinned download runs on first use. At ask-changes or read-only, run /gws-install once or set binary.path. |
| `admin` | object | `{}` | Allow admin-class operations, require a reason, and choose the admin services. |
<!-- /generated:configuration -->

## The executable and access

With `access: "all"` (the default), the first call that needs `gws` downloads the pinned 0.22.5 executable into the
plugin's cache and verifies it. At `ask-changes` or `read-only`, calls do not download it: run `/gws-install` once, or
set `binary.path` to an absolute path to a gws 0.22.5 executable that is not group or world writable and is outside the
project directory. Status never downloads and reports a missing or mismatched binary as a problem.

## A redirect for a remote host, from the environment

`GWS_OAUTH_REDIRECT_URI` and `GWS_OAUTH_CALLBACK_PORT` set the same pair as `redirectUri` and `callbackPort`, for a
deployment that would rather configure them in the environment than in `opencode.json`.

- **Both or neither.** The two are read only as a pair. When only one is set, or a value is malformed, setup fails
  with `OPTIONS_INVALID` and a next step that names both variables; a variable set to the empty string counts as unset.
- **`GWS_OAUTH_REDIRECT_URI`** must be a valid redirect URL: an absolute `https:` URL, or an `http:` URL whose host is
  `127.0.0.1`, `[::1]` or `localhost`. It must carry no user name, no password and no fragment.
- **`GWS_OAUTH_CALLBACK_PORT`** must be a whole number from 1 to 65535, the local port the forwarded callback reaches.
- **The plugin options win.** The environment is read only when neither `redirectUri` nor `callbackPort` is set on its
  scope. An explicit top-level `redirectUri`/`callbackPort` (or top-level `oauth`) turns the environment off, and so does
  an account's own `accounts.<alias>.redirectUri`/`callbackPort` (or `accounts.<alias>.oauth`) for that account. A
  half-set environment pair is still an error once it is read, because half a redirect is never what was meant.

```sh
GWS_OAUTH_REDIRECT_URI=https://gws.example.test/oauth/google
GWS_OAUTH_CALLBACK_PORT=8766
```

The listener answers three paths on the loopback port: the redirect's own pathname, `/callback`, and `/`. The last two
are always accepted so a reverse proxy that terminates TLS and forwards to `/` or `/callback` still completes the
sign-in; any other path is answered `404`.

## Examples

One interactive account with the default services:

```json
{
  "plugins": [{ "package": "github:we-the-rebel-alliance/gws-plugin#v0.0.11" }]
}
```

Two accounts, a narrower service list, and changes that ask first:

```json
{
  "plugins": [
    {
      "package": "github:we-the-rebel-alliance/gws-plugin#v0.0.11",
      "options": {
        "access": "ask-changes",
        "services": ["gmail", "calendar", "drive"],
        "accounts": {
          "work": { "enabledServices": ["gmail", "calendar", "drive"] },
          "personal": { "mode": "access_token", "enabledServices": ["drive"], "tokenEnv": "GWS_PERSONAL_TOKEN" }
        }
      }
    }
  ]
}
```

A deny-only recipient rule:

```json
{
  "options": {
    "policy": {
      "rules": [
        { "id": "internal-only", "effect": "deny", "categories": ["send", "share"], "allowedRecipientDomains": ["example.com"] }
      ]
    }
  }
}
```
