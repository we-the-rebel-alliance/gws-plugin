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
- **Feeds and snapshots.** Four events sources (`gws.gmail`, `gws.calendar`, `gws.chat`, `gws.drive`) list a service as
  contract events through a cursor bound to the account and exact scope, and six snapshots (`gws.gmail.attention`,
  `gws.calendar.today`, `gws.image`, `gws.doc`, `gws.tasks`, `gws.people`) read the latest state on demand with exact scope-bound selectors
  (`calendarId` defaults to `primary`; no `$me` expansion; `gws.doc` reads Drive files through `drive.read_file_content`). Every source read uses the contract `read` door, so it passes the same
  policy, audit and token handling as any other read.
- **Typed actions on top.** Twenty-four typed actions, such as `gws.mail.reply`, `gws.calendar.rsvp`, `gws.calendar.propose-time`, `gws.chat.send`,
  `gws.tasks.complete`, `gws.drive.share`, `gws.sheets.append` and `gws.slides.update`, preview and commit one named act backed by
  `runtime.plan` and `runtime.commit`, so they inherit the same policy, recipient rules, audit, and Google's own
  approval. Each preview writes nothing and each commit takes only its `planId`.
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
  the plugin declares accounts, 75 methods, 10 sources and 30 actions through `plugin-contract` v0.8.3 using
  capabilities manifest version 2.
- **Not for:** the OpenCode host, the plugin contract or the managed deployment repository.
- **Publishes:** GitHub Releases, never npm. Each stable release carries the packed package, the
  `plugin-contract` conformance report, `SHA256SUMS`, the official `gwscli` binary gzip for `darwin-arm64`,
  `darwin-x64`, `linux-arm64-gnu` and `linux-x64-gnu` as `gwscli-<target>.gz`, `native.json` and
  `native-provenance.json`. The pinned `gwscli` files for release `v0.1.4` are listed in
  `manifest/native.json` and `native/pins.json`, and checks both the compressed download and the decompressed
  executable against those SHA-256 digests and byte sizes (including on cache reads). `binary.path` remains supported.
- **Consumes:** `@we-the-rebel-alliance/plugin-contract` at `v0.8.3`, the exact OpenCode `2.6.7` host through
  `@opencode/plugin` 2.6.7 and `@opencode/sdk` 2.6.7, and official `gwscli` `1.0.24.1047115588` from `dl.google.com/workspace-cli`.
- **Run by:** a person installs a release tag in OpenCode; the host loads the committed `dist/index.js` and needs no
  build step.

## Highlights

- **Pinned official binary.** `gwscli` 1.0.24.1047115588 is checked against its pinned SHA-256 and size; a writable or
  project-local `binary.path` is refused and nothing on `PATH` runs.
- **Live command discovery.** `catalog` lists the 101 pinned commands with each command's effective category paths and
  conditions; `schema` runs `gwscli --help --show-scopes` and `--schema` for exact flags, output structure and the same
  paths.
- **Human-in-the-loop bridge.** gwscli approval prompts become OpenCode session forms; a cancelled form or any error
  sends `DENY_ONCE`.
- **No runtime dependencies.** The built bundle is committed; Node built-ins and `@opencode/plugin` are the only imports.
- **Untrusted content.** Every read and commit answer is marked `trust: "untrusted"`.

## 30-second start

```sh
# install the plugin
opencode plugin add github:we-the-rebel-alliance/gws-plugin#v0.1.4

# open OpenCode and sign in:
# /connect -> Google Workspace (work), using a Desktop OAuth client marked for an AI-powered agent
# then ask: "What is on my calendar today?" or "Search my unread mail from this week."
opencode
```

`v0.1.4` targets OpenCode 2.6.7.

The Google Cloud project behind the OAuth client must enable the product API and its `*mcp.googleapis.com` service
(each service's exact pair is in Google's gwscli setup guide). At `access: "ask-changes"` or `"read-only"`, run
`/gws-install` once or set `binary.path` to the official `gwscli` executable.

## Documentation

The site is at <https://we-the-rebel-alliance.github.io/gws-plugin/>. Its source is in [`docs/`](docs/index.md).

- **Getting started**: [installation](docs/getting-started/installation.md), [quickstart](docs/getting-started/quickstart.md),
  [configuration](docs/configuration.md).
