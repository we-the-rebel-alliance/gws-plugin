# Capabilities

Every method and bus event the manifest declares.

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

## Method notes

- `status` reports plugin state, the host version, every account alias with its integration ID and sign-in state, and
  unguarded agents. It never calls Google.
- `accounts_list` lists connected aliases with their email, label, granted scopes and active state.
- `catalog` searches the pinned official gwscli command catalogue (101 commands across nine services). It filters to the
  account's enabled services and the plugin's visible services, and a category filter uses the effective operation
  paths rather than only the static class. Every entry carries its `paths`; when inputs are still unknown, each path
  gives its condition and plan and commit tools. `drive.download_file_content` is `read` without a `destinationPath`
  and `export` with a non-empty one. `drive.update_file` is `write` for a rename or metadata update only, and `share`
  with a non-empty `parentId` or with `writersCanShare` or `inheritedPermissionsDisabled` present, including explicit
  `false`. Empty `destinationPath` and `parentId` values are treated as absent and omitted before preview and
  dispatch. A wrong plan or commit class still refuses with `PLAN_INVALID`.
- `schema` returns live gwscli flags, required flags, recommended scopes, `--help` text, `--schema` output and the same
  category `paths` for one operation.
- `read` runs one read-only command and returns parsed JSON or plain text, capped by `execution.maxInlineBytes`.
- `probe` returns the account owner's email without reading Workspace content.
- `events_list` lists one events source as contract events, oldest first, through a cursor bound to the plugin, source,
  account and exact scope. A call names a `source` (`gmail`, `calendar`, `chat` or `drive`), and optionally a `cursor`,
  a `since`, a `limit` and the source's `scope`. Gmail's scope is one exact opaque search `query` and one exact scalar
  `order` (`newest` or `oldest`); omitting the Gmail `query` excludes spam, trash, drafts, Promotions and Social, while
  Updates and Forums remain listed with their labels. Drive's is one exact opaque `query`; Calendar's is an exact
  non-empty set of `calendars` (when omitted, `gws.calendar` discovers up to 5 pages of 100 calendar-list entries and
  walks all owned, non-hidden calendars sorted primary-first in code-unit order, capped at 64, falling back to
  `"primary"`); Chat reads the whole account and declares no scope. A changed value, narrower set unless
  declared independent, or unknown key is refused, and a whole grant does not add a scope. A cursor another account or
  scope issued is refused with `CURSOR_INVALID`; a thread holding a secret is refused for good in `refused[]`; a thread
  Google failed this time is `failed[]` and the page holds the caller's cursor back, on the first page and on a
  trimmed page too, so the next call reads it again. Gmail adds a server-side `after:` lower bound (wrapping `OR` and `|`
  queries so precedence stays intact), keeps its window across
  pages and retries, passes `includeTrash: true` for explicit positive, unquoted, non-negated `in:trash` or `in:anywhere`
  queries, and advances to `Math.max(since, walkStartedAt - 60s)` once drained; Calendar reads `[now - 1d, now + 7d]`
  first when `since` precedes `now - 1d`, then walks backwards in seven-day chunks down to `since` (delivering
  boundary-spanning events in both adjacent chunks) before restarting a fresh window from a drained cursor; and Chat
  preserves the full remaining conversation frontier
  and a bounded membership digest of every covered conversation page through the current page, so a reordered list on
  the same page neither skips a conversation nor replays a message token against another. On resume it re-verifies the
  whole covered prefix and refuses a changed covered page, a repeated, cycling or no-progress page token, an oversized
  page, frontier or prefix, or a legacy positional cursor with `CURSOR_INVALID` or `UNAVAILABLE` rather than skipping
  a conversation. A hydrated Gmail thread must match the requested thread id and be readable; an unreadable or
  mismatched thread is reported as failed and the cursor is held back.
- `gmail_attention`, `calendar_today`, `images_read`, `doc_read`, `tasks_list` and `people_list` read the snapshot
  sources: the unread inbox threads that need a reply, today's events on one calendar in its own time zone, one picture
  as a data URI, one document as a markdown note, the open tasks and the account's Google contacts as a table, each as
  the contract's declared output. `images_read` requires the `fileId` param; `calendar_today` accepts an optional
  `calendarId` param, `primary` by default, and refuses `$me`. On the host-authorised `contractRead` path, the host binds
  `calendarId` to the exact scalar `calendar` selector and `fileId` to the exact scalar `file` selector: the resolved
  value must match the restricted grant, and a whole-source grant, missing or empty grant selector or supplied empty
  value is refused. A wildcard, unlisted id or changed value cannot replace the granted selector. Ordinary direct
  `tools.gws.<method>` calls do not check a contract read grant or restricted selection; the handlers apply their input checks
  and read only the selected calendar or file.
- `plan_write`, `plan_send`, `plan_share`, `plan_delete` and `plan_export` each preview one class without contacting
  Google. The commit tool with the matching name runs the stored plan with the plan's `planId`.
