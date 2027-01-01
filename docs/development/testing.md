# Testing

## Commands

```sh
npm ci --ignore-scripts
npm run fetch:gwscli
npm run check
```

`npm run check` runs brand guard, the gwscli fetch, lint, typecheck, bundle, unit tests, `plugin-kit check`,
`plugin-kit docs --check`, host tests and pack smoke. The contract gate alone is `npx plugin-kit check`.

## Synthetic data only

All tests and fixtures must be synthetic. Do not record real Gmail, Calendar, Drive or other Workspace data into the
repository. A test binary or fixture uses invented domains such as `example.test`, invented ids and generated keys. The
Google Workspace AI Tools Addendum forbids using Workspace data to build evaluation or training datasets.

## What the suites prove

- Unit tests cover flag validation and argv building, category paths and discovery hints, plan previews and redaction,
  policy recipient and path checks, service-account JWT minting with a fake token endpoint, audit retention and
  per-account purge, HITL
  prompt parsing, process approval handling with a synthetic script, and handler error mapping.
- Host tests load `dist/index.js` in OpenCode 2.6.7 through the contract harness and prove the method table, two-account
  refusals, status shape, and a synthetic fake-gwscli read/plan/commit with a session approval form.
- Pack smoke packs the tarball, installs it and loads it on the supported 2.6.7 host, checking tool count, status and
  release manifest version consistency.

## Fake gwscli

Unit and host tests may write a small executable script outside the project directory (for example under `~/.gws-...`)
and pass its path as `binary.path`. The runtime probes `gwscli version`, so the fake prints the pinned version line and
implements only the commands the test calls. No test needs Google credentials or network access. The shared fake
models a synthetic mailbox, calendar, Drive permissions, document, sheet, slides, Chat, Tasks and file destination
state in a JSON state file, logs only a token hash for account isolation, and accepts synthetic responses keyed by
operation, page token and account tag for cursor restart tests.


## Programmatic conformance coverage

`test/unit/conformance-fixture.test.ts` drives the actual registered plugin paths from the byte-checked packed entry
(`dist/index.js` and `package.json` extracted from the packed tarball and compared byte for byte to the repository
files) with the controlled fake gwscli. The controlled fixture records every invocation at process entry before argument
or version validation, including malformed and unknown attempts before and after an applied write, so complete attempt
counts and state changes stay visible. It accepts only an exact gwscli approval decision on stdin and records the raw
answer the host sent. It covers all 30 action plan/commit pairs, the two account-only write methods and all four cursor
sources. Every action checks its exact evaluated permission actions, resources, metadata alias and one-time confirmation
form decisions including the complete form description, the exact raw approval answer, the declined ask, fresh approved
commit, entire independent preview and commit answers, exact subprocess argv and complete attempt counts, expected reads,
returned output, complete synthetic provider state and storage readback (including export files, attachment removal,
sheet rows and full dynamic account records), provider response and stored identity alignment, replay and restart
replay. Each host permission decision is traced before its subprocess dispatch and bound to the exact action, resources,
alias and commit planId; an early dispatch followed by a later or unrelated approval fails. Persisted synthetic account
state and host connection status are observed independently in complete state, so a host status can neither overwrite nor
hide a persisted revocation change. The revoke probe checks the complete revocation request: exact URL, method, headers,
and the single token parameter with duplicate or extra parameters rejected. The packed-path uncertain probe checks its
exact preview attempts, loses the response after the fake gwscli applied the state, then checks one application, restart,
replay refusal and an exact full reconciliation readback including the thread with no second write. The account tests replay declined mutations across restart, check exact registered
`accounts_list`, status alias state and integration and method registrations, and keep host connections explicit without
automatic ready connections. The cursor tests check typed nonempty complete pages with an independently expected actual
`asOf` timestamp, ordered event identities and hashes, exact query and time filters, restart continuation, wrong-alias
continuation, changed owner, cursor tampering, exact overlap and a successful personal alias walk with terminal
continuation. Deliberate wrong-answer controls must fail the oracle, including a missing host approval, a missing gwscli
form decision, an ALLOW prefix instead of the exact decision, foreign resources, personal metadata on work, extra null
fields on previews and commit answers, malformed attempt traces, duplicate or extra revocation headers/parameters,
invalid array timestamps and cursor query mismatches.

