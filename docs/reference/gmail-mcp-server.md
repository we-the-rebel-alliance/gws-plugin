# Gmail's MCP server

[Google Workspace MCP servers](https://developers.google.com/workspace/guides/configure-mcp-servers) were checked on
28 November 2026. Google publishes one per product, with Gmail's at `https://gmailmcp.googleapis.com/mcp/v1`; the
plugin registers that server once per account alias and passes its 30 Gmail tools through with their classes:
`search_threads` and the other reads are `read`, and a send or a delete asks first.

A Gmail operation those tools cover is handed to Google's server only while the server is connected for an
interactive account. Then `read`, `plan_write`, `plan_send` and `plan_delete` refuse it and name the tool, the catalogue
hides it, and the plugin's own gws operations do not run it. When the server is not connected (`failed`, `needs_auth`,
`pending`, `disabled` or `missing`), the plugin's own gws operations stay available for those Gmail operations and the
catalogue keeps them; no Gmail MCP tool is named. `plan_export` and `plan_admin` always keep the covered reads, because
an export to a file and an admin audit are acts Google's server does not offer. The plugin also keeps what the server
does not offer: its Gmail sources, Gmail settings, attachments and history, exports to a file, and plan-then-commit for
every other service.

Calendar, Drive, Docs, Sheets and the other products stay on the pinned `gws` executable, because the contract
registers one MCP server per alias and Google publishes one server per product. The follow-up that lifts that limit,
so each product's tools can follow, is
[plugin-contract#109](https://github.com/we-the-rebel-alliance/plugin-contract/issues/109): several MCP servers per
account alias, one per product. A headless profile, which has no MCP sign-in, keeps the plugin's own Gmail operations
too.

## The client

Google requires two settings on the OAuth client before its Gmail MCP server accepts the token:

- in **Google Auth Platform → Clients**, select **Use this client for an AI-powered agent**;
- in the client's Google Cloud project, enable `gmailmcp.googleapis.com` with `gmail.googleapis.com`.

[Google's setup guide](https://developers.google.com/workspace/guides/configure-mcp-servers) lists the guide's other
services.

When the server fails to connect, OpenCode's raw MCP error is never stored or shown. The plugin tracks only the server
status. A ready interactive account with Gmail enabled shows a Gmail MCP shortfall in `status` while the server is not
connected: `fix: "settings"` when the server failed, `fix: "sign_in"` when it needs sign-in, and `fix: "none"` while it
is pending, disabled or missing. The failed shortfall names this fix: mark the OAuth client **Use this client for an
AI-powered agent** in Google Auth Platform, enable `gmailmcp.googleapis.com` with `gmail.googleapis.com`, then sign in
and reload. The `needs_auth` shortfall names `/connect`; the other states say to read status and reload. The account
stays `ready` and the plugin's own gws operations keep working meanwhile.

## The tools

The manifest declares each tool as an `mcp:` row with its class and `effect: "ask"`, and the server name carries the
alias: `gws_<tool>` for the default account and `gws-<alias>_<tool>` for another. [Capabilities](../capabilities.md)
has the full list, and [Accounts](../accounts.md) has the server names and the sign-in.
