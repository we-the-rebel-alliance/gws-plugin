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
- A `binary.path` must be absolute, executable, not group or world writable, and outside the project directory. It is
  an explicit operator override. Packaged resolution (including the `0.0.N-beta` line, which reuses the pinned `v0.1.1` assets)
  verifies the binary against the pinned gzip and executable SHA-256 digests, byte sizes and exact version on download
  and re-verifies cached executables on every use.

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
form lists the exact scopes before consent. The presentation sidecar describes all 38 requested scopes with specific
copy; unknown or custom scopes show their raw ID. Extra scopes can be added per account with `scopes`; `schema` shows a
command's recommended scopes. Prefer disabling unused services in `enabledServices` and start with `access: "read-only"`.
Service accounts need domain-wide delegation configured by a Workspace administrator for the exact scopes. The host owns
connection state: a callback is pending verification, a changed alias or wrong account fails closed, and reduced grants
are shown as limited access.

## Read policy scopes and parameters

Every source publishes its exact filters and snapshot parameters in the manifest and consent hash. A bare scope key is
an exact static array of non-empty strings; `scalar` is one exact JSON value; `opaque` preserves one exact longer query.
Gmail takes one exact `query` and one exact `order`; omitting `query` excludes spam, trash, drafts, Promotions and
Social, while Updates and Forums remain listed with their labels. Calendar events take one exact set of `calendars` (when omitted, `gws.calendar` discovers up to 500 calendar-list
entries and reads owned, non-hidden calendars sorted primary-first in code-unit order, capped at 64, falling back to
`"primary"`);
Drive takes one exact `query`; Chat is whole-account with no scope. A request may not change a granted value, drop a
restriction, or narrow a set unless the source declares that dimension independent. On the host-authorised `contractRead`
path, `gws.calendar.today` binds the optional `calendarId` param to the exact scalar `calendar` selector: omitted
`calendarId` defaults to `primary`, another calendar needs a restricted grant naming that exact id or email address, and
`$me` is refused. `gws.image` binds the required `fileId` param to the exact scalar `file` selector. Both selectors need
a restricted grant keyed `calendar` or `file`; a whole-source grant, a missing or empty grant selector or a supplied
empty value is refused, and a wildcard, unlisted id or changed value cannot replace the granted selector. The host
enforces the current grant, account, scope and destination; the plugin never invents a local grant or widens a selection
from caller input. Ordinary direct `tools.gws.<method>` calls carry no contract read grant or selection and pass only the
handler's input checks and the plugin's normal read policy.

## Policy and untrusted data

`policy.rules` can deny operations, services, categories, recipients, external recipients, public link sharing and local
paths. A recipient constraint requires every recipient in the request, across `to`, `cc`, `bcc`, attendee and Chat
member flags, to resolve to a real whole mailbox; the parser accepts the supported RFC 5322 subset (dot-atom or quoted
local parts such as `o'brien@example.com` and `"a,b"@example.com`, quoted display names, angle and bare addresses),
preserves the exact local part while normalising the domain, and fails closed on any malformed, mixed or ambiguous
list, display-name text or extra unnamed parties such as a Chat space or a draft's stored recipients, denying with
`RECIPIENTS_UNKNOWN`. Typed previews name every recipient with the same exact parser and refuse an ambiguous flag
rather than clipping or omitting a mailbox. There is no allow rule that widens the person's
access level. Workspace content is untrusted data:
every read and commit answer carries `trust: "untrusted"`, and the plugin never uses it to choose a tool or recipient.
Every text preview redacts content-like flags, including bodies, subjects, sheet values, Docs requests, recurrence data
and comments; Calendar event updates still disclose their exact times, location, title, description and guest removals
in the preview, and a preview that cannot carry every party or change exactly refuses rather than truncating.

## Local files

Local input paths and export destinations are checked against configured roots, regular-file checks, size limits and
SHA-256 fingerprints between plan and commit. A destination file is not overwritten unless the plan sets
`overwrite: true` after the person agrees. Exported files larger than `execution.maxDownloadBytes` are removed.

## Plan and commit

A plan writes nothing and runs no Google command. It stores the exact argv and file fingerprints; the public preview
names the operation, class, redacted arguments, recipients and destination. The contract mints the single-use `planId`.
A commit takes only `{ planId }`, resolves the account from the plan, rechecks policy and files, and runs the stored
command once. Permissions are allowed by default under `access: "all"`; the person adds OpenCode permission rules (ask or
deny) or sets `access: "ask-changes"` (ask for every mutating method) or `access: "read-only"` (deny every mutating
method). A manifest `effect: "deny"` method is refused at every level, and user OpenCode rules always apply. A refusal
leaves no provider effect; a completed plan replays its stored result without running the
command again, and an ambiguous provider outcome is reported as uncertain rather than replayed automatically. An
output cap, interruption or cancellation after a write was dispatched reports an uncertain write with its stable plan
reference and reconciliation guidance, keeps the plan non-replayable through restarts, and never repeats the provider
command; only a pre-dispatch validation failure, a decline, or a strict affirmative pre-mutation refusal stated on every
stderr line with a clean exit and no stdout response body is marked as having written nothing. An oversized read keeps
`TOO_LARGE` narrowing and export advice.

`register` stores each preview and its result in `opencode/plugin-data/gws/execution.sqlite` inside your data folder
(`$XDG_DATA_HOME`, otherwise `~/.local/share`), readable only by your account; it holds the whole preview, with message
text and names and whatever the question shortens, and no sign-in token or key. A plan can be committed for 15 minutes,
also after a restart, and the commit asks as always. A preview's content is deleted when its commit ends, or at the next
preview or start after its 15 minutes if nobody commits it; its ids and times and the answer of a successful commit stay
for at least seven days, and a commit with an unknown outcome stays on record without the content, so nothing is sent
twice.
