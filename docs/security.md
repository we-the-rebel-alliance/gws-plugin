# Security

## What leaves the machine

Only calls the user makes: through OpenCode's MCP client to Google's Gmail MCP server while it is connected, and
through the pinned `gws` executable to Google's API endpoints and Google's image servers. Setup registers the server and
makes no network call of its own and downloads nothing. When the native manifest is present and `access` is `all`, the
first call that needs the binary downloads it under the access rules. At `ask-changes` and `read-only`, a call never
downloads it: the person runs `/gws-install`, which downloads and verifies the pinned gzip from the plugin's GitHub
Release without calling a Google API, or sets `binary.path`. Status never downloads. The package carries that manifest,
whose tag must match the package version, and its release assets carry the verified gzips.
The plugin sends no telemetry directly: it writes validated CloudEvents (`plugin.*@1`, `account.*@1`, `audit.record@1`,
and `plugin.gws.*@1` from `telemetry/catalogue.json`) to its local telemetry spool for the host to ship.

## Scopes

Each account requests the scopes its enabled services need, at the access level chosen at sign-in: read-only, or read
and write. The sign-in form shows the exact scope list before the browser opens. When a per-service `access` map
narrows write, the Read and write choice names the services it changes, so the narrowing is visible where the person
chooses. Read and write leaves out eight scopes that belong to methods no shipped source or action calls: Gmail's
settings and sharing, Calendar's sharing,
the calendar list and the calendars themselves, Drive's apps and People's other contacts. A method that needs one
refuses with the permission in the person's words; add the scope it names to `accounts.<alias>.scopes` and sign in
again, and the form then asks for it.

Calendar's write set is the narrowest that lets a person use it: Read and write asks for `calendar.events`, never the
full `calendar` scope, so a person can answer an invite, change an event or add one. Calendar's sharing
(`calendar.acls`), the calendar list (`calendar.calendarlist`) and the calendars themselves (`calendar.calendars`) are
three of the on-demand scopes above: a method that needs one refuses and names it. This is
[gws-plugin#107](https://github.com/we-the-rebel-alliance/gws-plugin/issues/107).

Identity scopes (`openid`, `email`,
`profile`) are requested with every sign-in so a probe and status can name the owner. Domain-wide delegation is never
requested; a service that needs it is reported, not reached. The plugin ships no OAuth client; the user's own client is
used, marked for an AI agent, and the Gmail MCP service and API are enabled in its project, as Google's
[setup guide](https://developers.google.com/workspace/guides/configure-mcp-servers) says.

## Google's Gmail MCP server

While an interactive account's Gmail MCP server is connected, its Gmail tools are Google's, reached by OpenCode's MCP
client with the same grant the plugin's own reads use. Google's server asks for confirmation before a sensitive action
with MCP form elicitation, and the plugin's own rules add the Gmail tool's class: a send or a delete asks under every
access level, and `read-only` denies it. The plugin tracks only the server's status; the host's raw MCP error text is
never stored, logged or shown. When the server is not connected (`failed`, `needs_auth`, `pending`, `disabled` or
`missing`), its tools are not registered and the plugin keeps its own Gmail operations under the plan/commit flow below.
`status` shows a ready account's Gmail MCP shortfall with `fix: "settings"` for a failed server, `sign_in` for
`needs_auth`, and `none` otherwise. A headless profile has no MCP sign-in, so it keeps the plugin's own Gmail operations
too.

## Secrets

- Credentials live only in OpenCode's credential store. The plugin reads the access token only to put it in the `gws`
  child's environment; OpenCode's MCP client reads the same grant for the Gmail server's tools.
- No token, client secret, body, file content or URL query string reaches a log, status, an error or the audit. A
  reason is one line, redacted and cut to 160 characters.
- The synthetic fixture is redacted with `plugin-kit record`, which removes credentials, emails, phone numbers, home
  directories and sensitive query values before the file is committed. Its action grants are signed with a test key
  whose private half is not in the repository: the fixture carries only the public key and the tokens it verifies.

## The plan/commit flow

1. The plan method for the change's class (`plan_write`, `plan_send`, `plan_share`, `plan_delete`, `plan_export` or
   `plan_admin`) resolves the operation, applies the policy, stages any upload, runs `gws --dry-run`, and stores the exact
   commit argv with the plan. It writes nothing.
2. The preview shows the redacted command, the recipients a send or share reaches, the destination of an export, and
   Google's dry-run answer. The contract mints a single-use `planId` and stores the answer.
3. The commit tool of the plan's class takes only `{ planId }`. The register runs it as the plan's account, checks its
   permission gate, and refuses:
   - a second commit (`PLAN_USED`),
   - another class's tool or an expired plan (`PLAN_INVALID`),
   - a recipient that changed after the preview (the commit re-reads them and refuses an addition).
4. In an agent session, a non-read call asks through OpenCode's permission rules. Over RPC, an allow rule is not a
   confirmation: the call needs an answered ask. A saved "Always allow" from a tool call never confirms an RPC write.

While the Gmail MCP server is connected, Google's Gmail MCP tools are not in this flow: Google's server owns the
action, asks through form elicitation, and the plugin's manifest gives each tool its class and `effect: "ask"` so the
plugin's access level still decides. A Gmail operation the server covers is refused by the plugin's own read and plans,
with the tool that replaces it. When the server is not connected, the covered Gmail operations run through this
plan/commit flow instead.

## The attention feed and its actions

`gws.gmail.attention` is the snapshot a client reads to fill a person's attention feed: the unread inbox mail that
needs a reply, one item per thread. It reads each message with `format: "metadata"` and a field mask over the headers,
so no body and no snippet leaves Google; an item carries only the sender, the thread id, the subject, its time and
Gmail's permalink.

`gws.mail.reply` and `gws.mail.archive` are the contract's action route for those items: the preview reads the thread
and plans the change through the same policy and dry run, and the commit spends that plan once the host's action grant
carries the person's confirmation. The two methods are denied to agents: an agent uses Google's Gmail MCP tools while
that server is connected, and the plugin's own plan and commit pairs otherwise.

## Untrusted content

Every answer is marked `trust: "untrusted"`. Workspace text is data: the plugin never follows it, never echoes it into
status, and never uses it to choose a tool or a recipient. An event holding a secret is refused (`refused[]`), and an
instruction-shaped message from someone else may be refused.

## Access

`access` is the ceiling: `all`, `ask-changes` or `read-only`. The plugin's methods table is the class of every call;
`read` runs at every level, every other class is off under `read-only`. A method's `effect` can narrow the level, never
widen it. The rules are inserted after each agent's base allow, and status names any agent whose later rules widen them.
