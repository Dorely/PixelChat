# Agent workbench

PixelChat ships a Windows and Linux x64 console command and stdio MCP server for Codex, Claude Code,
and other harnesses. Both drive the desktop app's library, reviews, notes, and exports
through the same operation registry as the UI, with origin `agent` (excluding in-app image
generation and job operations: `generate_images`, `edit_image`, `jobs_get`, `job_cancel`).
External agents generate and edit art with their own tools and import results into PixelChat
for review. They need no separate Node installation, credentials, daemon, or remote service.
The desktop starts on demand and stays open when clients disconnect.

## Install

The Windows installer adds `resources\agent` to the user PATH (removed again on uninstall);
open a new terminal afterward. The Linux .deb links `/usr/bin/pixelchat` to
`/opt/PixelChat/resources/agent/pixelchat` (the desktop app itself is `/opt/PixelChat/pixelchat`,
started from the app menu). The AppImage is mounted at a new path on every run, so it offers no
CLI on PATH, and Settings refuses MCP registration from it; the skill still installs.

```powershell
pixelchat help
pixelchat skill install --scope project --project C:\work\game --target claude --target codex --mcp --dry-run
pixelchat skill install --scope project --project C:\work\game --target claude --target codex --mcp
pixelchat skill install --scope user --target claude --mcp
pixelchat skill install --scope user --target antigravity
pixelchat skill status --scope project --project C:\work\game --target claude --mcp
pixelchat skill uninstall --scope project --project C:\work\game --target claude --mcp
```

Settings → Agent integration offers the same install, preview, status, uninstall, and
conflict replacement, plus a connection check.

| Scope | Codex skill | Claude Code skill | MCP configuration |
| --- | --- | --- | --- |
| Project | `<project>/.agents/skills/pixelchat` | `<project>/.claude/skills/pixelchat` | `<project>/.codex/config.toml`, `<project>/.mcp.json` |
| User | `~/.agents/skills/pixelchat` | `~/.claude/skills/pixelchat` | `$CODEX_HOME/config.toml` (default `~/.codex`), `~/.claude.json` |

