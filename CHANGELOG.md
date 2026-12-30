# Changelog

All notable changes to the Google Workspace plugin are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [0.1.4] - 2026-12-30

- **Canonical README:** aligns `README.md` to the ten-section layout, adds `## Release` and `## Licence`, and moves
  `## Connection screens` into `docs/accounts.md` with a link from `## Documentation`.
- **Permissions prose:** removes stale `effect: "ask"` wording from skills and docs so they reflect the allow-by-default
  behaviour under `access: "all"`, where `ask-changes` asks for every mutating call, `read-only` denies them, and user
  OpenCode rules always apply.
- **Complete skills:** covers all 10 sources and all 30 actions in `skills/`, including `gws.people`,
  `gws.slides.update`, `gws.calendar.propose-time` and `gws.revoke`.
- **Release metadata:** updates `package.json`, `package-lock.json`, `manifest/native.json`, `fixtures/conformance.json`,
  docs, tests and the install pin to `0.1.4`, and rebuilds `dist/index.js`.

## [0.1.3] - 2026-12-30

- **Contract `v0.8.3`:** upgrades `@we-the-rebel-alliance/plugin-contract` to `v0.8.3` (`cccf84a31421717b335bde9f7d06bf86e5a863ec`), rebuilds `dist/index.js`, and updates docs, skills, fixtures and tests for allow-by-default permissions under `options.access: "all"` (`ask-changes` asks for mutating methods, `read-only` denies them, `effect: "deny"` and user OpenCode rules always apply, and `methodRequiresAsk` is removed from `access`). Adds the static account profile `access` default `"read"` and hides the plugin's top-level permission `access` from the contract's dynamic account rights inheritance while passing each added profile's resolved account access explicitly, so dynamic account adds and syncs resolve valid `read` or `write` account access.
- **Slides write action:** adds `gws.slides.update` (`plan_slides_update` / `slides_update`) backed by `slides.update_presentation`, with preview request summaries and the same policy, recipient checks, approval and audit as the other typed actions.
- **Contacts snapshot:** adds the `gws.people` snapshot (`people_list`) backed by `people.search_contacts`, returning a bounded `table` of name, email, phone and organisation with secret screening and envelope trimming.
- **Release metadata:** updates `package.json`, `package-lock.json`, `manifest/native.json`, `fixtures/conformance.json`, docs, skills and tests to `0.1.3` (75 methods, 10 sources, 30 actions), and rebuilds `dist/index.js`.

## 0.1.2 (2026-12-28)

- **Contract `v0.8.1`:** upgrades `@we-the-rebel-alliance/plugin-contract` to `v0.8.1` (`ac7885054679c116c4df5633dfd6a258063fd324`).
- **Limit what an added account may set:** adds a closed `capabilities.accounts.dynamicProfile` schema and runtime validation for `accounts_add` and stored dynamic profiles (`mode` limited to `"interactive"` or `"broker"`, `access` limited to `"read"` or `"write"` and bounded by the first configured account, `scopes` limited to a subset of the first configured account, rejecting URLs, templates, paths, and bare `host:port` values). Stored entries that fail validation are skipped and reported without being deleted from storage.
- **Inherit first account defaults on omitted fields:** dynamically added accounts that omit `access` resolve to read-only with `accessSpecified: true` so the sign-in form offers only read access, inherit `enabledServices` from the first configured account, and request no extra scopes beyond the first account.
- **Broker scope handling:** broker accounts with neither explicit `access` nor explicit `scopes` omit `scope` and `scopes` on conversation token requests so the host connection decides what rights are granted (including write/send rights when the host connection grants them and plugin policy allows them), and omit `access` from broker `status` when `access` is unset. Accounts with explicit `access` (including dynamically added accounts) keep their configured scope limits, and static broker accounts with explicit `scopes` (even with `access` omitted) keep requesting their enabled services' read scopes, identity scopes, and those extra scopes. `status`, `probe`, and unscoped `ownerOf` checks request only `IDENTITY_SCOPES` (`openid`, `userinfo.email`, `userinfo.profile`) and broker `status` does not emit service shortfalls from that identity-only token.
- **Broker endpoint guard:** keeps broker endpoint configuration exclusively in static host settings and ignores any broker endpoint fields on dynamically added accounts.
- **Release metadata:** updates `package.json`, `package-lock.json`, `manifest/native.json`, `fixtures/conformance.json`, docs, and tests to `0.1.2`, and rebuilds `dist/index.js`.

## 0.0.0-beta.12 (2026-12-28)

- **Host connector-token rate-limit mapping (`RATE_LIMITED`):** adds `isBrokerRateLimited()` in `src/provider/auth/broker.ts` to recognise `code: "RATE_LIMITED"` and HTTP 429 or explicit rate-limit phrases on `UNAVAILABLE` broker failures, throwing `RATE_LIMITED` with the next step `"Rate limit reached; wait for the limit window to reset and retry."` instead of `GWS_UNAVAILABLE`. Non-rate-limit failures such as HTTP `500`, `502`, `503`, `401`, `403`, `400`, DNS and timeout errors continue to map to their existing codes.
- **Status reporting and fail-fast owner lookup:** updates `Accounts.status()` in `src/provider/accounts.ts` to report `RATE_LIMITED:` broker failures with `brokerError: true`, `connected: false`, `needsAuth: false` and the rate-limit next step (never reporting `"could not be reached"` or `"sign in again"`), and updates `Accounts.ownerOf()` to re-throw `RATE_LIMITED:` errors in broker mode so `events_list`, `mail`, `actions` and `operations` fail in a single broker call during a rate-limit window.
- **Version references and tests:** updates `package.json`, `package-lock.json` (keeping `plugin-contract` pinned at `v0.0.0-beta.8`), `fixtures/conformance.json`, `README.md`, `docs/getting-started/installation.md`, `docs/reference/contract.md`, `test/unit/native.test.ts` and `test/unit/source-broker-scopes.test.ts` to `0.0.0-beta.12`, adds `test/unit/broker-rate-limit.test.ts`, and rebuilds `dist/index.js`.

## 0.0.0-beta.11 (2026-12-28)

