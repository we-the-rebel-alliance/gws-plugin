# Gmail's MCP server

[Google Workspace MCP servers](https://developers.google.com/workspace/guides/configure-mcp-servers) were checked on
28 November 2026. Google publishes one per product, with Gmail's at `https://gmailmcp.googleapis.com/mcp/v1`; the
plugin registers that server once per account alias and passes its 30 Gmail tools through with their classes:
`search_threads` and the other reads are `read`, and a send or a delete asks first.

A Gmail operation those tools cover is not the plugin's own any more: `read`, `plan_write`, `plan_send` and
`plan_delete` refuse it and name the tool. The plugin keeps what the server does not offer: its Gmail sources, Gmail
settings, attachments and history, exports to a file, and plan-then-commit for every other service.

Calendar, Drive, Docs, Sheets and the other products stay on the pinned `gws` executable, because the contract
registers one MCP server per alias and Google publishes one server per product. The follow-up that lifts that limit,
so each product's tools can follow, is
[plugin-contract#109](https://github.com/we-the-rebel-alliance/plugin-contract/issues/109): several MCP servers per
account alias, one per product. A headless profile, which has no MCP sign-in, keeps the plugin's own Gmail operations.

## The client

Google requires two settings on the OAuth client before its Gmail MCP server accepts the token:

- in **Google Auth Platform → Clients**, select **Use this client for an AI-powered agent**;
- in the client's Google Cloud project, enable `gmailmcp.googleapis.com` with `gmail.googleapis.com`.

[Google's setup guide](https://developers.google.com/workspace/guides/configure-mcp-servers) lists the guide's other
services.

## The tools

The manifest declares each tool as an `mcp:` row with its class and `effect: "ask"`, and the server name carries the
alias: `gws_<tool>` for the default account and `gws-<alias>_<tool>` for another. [Capabilities](../capabilities.md)
has the full list, and [Accounts](../accounts.md) has the server names and the sign-in.
