# Architecture

## Layers

```
src/index.ts          one register call: host gate, runtime, session approval bridge, integrations, commands, skills
src/accounts.ts       OpenCode integration mechanism wiring, OAuth method, token provider, connection status, revoke
src/approval.ts       trusted session-form bridge for gwscli stderr/stdin approval prompts
src/handlers/         contract methods, input/output schemas and one error mapping
src/provider/         host-agnostic runtime:
  catalogue.ts        loads the pinned gwscli command catalogue
  accounts.ts         account status, token resolution, service-account JWT minting, process execution, failure mapping
  operations.ts       resolve, validate flags, policy, plan preview, commit, export/upload checks, schema help
  policy.ts           deny-only selectors, recipient rules, public sharing, file roots
  audit.ts            30-day local metadata spool with per-account purge
  mail.ts             the two mail actions' previews and commits through plan and commit
  actions.ts          the typed actions: their operations, previews and commits through plan and commit
  sources/            the events feeds and snapshots, each one module, all through runtime.read
  auth/               Google OAuth flow, credential metadata, scopes and shortfall helpers
  process/            binary resolver, installer, private child env, HITL parser, capped process runner
  domain/             config schema, types, scopes derived from the catalogue, redirect validation, mail and calendar facts
scripts/               bundle, native binary fetch/verification, catalogue generation, capabilities and fixture generation, pack smoke
```

## Provider model

The only network path for Workspace data is the pinned official `gwscli` binary. `src/provider/process/binary.ts`
resolves a verified binary from the release manifest or an explicitly trusted `binary.path`; the runtime probes `gwscli
version` and rejects any version other than `gwscli version 1.0.24.1047115588`. `schema` runs `--help --show-scopes` and
`--schema`. Every operational command runs with an argv array, `shell: false`, a private temporary HOME/XDG/cwd, and
`GWSCLI_OAUTH_TOKEN` in the environment only. `GWSCLI_TELEMETRY_ENABLED=0` disables gwscli telemetry.

`src/provider/catalogue.ts` reads `manifest/generated.json`, produced from the pinned binary's `commands`, help and
scope output. It holds descriptions, flag names/types/required marks, categories and recommended scopes for 101 commands.

## Accounts and tokens

The manifest declares `accounts.via: "integration"`. `registerAccounts` from plugin-contract creates one integration per
alias (`gws`, `gws-<alias>`) and attaches the plugin's Google OAuth method for interactive profiles. OpenCode stores and
refreshes tokens. At call time the token provider reads the active OAuth credential, or a broker token, or an
environment access token, or mints a service-account domain-wide delegation token in memory. Tokens never reach argv,
disk, status, audit records or errors.

## Plans and commits

A plan is pure preview: validate operation, flags, service visibility and policy; check upload files/export destination;
build a redacted argv preview and recipient summary; return the exact argv and file fingerprints as private plan data.
The contract register mints the single-use `planId` and stores the answer. A commit receives `call.plan`, rechecks the
category, account, policy, files and destination, runs the exact stored argv, parses stdout, and for an export returns
the file path, size and SHA-256. The commit handler emits `changed` after success.

## Approvals

gwscli writes approval prompts to stderr and reads a choice identifier from stdin. `process/run.ts` watches stderr for
an `(Options: ...)` prompt, parses identifiers and calls the approval handler with the prompt and choices. The handler
creates an OpenCode session form (`ctx.session.form.create`), polls it, and returns the person's selected identifier;
otherwise it returns `DENY_ONCE`. The runner writes the choice to stdin. A declined decision marks the result and maps
to `PERMISSION_DENIED` with the contract's final next-step sentence.

## Local data

The audit spool writes CloudEvents (`plugin.gws.plugin_loaded@1`, `plugin.gws.operation_read@1`,
`plugin.gws.operation_plan@1`, `plugin.gws.operation_commit@1`) to
`$XDG_DATA_HOME/opencode/plugin-data/gws/events.jsonl` unless `audit.path` is set. Startup and hourly pruning remove
entries older than 30 days; revoke removes that alias's `plugin.gws.*` entries while leaving contract call telemetry.

## OpenCode APIs

The plugin uses only `@opencode/plugin` 2.6.7: `ctx.integration` for account sign-in, connections and auth state,
`ctx.session.form` for trusted human approval, `ctx.command.transform` and `ctx.session.synthetic` for `/gws-install`,
`ctx.skill.transform` for packaged skills, `ctx.location.directory`, `ctx.app.version`, and `ctx.options`. All tools,
Code Mode entries and RPC methods come from plugin-contract's `register`.
