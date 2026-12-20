# Architecture

## Layers

```
src/index.ts        one register call: host gate, skills, commands, provider, MCP server, handlers
src/accounts.ts     the mcp mechanism: one Gmail server per alias, the Google sign-in, token, connection, auth-state
src/skills.ts       registers every skills/<id>/SKILL.md through ctx.skill.transform
src/commands.ts     registers /gws-install through ctx.command.transform and ctx.session.synthetic
src/handlers/       one handler per method; schemas and error mapping
src/provider/       the gws client, Google's Gmail MCP endpoint and the operation pipeline
```

The handler layer knows the contract; it never spawns a process or reads a credential. The provider layer knows gws and
Google; it never registers a tool, an RPC id or a permission rule. `src/provider/domain/` holds the catalogue, policy,
recipient rules, plans, configuration, audit, error table and the Gmail operations Google's MCP server covers;
`src/provider/process/` holds the binary resolution, the child process, staging and the image fetch;
`src/provider/sources/` holds the events and snapshot readers.

## Google's Gmail MCP server

`src/provider/auth/mcp.ts` is the only place the Gmail endpoint is named. Setup registers one server per alias through
the contract's `accounts` module, then attaches the plugin's Google sign-in to the integration OpenCode gives it, in
place of the generic OAuth method. `src/provider/auth/mcp-state.ts` tracks each alias's live server status from
`ctx.mcp.list()` on startup polling and on `integration.updated` and `mcp.status.changed` events. Only the status value
is kept; the host's raw error text is never stored or echoed. Setup shares that tracker with `Runtime`, whose
`gmailOnMcp` is true only for an interactive account whose server status is `connected`, and with `status`, which adds a
shortfall on a ready Gmail account while the server is not connected.

While the server is connected, its tools are the Gmail surface for an interactive account: `read`, `plan_write`,
`plan_send` and `plan_delete` refuse an operation in `src/provider/domain/mcp.ts` and name the tool; the catalogue hides
those operations. When the server is not connected (`failed`, `needs_auth`, `pending`, `disabled` or `missing`), the
plugin keeps its own gws operations for those Gmail operations and the catalogue keeps them. `plan_export` and
`plan_admin` always keep the covered reads, because an export to a file and an admin audit are acts the server does not
offer. A headless profile keeps the plugin's own Gmail operations too, because it has no MCP sign-in.

The other Google services stay on the pinned gws executable. Google publishes one MCP server per product, and the
contract registers one server per alias; registering nine would leave eight outside the generated permission rules.
The research behind the endpoint, the tool classes and the client settings is in
[Gmail's MCP server](../reference/gmail-mcp-server.md).

## The provider client

- **Binary.** `src/provider/process/binary.ts` resolves one pinned gws 0.22.5 executable from `native/provenance.json`
  and the release manifest `manifest/native.json`, checks its SHA-256, refuses a writable or project-local copy and
  refuses a manifest whose tag is not `v<package.json version>`. The runtime supplies the access gate for operation
  calls: `access: "all"` lets the first call download it, while `ask-changes` and `read-only` refuse a download and
  name `/gws-install` or `binary.path`. Status calls the resolver directly, so it never downloads. `/gws-install`
  resolves the binary with an explicit allow gate. The package carries `manifest/native.json`, whose tag and asset
  URLs name the release tag, and its release assets carry the verified `gws-<target>.gz` files; `binary.path` can name
  a system copy instead.
- **Command catalogue.** `manifest/generated.json` is generated from the pinned gws by `npm run manifest` (cases in
  `scripts/generate-manifest.mjs`). Runtime code resolves every request to a catalogue entry before it spawns anything.
- **Process.** `src/provider/process/run.ts` spawns with an argv array and `shell: false`, with a timeout, output caps
  and the call's cancellation signal. Only this directory spawns `gws`.
- **Reads and writes.** `src/provider/operations.ts` is one pipeline: resolve → classify → policy → build → run → parse.
  A read is audited as `operation.read`; a plan runs `--dry-run` and stores the exact commit argv; a commit re-stages
  its files, applies the stored argv, audits the outcome and emits the contract's `changed` nudge.
- **Policy.** Deny-only rules constrain services, categories, operations, recipients, public sharing, file roots and
  page sizes. The admin gate is separate: `admin.enabled`, `admin.allowedServices` and a required reason on every admin
  plan.

## State and caches

- Plans live in memory, bound to the session, agent and account, for `policy.planTtlSeconds` (15 minutes by default).
  A plan commits once; a failed handler uses it up, and a refused permission releases it.
- The account's own address and the calendar day's read are kept in memory for a short time. Nothing else is cached.
- The telemetry log writes one CloudEvent (`plugin.gws.*@1`, catalogued in `telemetry/catalogue.json`) per operational
  call into the plugin's telemetry spool (`$XDG_DATA_HOME/opencode/plugin-data/gws/events.jsonl`) unless `audit.path`
  names another file. It records codes, accounts, categories, operations and durations, never a body, token or URL query.
- The gws binary and its Discovery cache live under the plugin's cache directory. A headless credentials-file account
  gets its own gws directory there.

## OpenCode APIs

The plugin uses `@opencode/plugin` 2.6.4 only: `ctx.mcp` for the Gmail server per alias and its listed status,
`ctx.integration` for the sign-in methods, credentials and auth-state reports on each server's integration,
`ctx.event.subscribe` for integration and MCP status changes, `ctx.options`, `ctx.app.version`,
`ctx.location.directory`, `ctx.skill.transform` for the packaged skills, `ctx.command.transform` and
`ctx.session.synthetic` for `/gws-install`, and `ctx.agent.list()` through the contract's `unguardedAgents`. Every door
(agent tool, Code Mode, RPC) and every permission rule comes from the contract's `register`; the plugin writes none of
them. The Gmail MCP tools get their rules from the manifest's `mcp:` rows, which the contract's access module derives
for each alias's server name. While the server is not connected, the plugin keeps its own Gmail operations and does not
name MCP tools.
