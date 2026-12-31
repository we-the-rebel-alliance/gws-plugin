# Troubleshooting

## `GWS_UNAVAILABLE` or `/gws-install`

Run `/gws-install` in OpenCode, or set `binary.path` to the absolute path of the official `gwscli`
`1.0.24.1047115588` executable outside the project directory. At `read-only` and `ask-changes` automatic download is
disabled by design.

## `NEEDS_SIGN_IN`

Interactive: run `/connect` and choose the Google Workspace integration for the alias, or
`opencode auth login gws-<alias>`. Confirm the token has not expired and includes the scopes `schema` shows.
Headless: check that the environment variable named by `tokenEnv` or `credentialsFileEnv` is set, or the broker endpoint
is configured, for the OpenCode server process.

## Token valid but Google refuses the call

Check that the OAuth client is marked **Use this client for an AI-powered agent**, and that the Google Cloud project
enables both the product API and its `*mcp.googleapis.com` service. For Gmail, for example, the pair is
`gmail.googleapis.com` and `gmailmcp.googleapis.com`. For Tasks only `tasksmcp.googleapis.com` is required.

## `SCOPE_MISSING`

Sign in again and approve the scope, or include the scope in the externally minted token. `gwscli <service> <tool>
--show-scopes` prints the recommended minimal scopes, and `schema` returns them.

## `RATE_LIMITED`

Google Workspace quotas apply per Cloud project and product. Standard Tier provides 5,000 requests per day per project
per product with no billing account. Multi-request tools such as Gmail search can count as more than one request. Wait
for the quota window to reset or review the Workspace quota dashboard. Scaled Tier billing for Gmail, Calendar and
Drive MCP starts on 1 April 2027, with no free daily allowance on that tier.

## A change stopped at an approval prompt

The session form asks for the person's choice. If it was declined or cancelled, the change was not made and must not be
retried. If gwscli reports an administrator policy block, ask the Workspace administrator; the plugin does not bypass
it.

## `TOO_LARGE` after a write or an interrupted commit

An output cap, interruption or cancellation after a write was dispatched does not prove the change failed: the operation
may have succeeded, even when gwscli exited 0. The refusal names the stable `planId` and tells you to reconcile the
destination, such as reading the Sheet range or file, before any new plan. The recorded plan stays uncertain and is not
dispatched again, including after a restart; retrying the original plan returns `PLAN_USED`. A partial response whose
text contains a refusal word alongside an unknown outcome stays uncertain. Ordinary oversized reads keep `TOO_LARGE`
narrowing and export advice.

## Local file refused

Uploads and attachments need `execution.allowedReadRoots`; exports need `execution.allowedWriteRoots`. Paths must be
absolute and inside the allowed roots. A file that changes between plan and commit requires a new plan.
