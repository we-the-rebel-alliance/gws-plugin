# Automations

The plugin declares no events sources in this release. Calls are made directly through the register methods, Code Mode
or RPC, and a successful commit emits the `changed` bus nudge for apps that want to refresh what they show.

<!-- generated:automations -->
<!-- /generated:automations -->

## Using tools from an automation

Call the plugin tools through Code Mode or RPC with an explicit account alias when more than one account is configured.
Use `catalog` and `schema` to discover the operation and flags, then `read` or a plan and commit pair. Google approval
prompts still require a person; an unattended agent stops at the prompt instead of approving it on the person's behalf.
