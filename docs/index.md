# Google Workspace plugin for OpenCode

Google Workspace is Gmail, Calendar, Drive, Docs, Sheets, Tasks and the other services a person works in all day. This
plugin puts them in OpenCode: Google's own Gmail MCP server carries the mailbox tools while it is connected, the
plugin's own gws operations carry them otherwise, and a pinned, verified `gws` 0.22.5 executable carries Calendar,
Drive, Docs, Sheets and the rest, all on the same Google sign-in.

It is for a person or a team who works in OpenCode and wants the Workspace in the agent's hands without giving up the
gate: every change the plugin owns is a dry-run plan with its command, its recipients and Google's answer, and only a
matching one-time commit makes it. Several accounts can be signed in at once, one per alias, and the plugin ships no
OAuth client.

## Where to start

- [Installation](getting-started/installation.md): add the plugin, sign in and download or verify the executable.
- [Quickstart](getting-started/quickstart.md): the first read, the first change and a second account.
- [Configuration](configuration.md): every option and a full example.
- [Accounts](accounts.md): one Gmail MCP server per alias, its status shortfall and the fallback.
- [Writing changes](guides/changes.md): the six class plans and their commits, and the two mail actions.
- [Capabilities](capabilities.md): every method, source and pass-through tool.
- [Security](security.md): what leaves the machine and what the plugin never does.
