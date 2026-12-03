# Changelog

## Unreleased

- A scope refusal carries the contract's shortfall, with the account and what allows it; `status` lists each ready account's shortfalls, and a per-service `access` map names the services Read and write changes.
- The Release's `native.json` names the tag it releases, so a host can pin it by its native programs.

## 0.0.2 (2026-12-01)

A patch release: Google sign-in's pages come from the deployment, and status records each account's sign-in.

- The OAuth callback page is the deployment's one sign-in page, in its brand, with the same status codes, titles and
  sentences.
- `status` records one account event for each sign-in and each sign-out.
- The release's `SHA256SUMS` names its files by bare name, so `sha256sum -c SHA256SUMS` passes in the folder a person
  downloads.
- `cross-spawn` is 7.1.2, past GHSA-ghv9-86vm-4v8m.

## 0.0.1 (2026-12-01)

The first patch release: Gmail moves onto Google's Gmail MCP server, and a read narrows to one search.

- Gmail mailbox tools come from Google's Gmail MCP server, one server per account alias with the plugin's Google sign-in.
- A `gws.gmail` read takes one Gmail search and an order: oldest for the feed, newest for the newest matches of the
  window.
- The Gmail thread view is declared on `gws_get_thread`.
- An exported Gmail attachment that gws prints as JSON is decoded and saved.
- `NOTICE` carries every licence the committed bundle inlines.

## 0.0.0 (2026-11-25)

The first release of `gws` on plugin-contract v0.

- One `gws` name for the plugin id, tool namespace, RPC id, permission actions, integrations and bus event.
- 20 methods: eight reads (`status`, `catalog`, `schema`, `read`, `events_list`, `calendar_today`, `images_read`,
  `probe`), six dry-run plans (`plan_write`, `plan_send`, `plan_share`, `plan_delete`, `plan_export`, `plan_admin`) and
  six matching per-class commit tools (`write`, `send`, `share`, `delete`, `export`, `admin`).
- Four sources, with a Google service each: `gws.gmail`, `gws.calendar`, `gws.calendar.today` and `gws.image`.
- Accounts through the contract's `accounts` module: one OpenCode integration per alias (`gws`, `gws-work`), with
  interactive OAuth, credentials-file and access-token profiles.
- Access through the contract's `access` module; one `register` call wires every tool, Code Mode entry, RPC method and
  permission rule.
- Plans and commits through `methods.plans` and `methods.commits`; each plan covers exactly its class, and each commit
  takes only its plan's `planId`.
- A `changed` bus event after a write, send or delete that changes a declared Gmail or Calendar source.
- The pinned `gws` 0.22.5 provenance and the verified `gws-<target>.gz` assets ship with v0.0.0; `manifest/native.json`
  is packaged and native calls resolve the pinned executable. No OAuth client ships.
