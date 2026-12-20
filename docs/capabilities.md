# Capabilities

Every method and bus event the manifest declares.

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

## Method notes

- `status` reports plugin state, the host version, every account alias with its integration ID and sign-in state, and
  unguarded agents. It never calls Google.
- `accounts_list` lists connected aliases with their email, label, granted scopes and active state.
- `catalog` searches the pinned official gwscli command catalogue (101 commands across nine services). It filters to the
  account's enabled services and the plugin's visible services.
- `schema` returns live gwscli flags, required flags, recommended scopes, `--help` text and `--schema` output for one
  operation.
- `read` runs one read-only command and returns parsed JSON or plain text, capped by `execution.maxInlineBytes`.
- `probe` returns the account owner's email without reading Workspace content.
- `plan_write`, `plan_send`, `plan_share`, `plan_delete` and `plan_export` each preview one class without contacting
  Google. The commit tool with the matching name runs the stored plan with the plan's `planId`.
- `plan_revoke` and `commit_revoke` preview and revoke an alias's interactive sign-in state and purge its plugin audit
  metadata.

## Operations

The manifest lists the operation ids each read and plan/commit method can assert. Command classes come from the pinned
gwscli catalogue plus the plugin's explicit write classification:

- `gmail.send_message`, `gmail.reply`, `gmail.forward`, `chat.send_message`, `chat.add_reaction`,
  `calendar.create_event`, `calendar.update_event`, `calendar.respond_to_event`, `drive.request_access` and
  `drive.add_comment_reply` are `send`.
- `drive.share_file`, `chat.add_membership`, `chat.remove_membership` and `chat.update_membership` are `share`.
- `gmail.trash_message`, `gmail.trash_thread`, `drive.trash_file`, `calendar.delete_event`, `tasks.delete_task` and
  `sheets.batch_clear_values` are `delete`.
- `drive.download_file_content` is `read` when inline and becomes `export` when `input.destinationPath` is set.

## Bus events

`changed` is emitted after a commit succeeds, with `{ capability: "gws.<service>", account, reason: "write" }`.