- **`SOURCE_DISABLED` for disabled event sources:** maps `SOURCE_DISABLED` in `src/handlers/errors.ts` with a next step message and adds `assertSourceEnabled()` so both `eventsListHandler` and `Runtime.eventsList` refuse sources excluded from `accounts.<alias>.enabledServices` before resolving the account owner, requesting broker tokens, listing calendars or reading data. Generic `read`, `plan` and `commit` calls continue to return `POLICY_DENIED`.
- **Calendar list caching:** caches `calendar.list_calendars` responses in a per-runtime `WeakMap` keyed by `(account, ownerHash, explicit)` for 5 minutes (`CALENDAR_LIST_CACHE_TTL_MS`), allowing explicit-scope requests to reuse a fresh full list without letting a truncated explicit page satisfy an omitted-scope request. Treats backward clock skew as expired, bounds each runtime cache to 64 entries (pruning expired entries before evicting the oldest entry), stores shallow copies, never caches failed calls, and exports `clearCalendarListCache()` (called from `Runtime.purgeAccount()` and `Runtime.syncAccounts()`).
- **Minimal read scopes for Gmail, Calendar and Drive:** `serviceScopes().read` now emits only the canonical `.readonly` scope when it already covers every read command in `manifest/generated.json` (`gmail.readonly`, `calendar.readonly`, `drive.readonly`), shortening `requestedScopes(["gmail", "calendar"], "read")` from 366 characters to 199 characters while leaving `write`, `EVENT_SOURCE_READ_SCOPES`, `acceptedScopes()` and the remaining services unchanged.
- **Version references and tests:** updates `package.json`, `package-lock.json` (keeping `plugin-contract` pinned at `v0.0.0-beta.8`), `fixtures/conformance.json`, `README.md`, `docs/getting-started/installation.md`, `docs/reference/contract.md`, `test/unit/native.test.ts` and `test/unit/source-broker-scopes.test.ts` to `0.0.0-beta.11`, updates `test/unit/sources.test.ts` to expect `SOURCE_DISABLED` for disabled event sources, adds `test/unit/beta11-changes.test.ts`, and rebuilds `dist/index.js`.

## 0.0.0-beta.10 (2026-12-28)

- **Contract `v0.0.0-beta.8`:** upgrades `@we-the-rebel-alliance/plugin-contract` to `v0.0.0-beta.8` (`e8a2dbce6b531a683e8015b1d7c0f1b91029b831`) and rebuilds `dist/index.js`.
- **Gmail retry queue (`r`) and `kept: true`:** unreadable Gmail threads that fail with retryable errors (`RATE_LIMITED`, `UNAVAILABLE` or `TIMEOUT`) are tracked in a bounded cursor retry queue (`r`, up to 10 tuples `[threadId, attempts, lastAttemptSec, firstAttemptSec]`) and reported with `kept: true` in `failed[]` so page walks and drained polls advance without losing those threads. Attempts 1 to 5 retry on each subsequent poll; further retries run once per day until 7 days from the first failure, after which the thread is removed from `r` and emitted in `refused[]` with `reason: "unreadable"`. Due entries are retried directly via `gmail.get_thread` even after the window lower bound advances, and are not filtered out by `since`. Drained cursors (`d: true`) may carry `r`, malformed or oversized queues raise `CURSOR_INVALID`, and overflow beyond 10 entries or the 1,024-character cursor limit strips `kept` and holds the cursor back. Adds `test/unit/gmail-retry-queue.test.ts`.
- **Per-source read-only broker scopes:** event feeds (`gws.gmail`, `gws.calendar`, `gws.drive`, `gws.chat`) pass only their own read-only OAuth scopes to the host connector-token broker (including when resolving account owners), preserve `sessionID`, and include the requested scopes in the in-memory broker cache key so source read tokens stay separate from conversation tokens. Adds `test/unit/source-broker-scopes.test.ts`.

## 0.0.0-beta.9 (2026-12-28)

- **Calendar default scope reads all owned, non-hidden calendars:** when `events_list` is called for `gws.calendar` without `scope.calendars`, it now lists the account's calendars (up to 5 pages of 100 entries, so up to 500 calendar-list entries are discovered, guarding against repeated page tokens) and walks all owned, non-hidden calendars (`accessRole === "owner"` and `hidden !== true`), sorted with primary first then in locale-independent code-unit order and capped at 64. When no calendar matches or `accessRole` is omitted, it falls back to `["primary"]`. Explicit `scope.calendars` stays unchanged, and forged, cross-account, cross-scope or owner-swapped cursors are validated before listing calendars. Drained omitted-scope cursors (including `v0.0.0-beta.8` cursors or cursors saved before owned calendars changed) start a fresh poll window cleanly; mid-walk cursors still fail with `CURSOR_INVALID` if the resolved owned-calendar set changes. Updates `scripts/generate-capabilities.mjs` and docs, and adds `test/unit/calendar-default-scope.test.ts`.

## 0.0.0-beta.8 (2026-12-27)

- **Contract `v0.0.0-beta.5`:** upgrades `@we-the-rebel-alliance/plugin-contract` to `v0.0.0-beta.5` and rebuilds `dist/index.js`.
- **Automatic host connector-token mode:** when a host exposes `Symbol.for("opencode.plugin.connectorToken")` (or `OPENCODE_CONNECTOR_TOKEN_URL`) and no OAuth client, redirect or explicit account mode is configured, `loadConfig()` and `resolveDynamicProfile()` default to `mode: "broker"` with `access: "read"` and without requiring an organisation ID. In automatic host connector-token mode (`allAutoBroker`, including empty `accounts: {}` when a host broker is present), `register(..., { connected })` / `registration.setConnected()` keeps tools unregistered while unconfigured or disconnected; `createQuietSurface` keeps skills unregistered whenever no account is connected. `status` remains reachable with one plain redacted next-step sentence, activating live on connect (including session-scoped brokers and leaving all-auto-broker mode during broker errors) and clearing on disconnect. Adds `test/unit/auto-broker.test.ts`.

## 0.0.0-beta.7 (2026-12-27)

- **Dynamic accounts (`accounts_add` and `accounts_remove`):** switches integration registration to `createDynamicAccountsManager` when the host provides persistent storage, registers handlers with live `getAccounts` before calling `sync()`, declares `accounts_add` and `accounts_remove` on the primary `gws` RPC (`class: "admin"`, `effect: "ask"`, `accounts: "none"`) with `ACCOUNTS_ADD_SCHEMA` / `ACCOUNTS_REMOVE_SCHEMA` and strict outputs, validates dynamic profiles with `resolveDynamicProfile()`, keeps `config.accounts`, integration IDs and `Runtime` synced live without restarting, and removes only the named alias without disturbing siblings.
- **Provider-issued owner identity and cursor binding:** adds `Accounts.ownerOf()` and `Runtime.ownerOf()` returning verified `mailto:<email>` owners for interactive, broker and service-account profiles (falling back to `gws:<alias>` when no email is available). All four event feeds (`gws.gmail`, `gws.calendar`, `gws.chat`, `gws.drive`) emit the resolved owner and bind cursors with an owner-id SHA-256 digest (`h`), refusing mismatched or unbound cursors with `CURSOR_INVALID` after an account owner changes. Plan commits (`Operations.commit`, `TypedRunner.commit`, `replyMail`, `archiveMail`) also record `ownerId` and refuse with `ACCOUNT_MISMATCH` if the owner changes between preview and commit. `src/handlers/errors.ts` now maps `CURSOR_INVALID` and `ACCOUNT_MISMATCH` directly.
- **Docs content snapshot (`gws.doc` / `doc_read`):** adds the `gws.doc` snapshot source (`output: "note"`, `category: "document"`, `operations: ["drive.read_file_content"]`) returning bounded markdown (up to 16 KiB, preserving line breaks) with raw secret screening before clipping and refusal when text reading is unsupported.
- **Conformance and cleanups:** records `accounts.isolation` and `accounts.ownerSwap` in `fixtures/conformance.json`, removes unused `drive.list_recent_files` from `events_list` and `gws.drive` metadata (keeping it on `read`), trims thread ids in `gmail-attention.ts` and `gmail-events.ts`, and trims/rejects whitespace-only `messageId` values in `src/provider/mail.ts`.
- **Version references and tests:** updates `package.json`, `package-lock.json`, `fixtures/conformance.json`, `README.md`, `AGENTS.md`, `docs/index.md`, `docs/getting-started/installation.md`, `docs/reference/contract.md`, `docs/capabilities.md`, `scripts/pack-smoke.mjs`, `test/host/host.test.ts` and `test/unit/native.test.ts` to `0.0.0-beta.7` (72 methods, 9 sources, 29 actions), and adds `test/unit/dynamic-accounts.test.ts`, `test/unit/owner-cursor.test.ts` and `test/unit/doc-source.test.ts`.

