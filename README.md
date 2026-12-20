# Google Workspace plugin for OpenCode

<!-- header:start -->
<!-- header:meta {"title":"GWS","tagline_1":"Google Workspace in OpenCode.","tagline_2":"Gmail, Calendar, Drive, Docs and Sheets.","strip":"plugin-contract \u00b7 native gws \u00b7 OpenMono docs","licence":"MIT","lang":"TypeScript","has_release":true} -->

<div align="center">

[![ci](https://github.com/we-the-rebel-alliance/gws-plugin/actions/workflows/ci.yml/badge.svg?branch=master)](https://github.com/we-the-rebel-alliance/gws-plugin/actions/workflows/ci.yml)
[![docs](https://img.shields.io/badge/docs-mkdocs%20material-blue.svg)](https://we-the-rebel-alliance.github.io/gws-plugin/)
[![release](https://img.shields.io/github/v/release/we-the-rebel-alliance/gws-plugin?include_prereleases&label=release&logo=github)](https://github.com/we-the-rebel-alliance/gws-plugin/releases)
[![licence](https://img.shields.io/badge/licence-MIT-yellow.svg)](LICENSE)
[![runtime](https://img.shields.io/badge/runtime-TypeScript-orange.svg)](#development)

</div>

```text
  ______        ______
 / ___\ \      / / ___|
| |  _ \ \ /\ / /\___ \
| |_| | \ V  V /  ___) |
 \____|  \_/\_/  |____/

   Google Workspace in OpenCode.
   Gmail, Calendar, Drive, Docs and Sheets.
```

<div align="center">

**Google Workspace in OpenCode. Gmail, Calendar, Drive, Docs and Sheets.**
plugin-contract · native gws · OpenMono docs

[Docs](https://we-the-rebel-alliance.github.io/gws-plugin/) · [Quickstart](#30-second-start) · [Contract](docs/reference/contract.md) · [Development](#development) · [Security](https://github.com/we-the-rebel-alliance/gws-plugin/security/policy)

</div>

<!-- header:end -->

Google Workspace for OpenCode runs the official Google Workspace CLI (`gwscli`) for Gmail, Calendar, Drive, Docs,
Sheets, Slides, Chat, Tasks and People. It uses Google's agent-ready interfaces required for external AI agents from
1 February 2027: a verified official `gwscli` binary and Google OAuth tokens held by OpenCode integrations. Every change
is previewed as a plan and run only by its matching one-time commit. Several Google accounts can be signed in at once,
one per alias. The plugin ships no OAuth client and makes no runtime dependencies.

## What it does

- **Official gwscli only.** The plugin downloads the official Google Workspace CLI from `dl.google.com`, pins its
  SHA-256 and version, and passes each access token through `GWSCLI_OAUTH_TOKEN` so it never appears in argv or on disk.
- **All nine services.** Search and change Gmail, Calendar, Drive, Docs, Sheets, Slides, Chat, Tasks and People through
  the 101 commands of the pinned gwscli catalogue. Use `catalog` to find an operation id and `schema` for live flags,
  scopes and output structure.
- **Plan, then commit.** `plan_write`, `plan_send`, `plan_share`, `plan_delete` and `plan_export` preview the exact
  command, recipients and local destination. `commit_*` takes only the single-use `planId`. Export writes a local file
  only inside configured write roots.
- **Google's own approvals.** When gwscli asks for confirmation on stderr, the plugin renders the choices in a trusted
  OpenCode session form and pipes the person's answer to stdin. The model cannot answer the form.
- **Accounts through OpenCode integrations.** Interactive accounts use `/connect` or `opencode auth login gws-<alias>`;
  headless accounts use an environment token, a service-account key with domain-wide delegation, or the host
  connector-token broker.
- **Google 2027 rules.** OAuth clients are marked **Use this client for an AI-powered agent** in Google Auth Platform;
  the plugin never uses direct REST clients. Local audit metadata is kept at most 30 days and an account's metadata is
  purged on revoke. gwscli telemetry is disabled.
- **Deny-only policy.** Rules can deny service, category, operation, recipient domains, external recipients, public
  sharing or local paths. Nothing in policy can widen the person's access level.

## Contract

- **For:** Google Workspace in OpenCode through the official `gwscli`. OpenCode holds sign-in and permission boundaries;
  the plugin declares accounts and methods through `plugin-contract` v0.10.0.
- **Not for:** the OpenCode host, the plugin contract or the managed deployment repository.
- **Publishes:** GitHub Releases on the `v0.1.0` line, never npm. Each release carries the packed package, the
  `plugin-contract` conformance report, `SHA256SUMS`, the official `gwscli` binary gzip for `darwin-arm64`,
  `darwin-x64`, `linux-arm64-gnu` and `linux-x64-gnu` as `gwscli-<target>.gz`, `native.json` and
  `native-provenance.json`.
- **Consumes:** `@we-the-rebel-alliance/plugin-contract` at `v0.10.0`, OpenCode `>=2.5.1 <2.7.0` through
  `@opencode/plugin` 2.6.4, and official `gwscli` `1.0.24.1047115588` from `dl.google.com/workspace-cli`.
- **Run by:** a person installs a release tag in OpenCode; the host loads the committed `dist/index.js` and needs no
  build step.

## Connection screens

Apps can read `./package.json`, `./presentation.v1.json` and the Google provider artwork (`./icon.svg`,
`./icon-128.png`, `./icon-256.png`) without loading `./server`. See
[connection screens for your app](docs/accounts.md#connection-screens-for-your-app).

## Highlights

- **Pinned official binary.** `gwscli` 1.0.24.1047115588 is checked against its pinned SHA-256 and size; a writable or
  project-local `binary.path` is refused and nothing on `PATH` runs.
- **Live command discovery.** `catalog` lists the 101 pinned commands; `schema` runs `gwscli --help --show-scopes` and
  `--schema` for exact flags and output structure.
- **Human-in-the-loop bridge.** gwscli approval prompts become OpenCode session forms; a cancelled form or any error
  sends `DENY_ONCE`.
- **No runtime dependencies.** The built bundle is committed; Node built-ins and `@opencode/plugin` are the only imports.
- **Untrusted content.** Every read and commit answer is marked `trust: "untrusted"`.

## 30-second start

```sh
# install the plugin
opencode plugin add github:we-the-rebel-alliance/gws-plugin#v0.1.0

# open OpenCode and sign in:
# /connect -> Google Workspace (work), using a Desktop OAuth client marked for an AI-powered agent
# then ask: "What is on my calendar today?" or "Search my unread mail from this week."
opencode
```

The Google Cloud project behind the OAuth client must enable the product API and its `*mcp.googleapis.com` service
(each service's exact pair is in Google's gwscli setup guide). At `access: "ask-changes"` or `"read-only"`, run
`/gws-install` once or set `binary.path` to the official `gwscli` executable.

## Documentation

The site is at <https://we-the-rebel-alliance.github.io/gws-plugin/>. Its source is in [`docs/`](docs/index.md).

- **Getting started**: [installation](docs/getting-started/installation.md), [quickstart](docs/getting-started/quickstart.md),
  [configuration](docs/configuration.md).
- **Guides**: [accounts](docs/accounts.md), [writing changes](docs/guides/changes.md),
  [automations](docs/automations.md), [troubleshooting](docs/guides/troubleshooting.md), [security](docs/security.md).
- **Reference**: [contract](docs/reference/contract.md), [capabilities](docs/capabilities.md),
  [errors](docs/reference/errors.md).
- **Development**: [architecture](docs/development/architecture.md), [testing](docs/development/testing.md),
  [CI](docs/development/ci.md), [release](docs/development/release.md).

## Capabilities

<!-- generated:capabilities -->
### Methods

| Method | Class | Accounts | Operations |
|---|---|---|---|
| `status` | read | none | none |
| `accounts_list` | read | none | none |
| `catalog` | read | optional | none |
| `schema` | read | optional | none |
| `read` | read | optional | `calendar.get_event`, `calendar.list_calendars`, `calendar.list_events`, `calendar.search_events`, `calendar.suggest_time`, `chat.get_notification_settings`, `chat.list_memberships`, `chat.list_messages`, `chat.search_conversations`, `chat.search_messages`, `docs.read_doc`, `drive.download_file_content`, `drive.get_file_metadata`, `drive.get_file_permissions`, `drive.get_shared_drive_metadata`, `drive.list_file_revisions`, `drive.list_recent_files`, `drive.list_shared_drives`, `drive.read_file_content`, `drive.search_files`, `gmail.get_draft`, `gmail.get_message`, `gmail.get_thread`, `gmail.list_drafts`, `gmail.list_filters`, `gmail.list_labels`, `gmail.search_threads`, `people.get_user_profile`, `people.search_contacts`, `people.search_directory_people`, `sheets.get_spreadsheet`, `sheets.get_values`, `slides.read_presentation`, `slides.read_slide_page`, `slides.read_slide_page_thumbnail`, `tasks.get_task`, `tasks.list_task_lists`, `tasks.list_tasks` |
| `probe` | read | optional | `people.get_user_profile` |
| `plan_write` | read | optional | `chat.create_conversation`, `chat.mark_as_read`, `chat.mark_as_unread`, `chat.update_notification_settings`, `docs.update_doc`, `drive.copy_file`, `drive.create_file`, `drive.resolve_comment_thread`, `drive.update_file`, `drive.upload_file_revision`, `gmail.apply_sensitive_message_label`, `gmail.apply_sensitive_thread_label`, `gmail.create_draft`, `gmail.create_filter`, `gmail.create_label`, `gmail.label_message`, `gmail.label_thread`, `gmail.mark_message_spam`, `gmail.mark_thread_spam`, `gmail.unlabel_message`, `gmail.unlabel_thread`, `gmail.unmark_message_spam`, `gmail.unmark_thread_spam`, `gmail.untrash_message`, `gmail.untrash_thread`, `gmail.update_draft`, `gmail.update_label`, `gmail.update_message_labels`, `sheets.append_values`, `sheets.copy_sheet_to_another_spreadsheet`, `sheets.insert_dimension`, `sheets.update_formulas`, `sheets.update_spreadsheet`, `sheets.update_values`, `slides.update_presentation`, `tasks.complete_task`, `tasks.create_task`, `tasks.create_task_list`, `tasks.move_task`, `tasks.uncomplete_task`, `tasks.undelete_task`, `tasks.update_task`, `tasks.update_task_list` |
| `plan_send` | read | optional | `calendar.create_event`, `calendar.respond_to_event`, `calendar.update_event`, `chat.add_reaction`, `chat.send_message`, `drive.add_comment_reply`, `drive.request_access`, `gmail.forward`, `gmail.reply`, `gmail.send_message` |
| `plan_share` | read | optional | `chat.add_membership`, `chat.remove_membership`, `chat.update_membership`, `drive.share_file` |
| `plan_delete` | read | optional | `calendar.delete_event`, `drive.trash_file`, `gmail.trash_message`, `gmail.trash_thread`, `sheets.batch_clear_values`, `tasks.delete_task` |
| `plan_export` | read | optional | `drive.download_file_content` |
| `plan_revoke` | read | optional | none |
| `commit_write` | write | none | `chat.create_conversation`, `chat.mark_as_read`, `chat.mark_as_unread`, `chat.update_notification_settings`, `docs.update_doc`, `drive.copy_file`, `drive.create_file`, `drive.resolve_comment_thread`, `drive.update_file`, `drive.upload_file_revision`, `gmail.apply_sensitive_message_label`, `gmail.apply_sensitive_thread_label`, `gmail.create_draft`, `gmail.create_filter`, `gmail.create_label`, `gmail.label_message`, `gmail.label_thread`, `gmail.mark_message_spam`, `gmail.mark_thread_spam`, `gmail.unlabel_message`, `gmail.unlabel_thread`, `gmail.unmark_message_spam`, `gmail.unmark_thread_spam`, `gmail.untrash_message`, `gmail.untrash_thread`, `gmail.update_draft`, `gmail.update_label`, `gmail.update_message_labels`, `sheets.append_values`, `sheets.copy_sheet_to_another_spreadsheet`, `sheets.insert_dimension`, `sheets.update_formulas`, `sheets.update_spreadsheet`, `sheets.update_values`, `slides.update_presentation`, `tasks.complete_task`, `tasks.create_task`, `tasks.create_task_list`, `tasks.move_task`, `tasks.uncomplete_task`, `tasks.undelete_task`, `tasks.update_task`, `tasks.update_task_list` |
| `commit_send` | send | none | `calendar.create_event`, `calendar.respond_to_event`, `calendar.update_event`, `chat.add_reaction`, `chat.send_message`, `drive.add_comment_reply`, `drive.request_access`, `gmail.forward`, `gmail.reply`, `gmail.send_message` |
| `commit_share` | share | none | `chat.add_membership`, `chat.remove_membership`, `chat.update_membership`, `drive.share_file` |
| `commit_delete` | delete | none | `calendar.delete_event`, `drive.trash_file`, `gmail.trash_message`, `gmail.trash_thread`, `sheets.batch_clear_values`, `tasks.delete_task` |
| `commit_export` | export | none | `drive.download_file_content` |
| `commit_revoke` | write | none | none |

### Sources

| Source | Kind | Reads or output | Method | Cost |
|---|---|---|---|---|

### Actions

None.

### Bus events

`rpc.gws.changed`
<!-- /generated:capabilities -->

## Errors

<!-- generated:errors -->
| Code | Meaning |
|---|---|
| `NEEDS_SIGN_IN` | the account is not signed in |
| `SCOPE_MISSING` | the call needs a scope the person has not confirmed |
| `ACCOUNT_REQUIRED` | the plugin serves several accounts and the call names none |
| `ACCOUNT_UNKNOWN` | the call names an alias the plugin does not serve |
| `ACCOUNT_MISMATCH` | the item belongs to another account |
| `CURSOR_INVALID` | the cursor is malformed, or belongs to another source, account or scope |
| `CURSOR_EXPIRED` | the provider no longer keeps the history the cursor names |
| `RATE_LIMITED` | the provider asked the plugin to slow down |
| `BUDGET_EXCEEDED` | the read would cost more than the person allows |
| `SOURCE_DISABLED` | the person turned this source or action off |
| `TOO_LARGE` | the answer is larger than the source's maxBytes |
| `INPUT_INVALID` | the input does not match the method's schema |
| `SOURCE_UNKNOWN` | the plugin declares no such source |
| `SCHEMA_VIOLATION` | an answer does not keep the contract's shape |
| `PERMISSION_DENIED` | the person's grant does not cover the call, or the person declined the change |
| `PLAN_INVALID` | the plan is missing, or belongs to another method |
| `PLAN_USED` | the plan is already in flight or failed after starting |
| `GRANT_INVALID` | the action grant did not verify, or was already spent |
| `HOST_UNTESTED` | OpenCode is outside the plugin's tested range |
| `OPTIONS_INVALID` | the plugin's options do not match their schema |
| `UNAVAILABLE` | the provider could not be reached |
<!-- /generated:errors -->

## Development

```sh
npm ci --ignore-scripts
npm run fetch:gwscli
npm run check
```

`npm run check` runs brand checks, lint, typecheck, bundle, unit tests, contract conformance, host tests, pack smoke and
docs drift. See [testing](docs/development/testing.md).