- The typed actions each preview and commit one named act backed by `runtime.plan` and `runtime.commit`:
  `gws.mail.reply`, `gws.mail.archive`, `gws.mail.send`, `gws.mail.forward`, `gws.mail.draft`, `gws.mail.label`,
  `gws.mail.trash`, `gws.calendar.rsvp`, `gws.calendar.propose-time`, `gws.calendar.event-create`,
  `gws.calendar.event-update`, `gws.calendar.event-delete`, `gws.chat.send`, `gws.chat.react`, `gws.chat.mark-read`,
  `gws.tasks.create`,
  `gws.tasks.complete`, `gws.tasks.delete`, `gws.drive.share`, `gws.drive.comment`, `gws.drive.trash`, `gws.docs.update`,
  `gws.sheets.append` and `gws.slides.update`. Each preview writes nothing and names the same fields a person confirms; each commit takes only
  the `planId` its preview answered and inherits the plugin's policy, recipient rules, audit, and Google's own human
  approval. A preview names every recipient and change exactly or refuses rather than cutting the list or text short:
  Chat send and react previews carry the exact message text and target, Tasks delete names a recurring-series deletion,
  Sheets append shows the exact rows, Docs and Slides updates summarise their batch requests, and Calendar event
  updates show their new times, location, title, description and attendee additions and removals on both the typed and
  generic routes. Generic previews redact all content-like flags (bodies, subjects, sheet rows, Docs and Slides
  requests, recurrence data and comments) while showing false booleans and every other flag exactly.
- `plan_revoke` and `commit_revoke` preview and revoke an alias's interactive sign-in state and purge its plugin audit
  metadata.
- Every action declares a title, description, `reversible` boolean and v2 `effects` list. The six generic class actions
  and the 24 typed actions keep the same preview/commit classes. Under `access: "all"` every non-denied method runs
  without a forced prompt; OpenCode user rules, `ask-changes`, `read-only` and `effect: "deny"` always apply. A preview
  answers no `planId` itself; the register mints it. The typed actions and the generic class actions enforce the same
  policy, recipient checks and native approval bridge.

## Sources

The manifest declares ten sources across the nine services: four events feeds (`gws.gmail`, `gws.calendar`, `gws.chat`,
`gws.drive`) and six snapshots (`gws.gmail.attention`, `gws.calendar.today`, `gws.image`, `gws.doc`, `gws.tasks`,
`gws.people`). Every source is personal (`private: true`), has a semantic category, a non-empty operation list and a
free cost declaration; all sources except the `gws.image`, `gws.doc` and `gws.people` snapshots carry the `bus` signal.
Every read goes through the contract `read` door, so a source read passes the same policy, audit and token handling as
any other read, and the plugin never calls Google itself. The Gmail and Drive feeds carry exact opaque query scopes (Gmail
also an exact scalar order); the Calendar feed names an exact set of calendars; Chat reads the whole account.
`gws.calendar.today`, `gws.image` and `gws.doc` declare exact scalar selectors (`calendar` and `file`) and bind `calendarId` and
`fileId` to them; `calendarId` defaults to `primary`, and `gws.doc` requires `drive.read_file_content`. Every scope key publishes its kind and exact meaning. On the
host-authorised `contractRead` path, no parameter accepts `$me`, a wildcard or an unlisted id in place of the grant's
exact value; ordinary direct `tools.gws.<method>` calls do not check that grant and pass the handlers' input checks. Each
source's operations name only the gwscli commands its feed asserts. The presentation sidecar describes all 38 scopes
requested by the nine services at write access and the identity scopes, with no generic placeholder; a host shows the
requested scopes at review and the verified granted scopes after connection.

## Operations

The manifest lists the operation ids each read and plan/commit method can assert. Command classes come from the pinned
gwscli catalogue plus the plugin's explicit write classification:

- `gmail.send_message`, `gmail.reply`, `gmail.forward`, `chat.send_message`, `chat.add_reaction`,
  `calendar.create_event`, `calendar.update_event`, `calendar.respond_to_event`, `drive.request_access` and
  `drive.add_comment_reply` are `send`.
- `drive.share_file`, `chat.create_conversation`, `chat.add_membership`, `chat.remove_membership` and
  `chat.update_membership` are `share`. `drive.update_file` is `share` when it moves a file or changes who can share or
  reach it, and `write` otherwise.
- `gmail.trash_message`, `gmail.trash_thread`, `gmail.apply_sensitive_message_label`,
  `gmail.apply_sensitive_thread_label`, `drive.trash_file`, `calendar.delete_event`, `tasks.delete_task` and
  `sheets.batch_clear_values` are `delete`.
- `drive.download_file_content` is `read` when inline and becomes `export` when `input.destinationPath` is set.

## Bus events

`changed` is emitted after a commit succeeds, with `{ capability: "gws.<service>", account, reason: "write" }`.
