# Writing changes

Every change uses a plan and a commit.

| Class | Plan | Commit | Examples |
|---|---|---|---|
| write | `plan_write` | `commit_write` | create a draft, update a doc, label a thread, create a task |
| send | `plan_send` | `commit_send` | send or reply to mail, send a Chat message, invite attendees |
| share | `plan_share` | `commit_share` | share a Drive file, add a Chat member |
| delete | `plan_delete` | `commit_delete` | trash mail or a file, clear sheet values, delete a task |
| export | `plan_export` | `commit_export` | download a Drive file to a local path |

## Input-dependent classes

Most commands have one class. Two Drive commands change class with their input:

- `drive.download_file_content` is `read` when `input.destinationPath` is absent or empty. A non-empty
  `input.destinationPath` makes it `export`: use `plan_export` then `commit_export`.
- `drive.update_file` is `write` for a rename or metadata update only. A non-empty `input.parentId`, or
  `input.writersCanShare` or `input.inheritedPermissionsDisabled` present, including explicit `false`, makes it
  `share`: use `plan_share` then `commit_share`.

`catalog` and `schema` return every available path with its condition, and a category filter matches all available
paths. The manifest's method operation lists use the same membership. An empty `destinationPath` or `parentId` is
treated as absent and omitted before preview and dispatch. Planning the same input through the wrong class still
refuses with `PLAN_INVALID` and calls no provider command.

## What a plan does

`plan_<class>` resolves the gwscli command, validates flags, applies policy, checks local input files or the export
destination, and answers a preview. It writes nothing and contacts no Google API. The preview shows the exact command
with content-like flags redacted (bodies, subjects, sheet rows, Docs requests, recurrence data and comments), the
recipients it reaches, local paths and the class. Every recipient and change must fit the contract's confirm-screen
limits exactly or the preview refuses instead of cutting them short. A typed action's preview also names its exact
Chat text and target, a recurring-series deletion, the rows Sheets will append, or a Calendar event update's new times,
location, title, description and guest additions and removals. The generic route discloses the same Calendar update
fields in its changes list. The register mints the single-use `planId`.

## What a commit does

`commit_<class>` takes only `{ planId }`. The register resolves the account from the plan, enforces permissions, and
hands the stored plan to the handler. The commit rechecks policy, file fingerprints and export destination state,
then runs the exact stored argv with `GWSCLI_OAUTH_TOKEN` in the child environment. A commit that succeeds emits the
`changed` bus nudge with capability `gws.<service>`.

## Google approval prompts

gwscli asks for confirmation on stderr for sensitive actions allowed by Google's policy. The plugin shows a trusted
OpenCode session form with the choices Google offers, such as Allow once, Always allow this tool and Do not allow. The
answer goes to gwscli's stdin. If the person declines, cancels the form, or the form cannot be shown, the plugin sends
`DENY_ONCE` and returns `PERMISSION_DENIED` with the contract's final next step. Do not retry the same change.

Permissions are allowed by default under `access: "all"`: every non-denied method runs without a forced prompt, and
the person adds OpenCode permission rules (ask or deny) or sets `access: "ask-changes"` (ask for every mutating method)
or `access: "read-only"` (deny every mutating method). A manifest `effect: "deny"` method is refused at every level, and
user OpenCode rules always apply. Destructive, sharing, export and sending actions show the resolved target, recipients,
changes and destination in the preview. A refusal leaves the plan unspent when it happens before dispatch; an ambiguous provider outcome is
reported as uncertain and not replayed automatically. Duplicate commits of a completed plan return the stored result
without running the provider command again.

## Uncertain writes and output caps

An output cap takes precedence over exit 0: if a write's response crossed `execution.maxStdoutBytes` after dispatch, the
operation may already have succeeded even when gwscli exited 0. The commit answers `TOO_LARGE` with wording that says
the operation may have succeeded, names the stable `planId`, and directs the caller to reconcile the destination before
any new plan. An interrupted, cancelled or timed out write after dispatch reports `UNAVAILABLE` with the same
reconciliation guidance. The recorded plan stays uncertain and is never dispatched again, including after a restart;
retrying the same plan returns `PLAN_USED`. A declined change or a validation failure before dispatch confirms nothing
was written. Only a strict affirmative pre-mutation provider refusal stated on every stderr line, with a clean exit and
no stdout response body, asserts that nothing was written; any stdout body, partial or truncated response, or unknown
outcome stays uncertain. Ordinary oversized reads keep their narrowing, page size and export advice under `TOO_LARGE`.

## Exports

Exports are local file writes. Configure `execution.allowedWriteRoots`. A destination must be absolute, in an allowed
write root, and its parent directory must exist. An existing file is refused unless the plan sets `overwrite: true`
after the person agrees. The preview creates no file and the refusal with a valid plan creates no file either. The
commit returns the file path, byte size and SHA-256. Exported size is capped by
`execution.maxDownloadBytes`.

## Uploads and attachments

Local paths in `filePath`, `attachments` or `addedAttachments` must be absolute files inside
`execution.allowedReadRoots`. Their SHA-256 is recorded in the plan and checked again at commit; a changed file returns
`PLAN_INVALID` so the person can review the new preview. Size is capped by `execution.maxUploadBytes`.
