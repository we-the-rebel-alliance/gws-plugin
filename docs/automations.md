# Automations

The plugin declares four events sources, one per service a feed makes sense for: Gmail threads, Calendar meetings, Chat
messages and Drive files, read through `events_list` with a cursor bound to the account and scope. A snapshot source
covers the latest state instead: the attention inbox, today's agenda, one picture and the task list, read on demand
through their own methods. A successful commit also emits the `changed` bus nudge for apps that want to refresh what
they show.

<!-- generated:automations -->
| Source | Method | Provider floor | Suggested | Signals |
|---|---|---|---|---|
| `gws.gmail` | `tools.gws.events_list` | 1 min | 2 min | `bus` |
| `gws.calendar` | `tools.gws.events_list` | 1 min | 10 min | `bus` |
| `gws.chat` | `tools.gws.events_list` | 1 min | 5 min | `bus` |
| `gws.drive` | `tools.gws.events_list` | 1 min | 15 min | `bus` |
<!-- /generated:automations -->

## Using tools from an automation

Call the plugin tools through Code Mode or RPC with an explicit account alias when more than one account is configured.
Use `catalog` and `schema` to discover the operation and flags, then `read` or a plan and commit pair. Google approval
prompts still require a person; an unattended agent stops at the prompt instead of approving it on the person's behalf.

Keep each feed's cursor in that automation's state and pass it back unchanged. A page carrying `failed[]` holds your
cursor back, so pass the cursor you sent again rather than inventing one. A Gmail cursor keeps its original `since`
boundary across calls and requires a hydrated thread to match the requested id and be readable, a drained Calendar
cursor starts a fresh polling window, and a Chat cursor preserves the full remaining conversation frontier and a
bounded covered-page prefix across same-page reorders; a changed covered page, a repeated, cycling or no-progress page
token, an oversized page, frontier or prefix and legacy positional Chat cursors are refused instead of skipping one.
