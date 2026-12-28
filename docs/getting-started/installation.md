# Installation

## Install the plugin

```sh
opencode plugin add github:we-the-rebel-alliance/gws-plugin#v0.0.0-beta.11
```

`v0.0.0-beta.11` is a beta release for OpenCode 2.6.7.

OpenCode loads the committed bundle. The package has no runtime dependencies and no install scripts.

## Install the gwscli binary

At `access: "all"` the first call that needs the binary downloads the official `gwscli` release asset for this platform
from the plugin's GitHub Release, checks its size and SHA-256, verifies the version and caches it.

At `access: "ask-changes"` or `"read-only"`, automatic download is disabled. Run this command in OpenCode once:

```text
/gws-install
```

Alternatively set `binary.path` to an absolute path of the official `gwscli` `1.0.24.1047115588` executable outside
the project directory. The file must not be group or world writable.

Supported targets are macOS arm64 and x64, and Linux arm64 and x64 with glibc. The repository pins the upstream
binary and gzip digests in `native/provenance.json`, `native/pins.json` and `manifest/native.json` (which points beta
releases at the four `v0.1.1` release assets). Downloads and cached executables are checked against both SHA-256 digests
and byte sizes; `binary.path` remains supported as an explicit override.

## Create a Google OAuth client

For interactive accounts:

1. Create or choose a Google Cloud project and enable each product's API and its `*mcp.googleapis.com` service. For
   example Gmail needs `gmail.googleapis.com` and `gmailmcp.googleapis.com`; Tasks needs `tasksmcp.googleapis.com`.
2. In Google Auth Platform, create a Desktop app OAuth client and select **Use this client for an AI-powered agent**.
3. Keep the client ID and secret for `/connect`. The plugin ships no client.

Google requires the agent mark for OAuth clients that call Workspace MCP services. Clients that are not marked by
12 November 2026 permanently cannot call those services; create a new agent client if an old client cannot be changed.

## Enable the binary for tests

A development checkout can fetch the pinned binary into its cache:

```sh
npm ci --ignore-scripts
npm run fetch:gwscli
```

Then point `binary.path` at `.cache/gwscli/<target>/gwscli` if you want a test to use the cached copy.
