# Changelog

All notable changes to the Google Workspace plugin are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the release line starts at `v0.0.0`.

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