Antigravity shares the project skill directory with Codex. User-scope installation places the skill in `~/.gemini/config/skills/pixelchat`, shared by the Antigravity App, CLI, and IDE. [Google Antigravity skill locations](https://antigravity.google/docs/skills)

For Codex and Claude Code, MCP registration happens only with `--mcp`. The server is named `pixelchat` and points at
the installed runtime and CLI by absolute path, so project registration is machine-local
and moving the app requires reinstalling. Identical files are not rewritten. Differing
skill files or a different `pixelchat` MCP entry fail before writing unless `--force`,
which backs the originals up beside them. Uninstall removes only installed files and the
server entry; backups remain. `--directory` installs the skill under a custom parent.

The skill (`resources/skill`) holds the workflow and library/export references. Its
`guidance.json` records the reference hash; the `guidance` operation returns the app's
current hash so an agent can tell when its installed copy is stale. Upgrading an older
install with `--force` removes the retired `references/image-editing.md` file (keeping a
backup beside it).

## CLI

```powershell
pixelchat status
pixelchat tools
pixelchat guidance
pixelchat call search_items --json '{"projectId":"...","status":"pending_export"}'
pixelchat call review_get --input request.json
pixelchat watch-review <projectId> <reviewId> [--from user|any] [--once]
pixelchat mcp
```

Every command prints one JSON envelope (`{ ok, result }` or `{ ok: false, error: { code,
message, details? } }`) and exits 1 on failure. `tools` lists every operation with its JSON
schema. Requests time out after 31 minutes, covering the longest operation wait.

`watch-review` holds one connection for a review and prints JSON lines instead of an
envelope: `watch.started` (with the review and cursor), each activity entry as it happens
(by default only the user's: decisions, notes, replies, resolution, entry changes), and
`watch.ended` when the review is completed (`--once` also ends after the first batch). It
keeps its cursor across app restarts, printing `watch.retrying` while PixelChat is
unreachable. Run it in the background and react to each line, for example with a harness's
output monitor.

## MCP

Tools mirror the agent operation catalog (excluding in-app image generation and job tools). Results arrive as JSON text and structured content;
`view_image` also returns its PNG as image content so the agent sees the art. Review
results carry a resource link.

Resources, with subscription notifications (modern clients receive updates without
subscribing):

- `pixelchat://projects/{projectId}/reviews/{reviewId}`: the review with entries,
  decisions, and note threads. Updates on any review activity, including notes.
- `pixelchat://projects/{projectId}/pending-exports`: items whose selected version
  differs from the source file. Updates when that set or a selected version changes,
  for example after the user picks an edit result or an export lands.
- `pixelchat://guidance`: the current workflow and library references.

Notifications are a convenience. The durable path is waiting calls: `review_wait` (pass
the previous `cursor` as `afterSeq`) and `activity_get` with `afterSeq` and `wait`.
`review_wait` defaults to 50 seconds because some clients end tool
calls after 60 (Codex's `tool_timeout_sec`); the Codex installer entry raises that to 1900
seconds so longer waits fit. Background watches never launch the desktop; they retry with
backoff while it is closed.

## Bridge and security

The app listens on a random local endpoint and accepts one newline-delimited JSON request
per connection, authenticated with a random 256-bit token compared in constant time.
Unauthenticated connections are dropped after 60 seconds and requests over 2 MiB are
refused. `src/shared/discovery.ts` publishes the endpoint and token:

- Windows: a named pipe `\\.\pipe\pixelchat-<random>`, written to
  `%APPDATA%\PixelChat\bridge\endpoint.bin`, encrypted with DPAPI for the current user, in a
  directory whose ACL admits only that user and SYSTEM.
- Linux: a Unix socket `~/.config/PixelChat/bridge/pixelchat-<random>.sock` and a plain
  `endpoint.json` (mode 0600), both in the owner-only (0700) `bridge` directory. Sockets left
  by a crashed app are removed at the next start.

Both are regenerated on every start, and the discovery file is removed on quit. If the
bridge cannot start, the app records `bridge.failed` in its diagnostic log and runs without
agent access.

The CLI checks a discovered bridge with a 5-second `status` probe. If the probe fails while
the process that published discovery is still running (paused in a debugger, or hung), it
fails at once with `APP_UNAVAILABLE`. When discovery is missing or its process is gone, it
starts the app and waits up to 30 seconds for the bridge.

On Linux the CLI starts the packaged `pixelchat` beside `resources` directly. On Windows the
packaged `PixelChat.exe` is started through `explorer.exe`. An
agent's MCP server may run inside a packaged app's container (Claude Desktop is MSIX), where
a child process's `%APPDATA%` is redirected to that app's private storage; started there,
PixelChat would keep a separate profile and publish discovery other callers cannot see. In
development the CLI starts the repository's Electron directly, so start the development app
yourself when an agent in such a container uses the development CLI.

`pixelchat mcp` and `pixelchat tools` use the catalog built into the CLI and do not contact
the app, so an MCP client connects immediately. Each tool call reaches the app as above;
when it cannot, the call returns an error result with the `APP_UNAVAILABLE` message.

`native/helper.cpp` (`pixelchat-helper.exe`, Windows only) does the Windows work: DPAPI protect and
unprotect, the private directory ACL, and the installer's PATH entry, which it records in
`HKCU\Software\PixelChat` so uninstall removes only what it added.

## Build

`npm run build` runs `scripts/build-agent.mjs` after the app build. It bundles the CLI to
`out/agent/cli.cjs`, writes the skill to `out/skill`, and downloads the pinned Node runtime
(`v24.21.0`). On Windows it saves `node.exe` (SHA-256 checked) as `pixelchat-runtime.exe`,
writes `pixelchat.cmd`, and builds the helper with CMake (falling back to the Visual Studio
copy found by vswhere). On Linux it checks the official `linux-x64` archive, extracts
`bin/node` (checked again) as `pixelchat-runtime`, and writes the `pixelchat` shell launcher,
which follows its `/usr/bin` link to find the runtime. electron-builder copies `out/agent` and
`out/skill` to `resources/agent` and `resources/skill`. `installer/agent.nsh` adds and removes
the Windows PATH entry; `installer/linux-after-install.sh` and `linux-after-remove.sh` are
electron-builder's .deb scripts with the `/usr/bin/pixelchat` alternative pointed at the CLI.
