# Security

## What leaves the machine

The plugin calls Google only when a tool call runs. Interactive sign-in talks to Google's OAuth endpoints. Each gwscli
command talks to Google Workspace APIs through Google's official binary. The binary download on first use or
`/gws-install` fetches the pinned gzip from the plugin's GitHub Release and verifies its size and SHA-256 before running
it. Setup itself makes no network call and downloads nothing.

The plugin writes validated CloudEvents to its local audit spool: the contract's call events plus its own
`plugin.gws.*@1` events. Those records hold codes, aliases, classes, operation ids and durations, never bodies, tokens
or file contents. Records older than 30 days are pruned. Revoking an alias deletes that alias's plugin records. gwscli
usage telemetry is disabled with `GWSCLI_TELEMETRY_ENABLED=0`.

## Credentials

- Interactive OAuth tokens live in OpenCode's integration credential store. OpenCode refreshes them. The plugin reads
  the current access token at call time and writes it only to the gwscli child environment as `GWSCLI_OAUTH_TOKEN`.
  It is never in argv, on disk, in the audit log, in status or in an error.
- `access_token` reads a token from an environment variable at call time. `service_account` reads a service-account key
  from an environment variable, signs a JWT in memory and caches the short-lived access token in memory only.
- `broker` obtains a short-lived token through the host connector-token bridge and caches it in memory only.
- Each gwscli child runs with a private temporary HOME, XDG directories and working directory, and ambient Google
  credential variables removed. Local `gwscli auth login` state is never read.
- A `binary.path` must be absolute, executable, not group or world writable, and outside the project directory. The
  packaged binary is verified against the pinned SHA-256, size and exact version on every first use.

## Google 2027 compliance

The plugin uses only Google's official `gwscli` and Google Workspace MCP-backed endpoints behind it. It does not use
community REST clients or direct REST calls. OAuth clients must be marked **Use this client for an AI-powered agent** in
Google Auth Platform and their project must enable the required product API and `*mcp.googleapis.com` services. The
plugin never ships an OAuth client.

Data and retention rules of Google's Workspace AI Tools Addendum are respected: no Workspace content is used to train,
fine-tune, build evaluation datasets, distill models or build a competing product; fixtures and tests are synthetic;
local metadata is retained at most 30 days and deleted for an alias on revocation. gwscli is the official binary from
`dl.google.com`; no Workspace data is sent anywhere except Google's APIs when a tool runs.

## Google approval prompts

Google enforces user and administrator approval policy server-side. When gwscli receives an approval requirement it
prints a prompt to stderr and waits for a choice on stdin. The plugin parses the choices and shows them in an OpenCode
session form. Only the person can answer. The model never sees a way to answer the form. If the form is cancelled, the
process stops or the answer is not a listed choice, the plugin writes `DENY_ONCE`. A declined change returns
`PERMISSION_DENIED` with the contract's final next-step sentence.

This bridge is an additional trusted surface on top of Google's policy; it does not override Google's administrator
blocks (which appear as `PERMISSION_DENIED`) and does not bypass OpenCode's own permission rules.

## Scopes and least privilege

Interactive sign-in requests the union of the scopes the pinned gwscli recommends for the account's enabled services at
the chosen access level, plus identity scopes. Read-only requests only read commands' recommended scopes. The sign-in
form lists the exact scopes before consent. Extra scopes can be added per account with `scopes`; `schema` shows a
command's recommended scopes. Prefer disabling unused services in `enabledServices` and start with `access: "read-only"`.
Service accounts need domain-wide delegation configured by a Workspace administrator for the exact scopes.

## Policy and untrusted data

`policy.rules` can deny operations, services, categories, recipients, external recipients, public link sharing and local
paths. There is no allow rule that widens the person's access level. Workspace content is untrusted data: every read and
commit answer carries `trust: "untrusted"`, and the plugin never uses it to choose a tool or recipient. Every text
preview redacts body-like flags.

## Local files

Local input paths and export destinations are checked against configured roots, regular-file checks, size limits and
SHA-256 fingerprints between plan and commit. A destination file is not overwritten unless the plan sets
`overwrite: true` after the person agrees. Exported files larger than `execution.maxDownloadBytes` are removed.

## Plan and commit

A plan writes nothing and runs no Google command. It stores the exact argv and file fingerprints; the public preview
names the operation, class, redacted arguments, recipients and destination. The contract mints the single-use `planId`.
A commit takes only `{ planId }`, resolves the account from the plan, rechecks policy and files, and runs the stored
command once. The reply to a public change is confirmed through OpenCode's permission ask or, over RPC, an answered ask
or host-signed action grant.