`test/conformance/synthetic-fixture.ts` exports `createFixture(factory = syntheticProviderFixture, options)`. The
caller may pass a separately loaded public `syntheticProviderFixture` factory as the sole factory argument so it and
`runConformance` share that module's trusted fixture identity. `createFixture` freezes the complete generated spec before
calling the factory once with one argument, then validates the returned public fixture without invoking accessors:
exact own data descriptors, recursive freezing, exact required fields and values, no hidden/symbol/extra fields, no
`uncertain`, and only empty default `options`/`mcpStatus` when a newer kit supplies them. It does not copy a trust marker
or require a second factory argument. The fixture test loads two disposable copies of the installed distribution, one
clean and one instrumented only in its test-only serializer export, and proves the foreign factory identity, frozen
reference equality, empty adapter/MCP serialization (the gws fixture declares no fetch, answerAsk or MCP callbacks) and
combined rejection of hidden callbacks, tools, uncertainty or ownership. Public data substitutions and malformed returned copies fail `createFixture`; hidden WeakMap substitutions
are detected by the owning module's instrumented serializer, and clones or another module's fixture fail the matching
public verifier. The fixture model and oracle live in `test/support/gws-conformance-fixture.ts`. The contract v0.8.3
generic synthetic worker observes fetch, MCP and synthetic integration credentials only. It cannot yet observe a spawned
gwscli process, local export files, dynamic account storage or revocation callbacks, and its fixture options cannot
supply the plugin's binary path or execution roots. This suite never manufactures provider effect records for Workspace
calls; it records the real plugin callbacks and fake gwscli observations and keeps the public fixture ready for a future
subprocess and account-state worker adapter.

## Fixtures

`fixtures/conformance.json` is synthetic evidence for the conformance kit; it contains no real Workspace data or
provider credential. Run `npx plugin-kit record --check` to check its redaction and replay it with `plugin-kit check`.

## The contract pin

`package.json` pins the contract to `git+https://github.com/we-the-rebel-alliance/plugin-contract.git#v0.8.3`. Move the pin to the contract's next release tag; never follow a branch, and never copy a contract module into this repository.

## Workspace verification evidence

The workspace account, preview, destination, confirmation, replay and cursor regressions run against the synthetic fake
gwscli and local fixture state only. Versions used: `@we-the-rebel-alliance/gws-plugin` 0.1.3, `@opencode/plugin`
2.6.7, `@we-the-rebel-alliance/plugin-contract` 0.8.3 and `gwscli` 1.0.24.1047115588.

