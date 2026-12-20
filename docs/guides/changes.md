# Writing changes

Every change uses a plan and a commit.

| Class | Plan | Commit | Examples |
|---|---|---|---|
| write | `plan_write` | `commit_write` | create a draft, update a doc, label a thread, create a task |
| send | `plan_send` | `commit_send` | send or reply to mail, send a Chat message, invite attendees |
| share | `plan_share` | `commit_share` | share a Drive file, add a Chat member |
| delete | `plan_delete` | `commit_delete` | trash mail or a file, clear sheet values, delete a task |
| export | `plan_export` | `commit_export` | download a Drive file to a local path |

## What a plan does

`plan_<class>` resolves the gwscli command, validates flags, applies policy, checks local input files or the export
destination, and answers a preview. It writes nothing and contacts no Google API. The preview shows the exact command
with sensitive bodies redacted, the recipients it reaches, local paths and the class. The register mints the single-use
`planId`.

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

## Exports

Exports are local file writes. Configure `execution.allowedWriteRoots`. A destination must be absolute, in an allowed
write root, and its parent directory must exist. An existing file is refused unless the plan sets `overwrite: true`
after the person agrees. The commit returns the file path, byte size and SHA-256. Exported size is capped by
`execution.maxDownloadBytes`.

## Uploads and attachments

Local paths in `filePath`, `attachments` or `addedAttachments` must be absolute files inside
`execution.allowedReadRoots`. Their SHA-256 is recorded in the plan and checked again at commit; a changed file returns
`PLAN_INVALID` so the person can review the new preview. Size is capped by `execution.maxUploadBytes`.
