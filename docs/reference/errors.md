# Errors

Every failure reads `CODE: What happened. Next step: What to do.` The code is stable for scripts; the next step tells a
person what to do now.

## Groups

| Group | Codes | Meaning |
|---|---|---|
| Sign-in | `NEEDS_SIGN_IN`, `SCOPE_MISSING` | the account's token is missing, invalid or lacks a scope |
| Accounts | `ACCOUNT_REQUIRED`, `ACCOUNT_UNKNOWN` | the call named no alias with several configured, or an unknown alias |
| Input | `INPUT_INVALID`, `SCHEMA_VIOLATION` | the input does not match the schema, a gwscli flag is wrong, or the answer is malformed |
| Change gates | `PLAN_INVALID`, `PLAN_USED`, `PERMISSION_DENIED`, `GRANT_INVALID` | the plan is missing, expired, used, of another class, denied by policy, the person declined, or an action grant failed |
| Limits | `RATE_LIMITED`, `TOO_LARGE` | Google quota/rate limit reached, or output/file exceeded a configured cap |
| Host | `HOST_UNTESTED`, `OPTIONS_INVALID` | OpenCode other than 2.6.7 (other releases start and `status` reports them as untested; only a missing host function refuses), or plugin options invalid |
| Provider | `UNAVAILABLE` | gwscli, the binary download, Google API or network failed |

## Google 2027 notes

`RATE_LIMITED` can come from the project's Standard Tier daily quota (5,000 requests per day per project per product) or
from per-minute limits. `NEEDS_SIGN_IN` and `SCOPE_MISSING` from an interactive account usually mean the OAuth client is
not marked for an AI-powered agent, the required product API or `*mcp.googleapis.com` service is not enabled, or the
consent did not include the scope. Correct those in Google Cloud and sign in again, or mint a new token with the scopes
`gwscli --show-scopes` reports.