## 0.0.0-beta.6 (2026-12-27)

- **Drive event window bounds and owner screening:** `gws.drive` now queries `drive.search_files` with `orderBy: "modifiedTime desc"`, `excludeContentSnippets: true`, a server-side `modifiedTime >=` bound and `trashed = false` by default (wrapping caller `scope.query` and preserving explicit `trashed` clauses), stops paging once a page holds only files older than `since` (except for `fullText contains` queries sorted by relevance), pins `walkStartedAt` mid-walk, advances drained cursors to `Math.max(since, walkStartedAt - 60_000)` with `d: true`, and screens owner `displayName` and `emailAddress` before emitting events.
- **Chat window pinning and drain advance:** `gws.chat` pins `since` and `walkStartedAt` across multi-page walks, guards messages client-side with `occurred_at >= since` while forwarding secret refusals, screens sender `displayName`, `email` and `senderEmail`, and advances drained cursors to `Math.max(since, walkStartedAt - 60_000)` with `e: true`.
- **Tasks filtering and pagination:** `gws.tasks` removes the unused `tasks.list_task_lists` call (and drops it from `tasks_list` operations), passes `filter: {"state":"UNCOMPLETED","includeDeleted":false}`, pages on `nextPageToken` (up to 10 pages) until 50 unique open tasks are collected, and avoids duplicating `notes` into both `text` and `note` when a task has no title.
- **Gmail attention headers and resilience:** `gws.gmail.attention` reuses `threadFacts()` so Gmail REST `payload.headers` arrays parse cleanly, short-circuits secret-bearing search entries without an extra read, skips `NOT_FOUND` on hydration while rethrowing other errors, and rejects mismatched hydrated thread ids with `GWS_UNAVAILABLE`.
- **Calendar zone matching and agenda paging:** adds shared `calendarZoneOf()` so both `gws.calendar.today` and `gws.calendar` select the target calendar's own `timeZone` (`primary` or exact id match, falling back to `UTC`); `gws.calendar.today` now passes `eventType: ["default", "outOfOffice", "focusTime"]`, loops `nextPageToken` (up to 10 pages), and deduplicates events across pages by id and start time.
- **Reply and proposal edge cases:** `replyThreadFacts()` preserves timeless `SENT` messages with `time: 0` so `replyAll: true` still checks their `From` header and secret status; `headersOf()` trims plain-object header names and combines repeated `To` and `Cc` header lines within each header representation; `replyMail()` refuses draft-only threads and skips `DRAFT` messages when choosing `target`, parses `SENT` `From` only under `replyAll: true` and refuses empty-string message ids; `isAbortError()` uses `GwsError.from()`; and `proposedTimeComment()` rejects whitespace-only `timeZone` values and clarifies non-string `note` errors.
- **Contract `v0.0.0-beta.4` and quiet skills:** upgrades `@we-the-rebel-alliance/plugin-contract` to `v0.0.0-beta.4` (keeping Google's own OAuth client configuration), validates skill files eagerly at startup, and registers skills through `createQuietSurface` / `hasConnectedAccount` gated by transition-only, generation-guarded `createSkillsSync` so steady-state calls do not probe `runtime.status()`, out-of-order responses cannot overwrite newer state, and transient status errors leave registered skills untouched.
- **Version references and tests:** updates `package.json`, `package-lock.json`, `fixtures/conformance.json`, `README.md`, `docs/getting-started/installation.md`, `docs/reference/contract.md`, `docs/capabilities.md` and `test/unit/native.test.ts` to `0.0.0-beta.6`, and adds `test/unit/order4-sources.test.ts` and `test/unit/skills-sync.test.ts`.

## 0.0.0-beta.5 (2026-12-27)

- **Calendar RSVP previews:** `gws.calendar.rsvp` now includes `responseComment` in `output` (and via `textPreviewLines` in `changes`, summarising comments over 600 characters while keeping the full text in `output`; previously absent from `TypedRunner.preview` output and redacted only in `args`), and calls `calendar.get_event` in `prepare()` to disclose a validated organiser email in `reaches` (falling back to `"the organiser"` when unavailable, invalid or oversized, propagating cancellation, and suppressing the redundant `"Recipients unknown"` line when resolved).
- **Propose another time:** adds the typed `gws.calendar.propose-time` action (`plan_calendar_propose_time` / `calendar_propose_time`, `promptField: "note"`), backed by `calendar.respond_to_event` as a tentative (default) or declined answer carrying a composed `"Proposed new time: ..."` comment without moving the event. Validates `startTime`, `endTime`, `timeZone`, `responseStatus` and control characters, and refuses composed comments over 1,000 characters instead of truncating them.
- **Event update `promptField`:** removes `promptField: "description"` from `gws.calendar.event-update` so quick-reply fields do not overwrite existing event descriptions.
- **Mail reply self-guard and reply-all:** `gws.mail.reply` skips the account's own `SENT` messages when picking `target` (using `target` for `messageId`, `subject` and recipients, falling back to `to` when every message is `SENT`), collects `ownAddresses` from every `SENT` message on the thread, parses unclipped secret-screened `from`, `to` and `cc` headers via `replyThreadFacts()` (treating blank direct strings as absent and failing closed on unreadable headers or secret-withheld targets), extracts and screens `cc` in `messageFacts()` before clipping, and forwards optional `replyAll: true` in `plan_reply_mail` to include case-insensitively deduplicated other recipients from `to` and `cc` directly in `output.to` (refusing `replyAll: true` when filtering leaves no recipient or a `SENT` message's sender is unavailable; threads containing no `SENT` message cannot identify the account's own address).
- **Capability generator parity:** `scripts/generate-capabilities.mjs` includes `drive.update_file` in `share` operations to match `src/provider/catalogue.ts`.
- **Version references:** updates `package.json`, `package-lock.json` (keeping `plugin-contract` at `0.0.0-beta.3`), `fixtures/conformance.json`, `README.md`, `docs/getting-started/installation.md`, `docs/reference/contract.md`, `scripts/pack-smoke.mjs` (69 tools), `scripts/generate-fixture.mjs` and `test/unit/native.test.ts` to `0.0.0-beta.5`; updates counts and tables in `AGENTS.md`, `docs/index.md` and `docs/capabilities.md`.
- **Tests:** adds `test/unit/cards-actions.test.ts` covering `gws.calendar.rsvp` comment preview, summarisation over 600 characters, organiser resolution, id-mismatch/oversized/secret fallbacks, cancellation and `"Recipients unknown"` suppression, `gws.calendar.propose-time` composition, validation, `declined` status and organiser resolution, `promptField` bindings across Card actions, `cc` secret screening in `messageFacts()` and `replyThreadFacts()`, and `gws.mail.reply` through `plan_reply_mail` including `SENT` target selection (`messageId`/`subject`/`to`), blank direct header strings, unclipped long `to`/`cc` headers, unresolved header refusal, multi-alias `SENT` dedup, redacted-`SENT` / redacted-`target` refusal and all-self refusal; updates counts in `test/host/host.test.ts`, `test/unit/act.test.ts`, `test/unit/parity.test.ts` and `test/unit/sources.test.ts`.

## 0.0.0-beta.4 (2026-12-27)

- **Accepted scopes union:** `acceptedScopes()` now starts with `command.scopes` and adds broader or equivalent scopes from `command.allScopes` while excluding narrow single-purpose scopes (`drive.file`, `drive.appdata`, `drive.meet.readonly`, `drive.photos.readonly`, `calendar.events.freebusy`, `calendar.freebusy`, `gmail.metadata`, `gmail.send.self` and `chat.memberships.readonly`), as well as `gmail.modify` on `gmail.send`-only commands. Narrow grants such as `calendar.events` satisfy Calendar write commands and `gmail.modify` satisfies Gmail message, thread, label and draft read and write commands while preserving scopes declared only in `scopes`.
- **Broker status:** `Accounts.status()` now resolves broker state through `this.runtime.wait(...)` with a 5-second timeout (respecting `runtime.close()` cancellation and non-cooperative host bridges, and reusing the in-memory credential cache until `expiresAtMs - 30s`) instead of assuming a configured endpoint is authorised. It reports `connected`, `needsAuth`, `brokerError`, `access`, `grantedScopes` (only when reported by the broker), `email`, `domain`, `nextStep` (sanitised of 7-bit and 8-bit CSI, OSC, DCS, SOS, PM, APC, ISO-2022, C0/C1/DEL control, bidi/format and Unicode tag characters, and bounded to 240 Unicode code points; host bridge `safeDetail()` and `status` `reason` apply their own 200- and 160-character limits) and `shortfalls` (including when the broker explicitly grants an empty scope list). `status` maps non-auth broker failures to both account and top-level `state: "error"`, `accounts_list` forwards `call.sessionID`, `createBrokerCredentialCache()` pins per-key generation epochs while calls are in flight (releasing them once settled) and bounds `cache`, `invalidated` and `keyAliasRefreshedGen` to 512 entries so invalidated, concurrent `forceRefresh` or aborted in-flight calls cannot repopulate the cache even under session churn, retains `forceRefresh: true` on retry after a failed forced or per-key refresh, refreshes both cacheable and non-cacheable credentials once per session after an alias-wide invalidation (an evicted session fails closed with one extra refresh), and `Accounts` forwards `env` and `fetchImpl` directly into `createBrokerCredentialCache()`.
- **Calendar invitation labels:** `gws.calendar` now emits the `needsaction` label for unanswered invitations (`self.responseStatus === "needsAction"`).
- **Bounded error messages:** `classifyFailure()` returns fixed, structured messages naming only the failure class and optional word-bounded HTTP status code or non-null exit code rather than copying raw `gwscli` stdout or stderr text.
- **Version references:** updates `package.json`, `package-lock.json` (keeping `plugin-contract` at `0.0.0-beta.3`), `fixtures/conformance.json`, `README.md`, `docs/getting-started/installation.md` and `docs/reference/contract.md` to `0.0.0-beta.4`, and appends `0.0.0-beta.4` to `test/unit/native.test.ts`.
- **Tests:** adds `test/unit/broker-status-and-scopes.test.ts` covering `acceptedScopes()` union filtering, `needsaction` labels, broker `status()` grant state, `PERMISSION_DENIED`, `INPUT_INVALID`, empty `grantedScopes`, cancellation, 5-second timeout, `statusHandler` error state mapping, `nextStep` sanitisation (7-bit/8-bit CSI/OSC/DCS/APC, C0/C1/DEL, bidi/format characters and 240-code-point cap without splitting surrogate pairs), multi-session and per-key cache invalidation, failed-refresh retry and aborted-write guards, `status()` cache reuse, `env`/`fetchImpl` forwarding, `sessionID` forwarding in `accounts_list`, and `classifyFailure()` output scrubbing (including `401`/`429`, exact `exitCode: null` handling and numeric IDs).

## 0.0.0-beta.3 (2026-12-27)

- **Gmail search window:** `gws.gmail` now appends a server-side `after:` lower bound (wrapping `OR` and `|` queries so precedence stays intact) and stops walking `nextPageToken` once a non-empty newest-first page hydrates cleanly with zero dropped noise, unreadable, refused, or in-window items and every event strictly older than the lower-bound rounding buffer.
- **Gmail cursor advancement:** once a Gmail walk drains, the cursor records `Math.max(since, walkStartedAt - 60_000)` (a 60-second overlap for clock skew and indexing lag, clamped so it never moves backwards) and marks the walk drained so the next poll queries only new mail while still catching messages that arrived during the walk. When the page envelope cannot fit the next event at `limit > 0`, both Gmail and Calendar refuse with `TOO_LARGE` instead of dropping events, and direct source calls with `limit: 0` (`events_list` enforces `limit >= 1`) hold the cursor instead of draining unread items.
- **Gmail default query:** omitting `scope.query` now excludes spam and trash alongside drafts, Promotions and Social (`-in:spam -in:trash -in:drafts -category:promotions -category:social`); explicit queries such as `in:spam`, `in:trash` or `in:anywhere` continue to work with their labels preserved, and explicit positive `in:trash` or `in:anywhere` queries (including brace-OR `{in:trash in:spam}` and pipe-OR `in:inbox|in:trash`, excluding quoted phrases and negated groups such as `-(in:trash)` or `in:inbox|-(in:trash)`) pass `includeTrash: true`. In-flight `0.0.0-beta.2` Gmail cursors issued without `scope.query` return `CURSOR_INVALID` after upgrade because the default query digest changes; restart from `since` (drained `0.0.0-beta.2` Gmail cursors with an explicit `scope.query` and Calendar cursors continue to resume cleanly; a mid-walk `0.0.0-beta.2` Gmail cursor lacking `w` anchors `walkStartedAt` to its first `0.0.0-beta.3` call).
- **Calendar backfill windows:** when `since` precedes `now - 1d`, `gws.calendar` reads `[now - 1d, now + 7d]` first and then walks backwards in seven-day chunks down to `since`, so upcoming events are read first when they fit on the opening page and every earlier week is covered without gaps before polling normally. Sub-second rounding never issues a zero-width stepping chunk, and upper bounds clamp to the maximum JavaScript `Date` (an opening call with `since === MAX_DATE_MS` sends equal extended ISO 8601 bounds). Events spanning a chunk boundary may appear in both adjacent chunks for at-least-once delivery.
- **Cursor validation:** clamps initial `since` timestamps into `[0, MAX_DATE_MS]`, rejects unknown cursor state keys and `d: false`, tightens timestamp bounds (`0` to JavaScript maximum `Date`), enforces non-empty `pageToken`, Calendar range ordering (`e > w`, `l <= w`), and drained-state invariants in both Gmail and Calendar cursors.
- **Version references:** updates `package.json`, `package-lock.json`, `fixtures/conformance.json`, `README.md`, `docs/getting-started/installation.md` and `docs/reference/contract.md` to `0.0.0-beta.3`.
- **Tests:** adds `test/unit/window-bounds.test.ts` covering Gmail `after:` bounds, `OR` and pipe-OR precedence, early page stopping guards (including exact rounding-buffer boundaries), drained cursor advancement with overlap and monotonicity, retry preservation, `TOO_LARGE` envelope pressure and `limit: 0` holdback, pre-1970 `since` clamping, multi-calendar backfill with `nextPageToken` pagination and boundary-spanning events, same-second and `MAX_DATE_MS` Calendar bounds, invalid cursor states and default spam/trash exclusion including brace-OR, pipe-OR, quoted and negated queries.

## 0.0.0-beta.2 (2026-12-27)

- **Contract:** moves to `plugin-contract` v0.0.0-beta.3, commit `adf52f959f68bab604d8a28c457f7d60a1517986`.
- **Preview truncation:** text previews over 600 characters now show the start and the end, state how many characters are omitted, and note that the full text is in `output`. Long mail recipient lines keep both the start and the end with the omitted count inside the 500-character limit.
- **Release workflow:** pins `reusable-plugin-release.yml` at `676c58ee37ae4d3661ffca68150f37bfe84adabc` and removes a missing design-document reference from `.github/workflows/native.yml`.
- **Tests:** adds confirmation decline and replay tests for `drive_share`, `commit_export` and `reply_mail`, calendar attachment preview checks, truncated preview and recipient-group checks, and scope short-name checks.

## 0.0.0-beta.1 (2026-12-27)

- **Contract:** moves to `plugin-contract` v0.0.0-beta.2, commit `e6eb2d0715665d27fbe5f921171c5de224d2c3bd`.
- **Storage of previews:** the content of a preview is deleted from the local file when its commit ends, or at the next
  preview or start after its 15 minutes if nobody commits it. The answer of a successful commit stays for at least seven
  days, so a repeated commit gets the same answer and nothing runs twice.

## 0.0.0-beta (2026-12-27)

- **Contract:** moves to `plugin-contract` v0.0.0-beta.1, commit `db6f0b6c3d407022e0ec8527df9063589a33fc10`.

`v0.0.0-beta` is a beta release for OpenCode 2.6.7.

- **Manifest v2 and OpenCode 2.6.7:** declares `capabilities.version: 2`, targets OpenCode `2.6.7`, and pins
  `@opencode/plugin` and `@opencode/sdk` to `2.6.7`. Preserves 67
  methods, 8 personal sources and 28 actions. Every action carries a title, description, `reversible` boolean and v2
  `effects` list; destructive, share, delete, export and send commits narrow to `effect: "ask"`. `gws.calendar.today`
  declares the optional `calendarId` snapshot param bound to the exact `calendar` selector with `primary` by default,
  and `gws.image` requires `fileId` bound to the exact `file` selector. Descriptions state that omitting the Gmail
  query scope excludes only drafts, Promotions and Social, while Updates, Forums, Spam and Trash remain listed with
  their labels, and distinguish host-authorised `contractRead` scope policy from ordinary direct `tools.gws.*` calls.
  The presentation sidecar replaces the seven generic scope descriptions with specific copy and covers all 38 requested
  scopes; synthetic neutral, two-brand and wrong-account connection fixtures are shipped. Tests and fixtures prove valid
  synthetic plans, refusal and approved execution for `archive_mail`, `commit_export` and `reply_mail`, including the
  native approval form, duplicate protection and generic/specialised parity. Skills, generated docs and the README
  describe the v2 flow.
- **Release readiness:** removes dead helpers, dead exports and unreachable branches; shortens every tool description to
  one line of at most 300 characters with exact inputs and routing boundaries against competing chat, notes, meeting
  and PDF plugins; sharpens both skills and corrects the Gmail attention cursor claim; and aligns generated docs,
  fixtures and the bundle with the manifest.
- **Native binary resolution for beta:** `manifest/native.json` points to the four pinned `gwscli` release assets from
  `v0.1.1` (matching `native/pins.json`). Normal installs download and verify both the gzip asset and the decompressed
  executable against the pinned SHA-256 digests and byte sizes, and re-verify cached copies on every use. `binary.path`
  remains available for explicit overrides. The release workflow skips rebuilding and attaching native files for beta
  tags that reuse `v0.1.1`.

## 0.1.1 (2026-12-21)

Restores the sources, snapshots and typed actions the official gwscli rewrite removed, on the `gwscli` architecture and
under Google's 2027 rules. Every read still goes through `runtime.read`, every change through `runtime.plan` and
`runtime.commit`, and the plugin makes no direct REST call and ships no runtime dependency.

- **Eight sources across nine services.** Four events feeds read through `events_list` with a cursor bound to the
  plugin, source, account and scope: `gws.gmail` (a Gmail search, newest or oldest), `gws.calendar` (one or more
  calendars in a seven-day window), `gws.chat` (the account's conversations) and `gws.drive` (a Drive query or the most
  recently changed files). Four snapshots read the latest state on demand: `gws.gmail.attention` (the unread inbox
  threads that need a reply, never a body), `gws.calendar.today` (today in the calendar's own time zone),
  `gws.image` (one Drive picture as a PNG, JPEG or WebP data URI) and `gws.tasks` (the open tasks). A page or a
  snapshot is trimmed so its whole answer, cursor and refusals included, stays inside the source's `maxBytes`; an item
  holding a secret is refused for good, and a page trimmed by `limit` continues where it stopped rather than answering
  its first items again.
- **Twenty-eight actions.** The six generic class actions (`gws.write`, `gws.send`, `gws.share`, `gws.delete`,
  `gws.export`, `gws.revoke`) cover all 101 gwscli commands. Twenty-two typed actions each preview and commit one named
  act backed by `runtime.plan` and `runtime.commit`, so they inherit the plugin's policy, recipient rules, audit, and
  Google's own human approval: Gmail (`reply`, `archive`, `send`, `forward`, `draft`, `label`, `trash`), Calendar
  (`rsvp`, `event-create`, `event-update`, `event-delete`), Chat (`send`, `react`, `mark-read`), Tasks (`create`,
  `complete`, `delete`) and Drive, Docs and Sheets (`share`, `comment`, `trash`, `docs.update`, `sheets.append`). Every
  preview writes nothing and enforces the service, operation, flags, policy and recipient rules before a person is asked
  to confirm, and every commit takes only the single-use `planId` its preview answered.
- **Manifest published from code.** `scripts/generate-capabilities.mjs` derives the method, source and action
  declarations from the handler table, the source modules and the action modules, so the manifest cannot drift from what
  the code serves. Every action input property carries a title.
- **Fixture and tests.** `scripts/generate-fixture.mjs` builds `fixtures/conformance.json` from synthetic data and runs
  the kit's own `record` redaction, so a page, a probe, a preview and a commit are recorded for every source and every
  action without a Google account. The synthetic `gwscli` answers reads and writes across all nine services, and the
  unit tests cover each source's cursor binding, secret refusal, page walk and empty page, every snapshot's declared
  output and `maxBytes`, and every action's preview, exact-planId commit, policy refusal and `act` door.
- **British spelling.** The plan-budget comment in `src/provider/operations.ts` says `serialised`, which matches the
  spelling the rest of the repository uses.

## 0.1.0 (2026-12-20)

Breaking greenfield release for Google's 2027 AI-agent rules.

- **Contract and presentation baseline:** adopts `plugin-contract` `v0.10.0`, checks the packaged connection metadata and exported artwork in the packed plugin, and uses the shared neutral callback page with host account confirmation.
- **Official gwscli only:** replaces the community `gws` 0.22.5 REST/Discovery client with the official Google
  Workspace CLI `gwscli` 1.0.24.1047115588, pinned by SHA-256 and byte size for macOS arm64/x64 and Linux arm64/x64,
  verified on first use, and invoked with an argv array and `shell: false`.
- **Google 2027 compliance:** direct REST operations and the Gmail MCP special case are removed. All 101 gwscli
  commands across Gmail, Calendar, Drive, Docs, Sheets, Slides, Chat, Tasks and People run through official gwscli.
  The plugin instructs users to mark OAuth clients **Use this client for an AI-powered agent** and enable the product
  API plus `*mcp.googleapis.com` service.
- **Integration-held credentials:** accounts now use the contract's `integration` mechanism (`gws`, `gws-<alias>`).
  Tokens are read from OpenCode, a broker, an environment variable or a service-account JWT minted in memory, and are
  passed only through `GWSCLI_OAUTH_TOKEN`. gwscli runs with a private HOME/XDG directory and telemetry disabled.
- **Human-in-the-loop approval bridge:** gwscli's stderr/stdin confirmation prompt is parsed and shown as an OpenCode
  session form. Only the person can answer; any failure or cancellation sends `DENY_ONCE` and maps to
  `PERMISSION_DENIED` with the contract's final next-step sentence.
- **New method surface:** `status`, `accounts_list`, `catalog`, `schema`, `read`, `probe`, `plan_write`, `plan_send`,
  `plan_share`, `plan_delete`, `plan_export`, matching `commit_*` methods, and `plan_revoke`/`commit_revoke`. Plans are
  pure previews; commits run the stored argv and recheck file fingerprints and export destinations.
- **Policy and local files:** deny-only rules for services, classes, operations, accounts, recipients, external
  recipients, public sharing, read roots and write roots. Uploads and exports need explicit roots, size caps and
  SHA-256 fingerprint checks.
- **Data retention:** local audit metadata (`plugin.gws.*` CloudEvents) is kept at most 30 days and pruned on startup
  and hourly; revoking an alias deletes its plugin metadata. Tests and fixtures are synthetic only.
- **Sources, actions, helpers and admin ops removed:** the old Gmail/Calendar event sources, snapshots, mail actions and
  Admin SDK/Discovery paths are gone. `changed` remains as the post-commit bus nudge.

## 0.0.11 (2026-12-20)

- **JSON-safe tool results (#142):** successful read, schema, plan and commit answers omit optional keys instead of
  emitting `undefined`, so OpenCode's output encoding accepts them. Covers schema request and response fields, pagination,
  plan previews, helper previews and commit receipts, with regression tests and a JSON-clean invariant across all
  register methods.
- **First-use executable download and release manifest (#141):** the runtime supplies the download gate for operation
  calls (`access: "all"` downloads on first use; `ask-changes` and `read-only` refuse and name `/gws-install` or
  `binary.path`), adds the `/gws-install` command, makes the executable diagnostics actionable, verifies the release
  manifest tag matches the package version, and rewrites `manifest/native.json` to the release tag in release prep.
- **Conditional Gmail MCP handoff (#142):** the plugin tracks each Gmail MCP server's live status from OpenCode, hands
  Gmail mailbox operations to the MCP tools only while the server is `connected`, keeps its own gws Gmail operations
  available otherwise, restores Gmail-covered operations to the register method declarations, and shows a status
  shortfall with the Google OAuth-client fix when the server is failed or needs sign-in.
- **Housekeeping:** `AGENTS.md` method count, stale host-range text, and documentation for `/gws-install`, conditional
  Gmail MCP use and fallback.
- Let hosts brand the connection screen and show descriptions for the Google scopes a sign-in requests.
- Export the Google artwork and connection details without starting the plugin.
- Pin `plugin-contract` `v0.10.0`, commit `2b82d278d07186852382fba26b51f974f3529466`.
- Check the connection metadata and exported artwork in the packed plugin.
- Use the shared neutral callback page and confirm the account in the host after approval.


## 0.0.10 (2026-12-19)

- **Release tag bump:** bumps release version to `0.0.10` (`v0.0.9` tag already existed on repository).

## 0.0.9 (2026-12-19)

- **OpenCode 2.6.4 and contract pin (`v0.9.0`):** upgrades `@opencode/plugin` and `@opencode/sdk` to `2.6.4`, sets `host.opencode` to `>=2.5.1 <2.7.0` (`tested: ["2.6.4"]`), and pins `@we-the-rebel-alliance/plugin-contract` (`plugin-contract` v0.9.0) at commit `d4a0d0db5b48e06d883555ab9fb39ba94e6c692a` over `git+https://`.
- **Session-scoped broker credentials (`src/provider/auth/broker.ts`, `src/provider/accounts.ts`, `src/accounts.ts`):** forwards `sessionID` into `connectorToken` and keys in-memory broker credential caches by `(alias, sessionID)`.

## 0.0.8 (2026-12-18)

Declares plugin-contract v0.8.0 neutral source categories for every source, removes the deprecated `x-memory2` capture-kind extension, reads the host MCP OAuth credential metadata, and completes a hosted `/connect` sign-in through a forwarded OAuth redirect:

- **Source categories:** `gws.gmail` and `gws.gmail.attention` declare `email`, `gws.calendar` and `gws.calendar.today` declare `calendar`, and `gws.image` declares `file`; `x-memory2.capture_kind` is removed from the manifest and `test/unit/capabilities.test.ts` pins the categories.
- **Contract pin:** `@we-the-rebel-alliance/plugin-contract` moves to the released `v0.8.0` tag, which names commit `97fdf34a7deb0aebacf364b94174312a9ed41eff`.
- **Host MCP OAuth metadata:** `readSignIn` and `renewableSignIn` in `src/provider/auth/credential.ts` read the shape the host stores when its MCP server runs the OAuth flow, with `client.client_id`, `client.client_secret` and a space-delimited `scope`, as well as the plugin's own flat sign-in shape, and neither changes a stored credential. That shape records no access choice, so it reads as read-only and the granted scopes still gate every call. `src/accounts.ts` reads the connection label from the connection `integration.get` projects and uses it as the signed-in address only when it is a plain email address, so a status names the account the host signed in with and never an alias. `test/unit/host-oauth-metadata.test.ts` covers both shapes.
- **Hosted `/connect` OAuth redirect:** a remote host now finishes its own `/connect` sign-in when a reverse proxy ends TLS and forwards the browser to the loopback listener. `oauth.redirectUri` and `oauth.callbackPort` take the pair per account as `accounts.<alias>.oauth`, and at top level as `options.oauth`, beside the flat `redirectUri` and `callbackPort`; a scope that gives both forms different values is refused, and the next step names the option to keep. `GWS_OAUTH_REDIRECT_URI` and `GWS_OAUTH_CALLBACK_PORT` set the same pair from the environment, read only when that scope sets neither form, so the plugin options win and half a pair is an `OPTIONS_INVALID` refusal rather than a guess. The listener answers the redirect's own pathname, `/callback` and `/`, because a proxy may forward to either of the last two; every other path is a `404`, and the state and PKCE checks still authorise each answer. `registerMcpAccounts` takes a new `onSignedIn` host callback, and the plugin passes one that clears the integration's `needs_auth` state when the sign-in completes; an observer that throws is caught, so it never rejects a callback whose token is already held. `dispose` cancels any sign-in still in flight. `test/unit/signin-flow.test.ts`, `test/unit/redirect.test.ts` and `test/unit/audit.test.ts` cover the observer, cancellation, two attempts on one fixed port, the exact refusal wording, and that no uninventoried audit event returns.
- Also includes the multi-account reconciliation merged on master for plugin-contract v0.8.0 (#134).
- `package.json`, `package-lock.json`, `fixtures/conformance.json`, `CHANGELOG.md`, install pins, and the repository style check name version `0.0.8`.

## 0.0.7 (2026-12-17)

Declares the Gmail source's memory2 capture kind, so memory2 can bind the Gmail source without a vendor table:

- **Gmail capture kind:** `capabilities.x-memory2.capture_kind` maps `gws.gmail` to `email` in `package.json`, with `gws.calendar` deliberately absent because memory2 has no connected calendar capture kind yet; `docs/capabilities.md` records the app-only declaration and `test/unit/capabilities.test.ts` pins it.
- `package.json`, `package-lock.json`, `fixtures/conformance.json`, `CHANGELOG.md`, install pins, and the repository style check name version `0.0.7`.

## 0.0.6 (2026-12-15)

Hardens `mode: "broker"` error guidance, single-retry refresh on `401` / `UNAUTHENTICATED`, and `connectorToken` routing:

- **Preserved host sign-in guidance:** `src/provider/auth/broker.ts` preserves `result.what` and `result.next` (including host-supplied sign-in URLs) on `NEEDS_SIGN_IN`, and `src/accounts.ts` (`integrationConnection`) plus `src/provider/auth/status.ts` surface `nextStep` through `status` and `probe`.
- **Broker retry on `401` / `UNAUTHENTICATED`:** `src/provider/auth/broker.ts` (`createBrokerCredentialCache`), `src/accounts.ts` (`integrationTokenProvider`), and `src/provider/accounts.ts` (`Accounts.run`) evict the cached broker token and perform a single `forceRefresh: true` retry via `connectorToken` when Google returns `401` / `UNAUTHENTICATED`.
- **Clean `connectorToken` routing and probe remediation:** `src/accounts.ts` always calls `connectorToken` first in `mode: "broker"` instead of bypassing it via `hasHostBroker` into persisted `ctx.integration` credentials, enforces `refresh`/`clientSecret` refusal in both `integrationTokenProvider` and `integrationConnection`, and `src/handlers/probe.ts` emits broker connector remediation instead of `/connect`.
- `package.json`, `package-lock.json`, the built `dist/index.js`, `fixtures/conformance.json`, `CHANGELOG.md`, and install pins name version `0.0.6`.

## 0.0.5 (2026-12-15)

Adopts `@we-the-rebel-alliance/plugin-contract` `v0.7.0` (`5d923a0523b0aed03313f5882d7735cef458f382`) and wires Wave A host-brokered `connectorToken("gws", ...)` authentication for `mode: "broker"` accounts:

- **Host connector-token broker (`mode: "broker"`):** `src/provider/auth/broker.ts` delegates to `plugin-contract`'s `connectorToken(kind, options)` (`Symbol.for("opencode.plugin.connectorToken")` or `OPENCODE_CONNECTOR_TOKEN_URL`) with default connector kind `"gws"`, optional `accounts.<alias>.broker.orgId` and `connectorKind`, zero `clientSecret` / `refresh_token` persistence in `opencode.db` / `opencode.json` / disk, and clean `AUTH_REQUIRED` refusal when the host bridge is absent.
- **Standalone personal modes preserved:** interactive OAuth (`accounts.<alias>.oauthClient` / `redirectUri` / `callbackPort`), `credentials_file`, and `access_token` behave identically when `mode !== "broker"`.
- `package.json`, `package-lock.json`, the built `dist/index.js`, `NOTICE`, `fixtures/conformance.json`, and the install pins name version `0.0.5`.

## 0.0.4 (2026-12-14)

Moves the plugin to OpenCode 2.5.1 and plugin-contract v0.6.0, and adopts the organisation's repository standards
check. No rule is loosened and no manifest method changes.

- **OpenCode 2.5.1.** `@opencode/plugin` and `@opencode/sdk` move from 2.4.5 to 2.5.1, and
  `capabilities.plugin.host` becomes `>=2.4.5 <2.6.0` with `tested: ["2.5.1"]`. The host suite and the pack check run
  on 2.5.1, the pack check proves the range floor at 2.4.5, and its stock binary comes from `OPENCODE_BIN_2_4_5`. The
  recorded status answer is 0.0.4 on host 2.5.1.
- **`plugin-contract` 0.6.0.** The pin moves from the tag `v0.5.0` to the tag `v0.6.0`, which names the commit
  `b3af392c48abf670a85706b13230af0db119d63e`, and `NOTICE` names the new version. The account recorder continues the
  call's W3C trace, so `status` passes `call.traceparent` and `call.tracestate` into `accountTelemetry.record`, and the
  register's `telemetry` wiring names the package version.
- **The organisation's reusable workflows.** `ci.yml` calls `reusable-actionlint.yml` at `master` and adds the
  `repo-check` job, which calls `reusable-repository-check.yml` at `master` with `kind: plugin`; the required `ci`
  check needs it too. `release.yml` keeps its pinned commit and now pins
  `df619fa03ec7fcd69cf0c415170edc204c6418b9`.
- **Decision 0058's house style.** `LICENSE` names `we-the-rebel-alliance` as the copyright holder, `AGENTS.md` stays
  inside its line budget with no stale release literal, and the README carries the managed header. The install pins
  are `#v0.0.4`.

## 0.0.3 (2026-12-08)

Moves the plugin to OpenCode 2.4.5 and plugin-contract v0.4.3. It also ships the `v0.0.0` wave that master carried
unreleased: a clean release of `gws` on plugin-contract v0, declared actions for every write, no product brand in what
it ships, and its documentation set in OpenMono.

- **OpenCode 2.4.5:** `@opencode/plugin` and `@opencode/sdk` move from 2.4.1 to 2.4.5, and
  `capabilities.plugin.host.tested` names `2.4.5`. The host range stays `>=2.4.1 <2.5.0`, so a 2.4.1 install still
  starts. CI and the `native` build set `NODE_EXTRA_CA_CERTS` to the runner's CA bundle because the `boxd-public` runner
  intercepts TLS.
- **plugin-contract v0.4.3:** the pin moves from `v0.4.1` to `v0.4.3`, commit
  `a1c2ddc6f4337d061285081cb70a884ce8891f90`, over `git+https://`. That wave trusts RPC output schemas with `pattern`
  keywords (0.4.1), makes a declined change final (0.4.2, P0-4), names a commit `commit_<action>` (0.4.2, P1-3, a
  convention), keeps a `share_*` method that only previews as class `read` (0.4.3) and adds `AutomationApi.run` for
  2.4.5. `PERMISSION_DENIED` now states the refusal is final, and the generated tables write `none` in an empty cell
  instead of an em dash. None of those rules changes this plugin's code, plan or commit.
- **The `v0.0.0` wave, uncommitted to a release until now:** Gmail on Google's MCP server with its 30 tools classified
  one by one; one pipeline for Calendar, Drive, Docs, Sheets, Tasks, Chat, Meet, Classroom, Forms, Keep, Slides, People
  and Admin Reports over the pinned `gws` 0.22.5 catalogue; six plan and commit classes, each with a declared action; the
  attention feed with `gws.mail.reply` and `gws.mail.archive`; and fresh docs, skills and `AGENTS.md`.
- **The reusable workflows:** `reusable-actionlint.yml` and `reusable-plugin-release.yml` pin `.github` at
  `9845d9676dc7424f09171cec82ebefa97e77b88a`.
- **The version is read, not restated:** the release-line, version, capabilities and pack tests read `package.json` or
  the recorded answer, so the next bump changes one line. `manifest/native.json` keeps its native run's tag and the
  release writes its copy for the tag it publishes, so its test accepts any release tag.
- `package.json`, `package-lock.json`, the built `dist/index.js`, `NOTICE` and this changelog name version 0.0.3.

## 0.0.0 (2026-12-06)

The clean release of `gws` on plugin-contract v0: a reusable Release, declared actions for every write the plugin owns,
no product brand in what it ships, and its documentation set in OpenMono.

### Added

- The contract pin moves to `@we-the-rebel-alliance/plugin-contract` `v0.4.1`, commit
  `ae5b758c92cc6652d8738ce130b766026cfbbabd`, over `git+https://`, the wave release that carries the action metadata,
  the event schemas and the package rules, with the event page schema that OpenCode 2.4.1 can encode. `package.json` and `docs/development/testing.md` name the tag,
  `package-lock.json` pins the commit, and `README.md` and `docs/reference/contract.md` name both.
- **Gmail on Google's MCP server.** One Gmail server per account alias, with Google's 30 Gmail tools passed through and
  classified one by one: a send or a delete asks first, and the plugin's own reads refuse an operation the server
  covers.
- **One pipeline for every other service.** Calendar, Drive, Docs, Sheets, Tasks, Chat, Meet, Classroom, Forms, Keep,
  Slides, People and Admin Reports resolve through the pinned `gws` 0.22.5 catalogue, classify, apply the policy, build
  the command, run it and parse the answer.
- **Plans and commits.** Six classes (`write`, `send`, `share`, `delete`, `export` and `admin`) each have one dry-run
  plan and one commit that takes only the single-use `planId`. A recipient that changed after the preview is refused.
- **Declared actions.** `gws.write`, `gws.send`, `gws.share`, `gws.delete`, `gws.export` and `gws.admin` each pair their
  plan with their commit in `capabilities.actions`, with a title on every property of their input schema, so an app
  previews and commits them under a host-signed grant. `gws.mail.reply` and `gws.mail.archive` cover the attention
  feed.
- **Sources and status.** Gmail messages, Calendar meetings, today's agenda, a Drive image and the attention feed, each
  as a cursor-based event or a snapshot with an `untrusted` mark; `status` names every alias's sign-in and the
  shortfalls it can fix.
- **One sign-in page.** The plugin's Google sign-in answers in the contract's one page, in the plugin's own brand, with
  no other host's mark and nothing fetched.
- **A reusable Release.** The release workflow calls the organisation's reusable plugin release, which publishes the
  packed package, `conformance.json` and bare-filename `SHA256SUMS`; a second job attaches the pinned `gws` executables
  and their provenance after the Release exists. Nothing is published to npm.
- **Self-hosted typefaces.** The documentation keeps OpenMono 1.001 for every code surface and Inter 4.1 for normal
  text in `docs/fonts/`, with each face and its licence pinned, and no page asks another host for a font.