| Surface | Operation or probe | Evidence |
|---|---|---|
| Account selection | Two aliases, status, probe, scopes, expiry, revoke, no fallthrough | `test/unit/account-isolation.test.ts` |
| Sign-in form | Displayed rights and seven described fields | `test/unit/account-isolation.test.ts` |
| Gmail reply | `gmail.reply` preview, recipient, decline, fresh approval, replay, restart | `test/unit/destination-readback.test.ts` |
| Calendar attachments | `calendar.update_event` attachment preview and destination set | `test/unit/destination-readback.test.ts` |
| Drive share | `drive.share_file` restricted audience and role | `test/unit/destination-readback.test.ts` |
| Docs update | `docs.update_doc` request disclosure and destination | `test/unit/destination-readback.test.ts` |
| Sheet append | `sheets.append_values` range and row readback | `test/unit/destination-readback.test.ts` |
| Local export | `drive.download_file_content` file, hash and overwrite absence | `test/unit/destination-readback.test.ts` |
| Generic write | `plan_write` / `commit_write` (`drive.create_file`) | `test/unit/replay-restart.test.ts` |
| Generic send | `plan_send` / `commit_send` (`gmail.send_message`) | `test/unit/replay-restart.test.ts` |
| Generic share | `plan_share` / `commit_share` (`drive.share_file`) | `test/unit/replay-restart.test.ts` |
| Generic delete | `plan_delete` / `commit_delete` (`drive.trash_file`) | `test/unit/replay-restart.test.ts` |
| Generic export | `plan_export` / `commit_export` (`drive.download_file_content`) | `test/unit/replay-restart.test.ts` |
| Mail reply | `plan_reply_mail` / `reply_mail` (`gmail.reply`) | `test/unit/replay-restart.test.ts`, `test/unit/rpc-confirmations.test.ts` |
| Mail archive | `plan_archive_mail` / `archive_mail` (`gmail.unlabel_thread`) | `test/unit/replay-restart.test.ts`, `test/unit/rpc-confirmations.test.ts` |
| Mail send | `plan_send_mail` / `send_mail` (`gmail.send_message`) | `test/unit/replay-restart.test.ts` |
| Mail forward | `plan_forward_mail` / `forward_mail` (`gmail.forward`) | `test/unit/replay-restart.test.ts` |
| Mail draft | `plan_draft_mail` / `draft_mail` (`gmail.create_draft`) | `test/unit/replay-restart.test.ts`, `test/unit/rpc-confirmations.test.ts` |
| Mail label | `plan_label_mail` / `label_mail` (`gmail.label_thread`) | `test/unit/replay-restart.test.ts` |
| Mail trash | `plan_trash_mail` / `trash_mail` (`gmail.trash_thread`) | `test/unit/replay-restart.test.ts` |
| Calendar RSVP | `plan_calendar_rsvp` / `calendar_rsvp` (`calendar.respond_to_event`) | `test/unit/replay-restart.test.ts` |
| Calendar proposed time | `plan_calendar_propose_time` / `calendar_propose_time` (`calendar.respond_to_event`) | `test/unit/replay-restart.test.ts` |
| Calendar create | `plan_calendar_event_create` / `calendar_event_create` (`calendar.create_event`) | `test/unit/replay-restart.test.ts` |
| Calendar update | `plan_calendar_event_update` / `calendar_event_update` (`calendar.update_event`) | `test/unit/replay-restart.test.ts` |
| Calendar delete | `plan_calendar_event_delete` / `calendar_event_delete` (`calendar.delete_event`) | `test/unit/replay-restart.test.ts` |
| Chat send | `plan_chat_send` / `chat_send` (`chat.send_message`) | `test/unit/replay-restart.test.ts` |
| Chat react | `plan_chat_react` / `chat_react` (`chat.add_reaction`) | `test/unit/replay-restart.test.ts` |
| Chat mark read | `plan_chat_mark_read` / `chat_mark_read` (`chat.mark_as_read`) | `test/unit/replay-restart.test.ts` |
| Tasks create | `plan_tasks_create` / `tasks_create` (`tasks.create_task`) | `test/unit/replay-restart.test.ts` |
| Tasks complete | `plan_tasks_complete` / `tasks_complete` (`tasks.complete_task`) | `test/unit/replay-restart.test.ts` |
| Tasks delete | `plan_tasks_delete` / `tasks_delete` (`tasks.delete_task`) | `test/unit/replay-restart.test.ts` |
| Drive share | `plan_drive_share` / `drive_share` (`drive.share_file`) | `test/unit/replay-restart.test.ts` |
| Drive comment | `plan_drive_comment` / `drive_comment` (`drive.add_comment_reply`) | `test/unit/replay-restart.test.ts` |
| Drive trash | `plan_drive_trash` / `drive_trash` (`drive.trash_file`) | `test/unit/replay-restart.test.ts` |
| Docs update | `plan_docs_update` / `docs_update` (`docs.update_doc`) | `test/unit/replay-restart.test.ts` |
| Sheet append | `plan_sheets_append` / `sheets_append` (`sheets.append_values`) | `test/unit/replay-restart.test.ts` |
| Slides update | `plan_slides_update` / `slides_update` (`slides.update_presentation`) | `test/unit/replay-restart.test.ts` |
| RPC confirmation | `accounts_remove` refusal, single removal and restart | `test/unit/rpc-confirmations.test.ts` |
| RPC confirmation | `archive_mail`, `draft_mail`, `reply_mail`, `commit_export` refusal, approval, replay and restart | `test/unit/rpc-confirmations.test.ts` |
| Cursor persistence | Gmail trimmed page, provider page and drain overlap across restarts | `test/unit/cursor-persistence.test.ts` |
| Cursor persistence | Drive trimmed page, provider page and drain overlap across restarts | `test/unit/cursor-persistence.test.ts` |
| Cursor persistence | Calendar historical chunk and drained poll across restarts | `test/unit/cursor-persistence.test.ts` |
| Cursor persistence | Chat message page, next conversation and drain overlap across restarts | `test/unit/cursor-persistence.test.ts` |
| Programmatic conformance | 30 action plan/commit pairs, account-only writes, 4 cursor sources, fixture factory, complete revocation and approval-answer traces, lost-response reconciliation, wrong-answer controls | `test/unit/conformance-fixture.test.ts` |