- **Guides**: [accounts](docs/accounts.md), including [connection screens for your app](docs/accounts.md#connection-screens-for-your-app),
  [writing changes](docs/guides/changes.md), [automations](docs/automations.md),
  [troubleshooting](docs/guides/troubleshooting.md), [security](docs/security.md).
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
| `accounts_add` | admin | none | none |
| `accounts_remove` | admin | none | none |
| `catalog` | read | optional | none |
| `schema` | read | optional | none |
| `read` | read | optional | `calendar.get_event`, `calendar.list_calendars`, `calendar.list_events`, `calendar.search_events`, `calendar.suggest_time`, `chat.get_notification_settings`, `chat.list_memberships`, `chat.list_messages`, `chat.search_conversations`, `chat.search_messages`, `docs.read_doc`, `drive.download_file_content`, `drive.get_file_metadata`, `drive.get_file_permissions`, `drive.get_shared_drive_metadata`, `drive.list_file_revisions`, `drive.list_recent_files`, `drive.list_shared_drives`, `drive.read_file_content`, `drive.search_files`, `gmail.get_draft`, `gmail.get_message`, `gmail.get_thread`, `gmail.list_drafts`, `gmail.list_filters`, `gmail.list_labels`, `gmail.search_threads`, `people.get_user_profile`, `people.search_contacts`, `people.search_directory_people`, `sheets.get_spreadsheet`, `sheets.get_values`, `slides.read_presentation`, `slides.read_slide_page`, `slides.read_slide_page_thumbnail`, `tasks.get_task`, `tasks.list_task_lists`, `tasks.list_tasks` |
| `probe` | read | optional | `people.get_user_profile` |
| `events_list` | read | optional | `chat.list_messages`, `chat.search_conversations`, `calendar.list_calendars`, `calendar.list_events`, `drive.search_files`, `gmail.get_thread`, `gmail.search_threads` |
| `gmail_attention` | read | optional | `gmail.get_thread`, `gmail.search_threads` |
| `calendar_today` | read | optional | `calendar.list_calendars`, `calendar.list_events` |
| `images_read` | read | optional | `drive.download_file_content`, `drive.get_file_metadata` |
| `doc_read` | read | optional | `drive.read_file_content` |
| `tasks_list` | read | optional | `tasks.list_tasks` |
| `people_list` | read | optional | `people.search_contacts` |
| `plan_write` | read | optional | `chat.mark_as_read`, `chat.mark_as_unread`, `chat.update_notification_settings`, `docs.update_doc`, `drive.copy_file`, `drive.create_file`, `drive.resolve_comment_thread`, `drive.update_file`, `drive.upload_file_revision`, `gmail.create_draft`, `gmail.create_filter`, `gmail.create_label`, `gmail.label_message`, `gmail.label_thread`, `gmail.mark_message_spam`, `gmail.mark_thread_spam`, `gmail.unlabel_message`, `gmail.unlabel_thread`, `gmail.unmark_message_spam`, `gmail.unmark_thread_spam`, `gmail.untrash_message`, `gmail.untrash_thread`, `gmail.update_draft`, `gmail.update_label`, `gmail.update_message_labels`, `sheets.append_values`, `sheets.copy_sheet_to_another_spreadsheet`, `sheets.insert_dimension`, `sheets.update_formulas`, `sheets.update_spreadsheet`, `sheets.update_values`, `slides.update_presentation`, `tasks.complete_task`, `tasks.create_task`, `tasks.create_task_list`, `tasks.move_task`, `tasks.uncomplete_task`, `tasks.undelete_task`, `tasks.update_task`, `tasks.update_task_list` |
| `commit_write` | write | none | `chat.mark_as_read`, `chat.mark_as_unread`, `chat.update_notification_settings`, `docs.update_doc`, `drive.copy_file`, `drive.create_file`, `drive.resolve_comment_thread`, `drive.update_file`, `drive.upload_file_revision`, `gmail.create_draft`, `gmail.create_filter`, `gmail.create_label`, `gmail.label_message`, `gmail.label_thread`, `gmail.mark_message_spam`, `gmail.mark_thread_spam`, `gmail.unlabel_message`, `gmail.unlabel_thread`, `gmail.unmark_message_spam`, `gmail.unmark_thread_spam`, `gmail.untrash_message`, `gmail.untrash_thread`, `gmail.update_draft`, `gmail.update_label`, `gmail.update_message_labels`, `sheets.append_values`, `sheets.copy_sheet_to_another_spreadsheet`, `sheets.insert_dimension`, `sheets.update_formulas`, `sheets.update_spreadsheet`, `sheets.update_values`, `slides.update_presentation`, `tasks.complete_task`, `tasks.create_task`, `tasks.create_task_list`, `tasks.move_task`, `tasks.uncomplete_task`, `tasks.undelete_task`, `tasks.update_task`, `tasks.update_task_list` |
| `plan_send` | read | optional | `calendar.create_event`, `calendar.respond_to_event`, `calendar.update_event`, `chat.add_reaction`, `chat.send_message`, `drive.add_comment_reply`, `drive.request_access`, `gmail.forward`, `gmail.reply`, `gmail.send_message` |
| `commit_send` | send | none | `calendar.create_event`, `calendar.respond_to_event`, `calendar.update_event`, `chat.add_reaction`, `chat.send_message`, `drive.add_comment_reply`, `drive.request_access`, `gmail.forward`, `gmail.reply`, `gmail.send_message` |
| `plan_share` | read | optional | `chat.add_membership`, `chat.create_conversation`, `chat.remove_membership`, `chat.update_membership`, `drive.share_file`, `drive.update_file` |
| `commit_share` | share | none | `chat.add_membership`, `chat.create_conversation`, `chat.remove_membership`, `chat.update_membership`, `drive.share_file`, `drive.update_file` |
| `plan_delete` | read | optional | `calendar.delete_event`, `drive.trash_file`, `gmail.apply_sensitive_message_label`, `gmail.apply_sensitive_thread_label`, `gmail.trash_message`, `gmail.trash_thread`, `sheets.batch_clear_values`, `tasks.delete_task` |
| `commit_delete` | delete | none | `calendar.delete_event`, `drive.trash_file`, `gmail.apply_sensitive_message_label`, `gmail.apply_sensitive_thread_label`, `gmail.trash_message`, `gmail.trash_thread`, `sheets.batch_clear_values`, `tasks.delete_task` |
| `plan_export` | read | optional | `drive.download_file_content` |
| `commit_export` | export | none | `drive.download_file_content` |
| `plan_revoke` | read | optional | none |
| `commit_revoke` | write | none | none |
| `plan_reply_mail` | read | optional | `gmail.reply` |
| `reply_mail` | send | none | `gmail.reply` |
| `plan_archive_mail` | read | optional | `gmail.unlabel_thread` |
| `archive_mail` | write | none | `gmail.unlabel_thread` |
| `plan_send_mail` | read | optional | `gmail.send_message` |
| `send_mail` | send | none | `gmail.send_message` |
| `plan_forward_mail` | read | optional | `gmail.forward` |
| `forward_mail` | send | none | `gmail.forward` |
| `plan_draft_mail` | read | optional | `gmail.create_draft` |
| `draft_mail` | write | none | `gmail.create_draft` |
| `plan_label_mail` | read | optional | `gmail.label_thread` |
| `label_mail` | write | none | `gmail.label_thread` |
| `plan_trash_mail` | read | optional | `gmail.trash_thread` |
| `trash_mail` | delete | none | `gmail.trash_thread` |
| `plan_calendar_rsvp` | read | optional | `calendar.respond_to_event` |
| `calendar_rsvp` | send | none | `calendar.respond_to_event` |
| `plan_calendar_propose_time` | read | optional | `calendar.respond_to_event` |
| `calendar_propose_time` | send | none | `calendar.respond_to_event` |
| `plan_calendar_event_create` | read | optional | `calendar.create_event` |
| `calendar_event_create` | send | none | `calendar.create_event` |
| `plan_calendar_event_update` | read | optional | `calendar.update_event` |
| `calendar_event_update` | send | none | `calendar.update_event` |
| `plan_calendar_event_delete` | read | optional | `calendar.delete_event` |
| `calendar_event_delete` | delete | none | `calendar.delete_event` |
| `plan_chat_send` | read | optional | `chat.send_message` |
| `chat_send` | send | none | `chat.send_message` |
| `plan_chat_react` | read | optional | `chat.add_reaction` |
| `chat_react` | send | none | `chat.add_reaction` |
| `plan_chat_mark_read` | read | optional | `chat.mark_as_read` |
| `chat_mark_read` | write | none | `chat.mark_as_read` |
| `plan_tasks_create` | read | optional | `tasks.create_task` |
| `tasks_create` | write | none | `tasks.create_task` |
| `plan_tasks_complete` | read | optional | `tasks.complete_task` |
| `tasks_complete` | write | none | `tasks.complete_task` |
| `plan_tasks_delete` | read | optional | `tasks.delete_task` |
| `tasks_delete` | delete | none | `tasks.delete_task` |
| `plan_drive_share` | read | optional | `drive.share_file` |
| `drive_share` | share | none | `drive.share_file` |
| `plan_drive_comment` | read | optional | `drive.add_comment_reply` |
| `drive_comment` | send | none | `drive.add_comment_reply` |
| `plan_drive_trash` | read | optional | `drive.trash_file` |
| `drive_trash` | delete | none | `drive.trash_file` |
| `plan_docs_update` | read | optional | `docs.update_doc` |
| `docs_update` | write | none | `docs.update_doc` |
| `plan_sheets_append` | read | optional | `sheets.append_values` |
| `sheets_append` | write | none | `sheets.append_values` |
| `plan_slides_update` | read | optional | `slides.update_presentation` |
| `slides_update` | write | none | `slides.update_presentation` |

### Sources

| Source | Kind | Reads or output | Method | Category | Private | Operations | Cost |
|---|---|---|---|---|---|---|---|
| `gws.gmail` | events | `message` | `events_list` | email | true | `gmail.get_thread`, `gmail.search_threads` | free |
| `gws.gmail.attention` | snapshot | `inbox` | `gmail_attention` | email | true | `gmail.get_thread`, `gmail.search_threads` | free |
| `gws.calendar` | events | `event` | `events_list` | calendar | true | `calendar.list_calendars`, `calendar.list_events` | free |
| `gws.calendar.today` | snapshot | `agenda` | `calendar_today` | calendar | true | `calendar.list_calendars`, `calendar.list_events` | free |
| `gws.image` | snapshot | `image` | `images_read` | file | true | `drive.download_file_content`, `drive.get_file_metadata` | free |
| `gws.doc` | snapshot | `note` | `doc_read` | document | true | `drive.read_file_content` | free |
| `gws.chat` | events | `message` | `events_list` | chat | true | `chat.list_messages`, `chat.search_conversations` | free |
| `gws.drive` | events | `file` | `events_list` | file | true | `drive.search_files` | free |
| `gws.tasks` | snapshot | `list` | `tasks_list` | work | true | `tasks.list_tasks` | free |
| `gws.people` | snapshot | `table` | `people_list` | work | true | `people.search_contacts` | free |

### Actions

| Action | Effects | Preview | Commit |
|---|---|---|---|
| `gws.write` | local | `plan_write` | `commit_write` |
| `gws.send` | notify | `plan_send` | `commit_send` |
| `gws.share` | notify | `plan_share` | `commit_share` |
| `gws.delete` | irreversible | `plan_delete` | `commit_delete` |
| `gws.export` | local | `plan_export` | `commit_export` |
| `gws.revoke` | local | `plan_revoke` | `commit_revoke` |
| `gws.mail.reply` | notify | `plan_reply_mail` | `reply_mail` |
| `gws.mail.archive` | local | `plan_archive_mail` | `archive_mail` |
| `gws.mail.send` | notify | `plan_send_mail` | `send_mail` |
| `gws.mail.forward` | notify | `plan_forward_mail` | `forward_mail` |
| `gws.mail.draft` | local | `plan_draft_mail` | `draft_mail` |
| `gws.mail.label` | local | `plan_label_mail` | `label_mail` |
| `gws.mail.trash` | irreversible | `plan_trash_mail` | `trash_mail` |
| `gws.calendar.rsvp` | notify | `plan_calendar_rsvp` | `calendar_rsvp` |
| `gws.calendar.propose-time` | notify | `plan_calendar_propose_time` | `calendar_propose_time` |
| `gws.calendar.event-create` | notify | `plan_calendar_event_create` | `calendar_event_create` |
| `gws.calendar.event-update` | notify | `plan_calendar_event_update` | `calendar_event_update` |
| `gws.calendar.event-delete` | irreversible | `plan_calendar_event_delete` | `calendar_event_delete` |
| `gws.chat.send` | notify | `plan_chat_send` | `chat_send` |
| `gws.chat.react` | notify | `plan_chat_react` | `chat_react` |
| `gws.chat.mark-read` | local | `plan_chat_mark_read` | `chat_mark_read` |
| `gws.tasks.create` | local | `plan_tasks_create` | `tasks_create` |
| `gws.tasks.complete` | local | `plan_tasks_complete` | `tasks_complete` |
| `gws.tasks.delete` | irreversible | `plan_tasks_delete` | `tasks_delete` |
| `gws.drive.share` | notify | `plan_drive_share` | `drive_share` |
| `gws.drive.comment` | notify | `plan_drive_comment` | `drive_comment` |
| `gws.drive.trash` | irreversible | `plan_drive_trash` | `drive_trash` |
| `gws.docs.update` | local | `plan_docs_update` | `docs_update` |
| `gws.sheets.append` | local | `plan_sheets_append` | `sheets_append` |
| `gws.slides.update` | local | `plan_slides_update` | `slides_update` |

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
| `NOT_FOUND` | the requested item does not exist |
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

## Release

A release is an annotated tag `v<version>` on a green commit of `master`. The version and the `CHANGELOG.md` section are
prepared in a release pull request, and `.github/workflows/release.yml` calls the reusable plugin release workflow at
`676c58ee37ae4d3661ffca68150f37bfe84adabc`. Releases are not published to npm; a consumer pins
`github:we-the-rebel-alliance/gws-plugin#v0.1.4`. The native job attaches the pinned official `gwscli` assets from
`manifest/native.json`. The steps are in [release](docs/development/release.md).

## Licence

MIT. See [LICENSE](LICENSE).
