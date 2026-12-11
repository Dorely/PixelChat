# PixelChat architecture

## Runtime and ownership

PixelChat uses Electron, React/TypeScript, electron-vite, and electron-builder with a
Windows x64 NSIS target and Linux x64 AppImage and .deb targets (see Packaging and releases).
Exact versions live in the lockfile. This document describes
implementation; [verification](verification.md) records actual checks.
[VISION](../VISION.md) remains product intent.

The main process owns persistence, media, providers, credentials, jobs, and turns.
React owns presentation, selection, and forms. The sandboxed, isolated preload exposes
fixed typed operations. The renderer has no Node integration.

The profile lives at `%APPDATA%/PixelChat` (Linux: `$XDG_CONFIG_HOME/PixelChat`, default
`~/.config/PixelChat`): `library.sqlite` (WAL, foreign keys on) and
`logs/diagnostics.jsonl`. Credentials go only through `providers/secrets.ts` (Electron
`safeStorage`); none are stored in SQLite, logs, or prompts.

## Operations and renderer bridge

`src/main/operations.ts` is the single operation registry. Each operation has a strict
zod schema and description, defined in `src/shared/operation-catalog.ts` so the CLI can
list tools without the app; the UI calls it with origin `user`, and the inline assistant,
the CLI, and MCP (through the local bridge) call it with origin `agent`. Failures return `{ ok: false,
error: { code, message } }` envelopes with redacted messages.

The renderer reaches the main process through one IPC channel, `pixel:call`, limited to
fixed commands (`snapshot`, `setActiveProject`, `operation`, `chooseDirectory`,
`openLogs`, `uiReady`, `uiAcknowledge`, `installIntegration`, and the credential commands
`codexLogin`, `codexCancelLogin`, `codexLogout`, `saveGeminiKey`, and the chat commands
`chatMessages`, `sendMessage`, `cancelTurn`, `chatContext`, `setActiveChat`,
`saveChatProvider`, `deleteChatProvider`, `listChatModels`, `testChatModel`,
`saveChatModel`, `deleteChatModel`) with zod tuple schemas. Requests from any frame
other than the main window's top frame are rejected. Store changes are debounced into
`pixel:changed`; the renderer then refreshes its snapshot. Operations can drive the view
through `ui-port.ts`, which sends `pixel:ui-command` and waits up to 15 seconds for the
renderer's acknowledgement.

The window has no menu, denies `window.open`, navigation, and permission requests, and
loads media only through the `pixel-media://` protocol. It reopens at its last size,
position, and maximized state (the `window-bounds` setting) when a display can still show it.

Renderer preferences live in its local storage: theme, viewer and edit options, and the
layout (`pixelchat.layout`: the workspace view and whether the chat sidebar is shown, and its
width). Hiding the sidebar keeps it mounted, so a composer draft survives; the toggle is in
the top bar and the viewer header. The snapshot's `chat.configured` says whether a chat model
can run (Codex signed in, or a tested custom model saved); until one can, the sidebar and both
toggles are absent, and the remembered choice is kept and applies once one is configured. The browser host picks a new port per run, so these last
across reloads there but not across its runs.

## Browser development host

`npm run dev:browser` builds the app and starts Electron with `PIXELCHAT_BROWSER=1`
(unpackaged only). Instead of a window, a loopback HTTP server serves the built renderer
plus `/rpc` (the same fixed commands), `/events` (server-sent change and UI-command
events), and `/media/`. It uses the real profile, so browser checks touch the same
library as the desktop app.

## Persistence

Schema version 9 holds `settings`, `projects`, `sessions`, `sources`, `items`,
`revisions`, `activity`, `reviews`, `review_entries`, `notes`, `jobs`, and the chat tables
`messages`, `chat_history`, and `tool_calls`; migrations run in order, and project and
session deletion cascade. A `Default` project is created
when none exist, and the active project is kept in the `project-active` setting.

Every mutation appends an `activity` row (project, origin, kind, item or review, data).
`activity_get` pages it by `seq` (optionally for one review or item) and can wait for the
next matching change; agents follow it to see what the user did. `review_wait` is the
review-shaped wait described below.

## Library and media

A **revision** (a version) is an immutable media asset: once stored it never changes,
and nothing is overwritten in place. An **item** is a lineage that groups the versions of
one artwork (as imported, rescanned, generated, and edited, each with a `parentId`), with
pointers to the selected and synced versions. A version's exact
bytes live at `originals/<revisionId>.<ext>` under the profile, with a 384 px WebP
thumbnail at `thumbnails/<revisionId>.webp`. Files are written to a `.partial` name and
renamed into place. Width, height (of one frame), frame count, format, alpha presence, and
whether any pixel is transparent come from sharp for images and animations, and from FFprobe/FFmpeg
for videos. Animated GIF and WebP versions check opacity exhaustively across all frames in bounded
page chunks (staying within sharp's pixel limits) and build an animated WebP thumbnail when small
enough, falling back to a still frame-0 thumbnail for long/high-resolution animations; the viewer
decodes the original with `ImageDecoder` and draws indexed frames on a canvas.
MP4, WebM, and MOV retain their original bytes, probe exact display dimensions (accounting for
rotation and SAR), frame count, FPS, duration, container start offset, audio, and packet timestamps
with FFprobe (pinning explicit `-f mov`/`-f matroska` demuxers), inspect alpha videos exhaustively
in one streaming FFmpeg pass, and extract a representative WebP thumbnail (downscaling before
`thumbnail=n=...` to bound memory). Natively playable videos stream directly from the original
through HTTP Range requests (`206 Partial Content`); non-native codecs (such as MOV, HEVC, ProRes,
10-bit, or H.264/AAC on Linux) are fast-transcoded to a WebM playback copy (`thumbnails/<id>.playback.webm`)
with `-fps_mode passthrough -enc_time_base demux` preserving audio, alpha, and VFR timestamps, and
the viewer falls back to on-demand `?transcode=1` if `<video>` ever cannot decode an original.
Canonical video timing (`fps`, `duration`, `startOffset`, `hasAudio`, and VFR `pts`, probed and
cached on disk for VFR and legacy pre-v0.8 revisions) is served over `pixel-media://frames/<revisionId>`.
The viewer plays videos in a native `<video>` element gated on both video load and timing readiness
with exact frame seeking, timecode, playback speed (`0.25×`–`2×`), and audio mute/unmute; `view_image`
extracts the matching exact frame directly from the original via FFmpeg.
The `playback` and `frames` media routes share the same active-project scope as `original` and `thumb`.
Versions stored before schema 4 count as one frame. Provenance is stored as JSON
per revision (video revisions record `provenance.video` metadata).

A **source** links a folder (absolute root, include and exclude globs over forward-slash
relative paths, case-insensitive). Dot-folders such as `.godot` are skipped, and only
PNG, WebP, JPEG, GIF, MP4, WebM, and MOV files are imported. Scans run in the background, four files at a
time, and report progress through `sources_list`/`source_get`:

- a new path creates an item whose collection is its folder;
- a path whose bytes hash differently from the synced revision gets a new version in
  the item's lineage (parent = previous synced), which becomes synced, and selected too
  unless another version was chosen. Reviews and notes keep the version they were made
  on, so a rewritten file arrives unreviewed;
- linked items not seen are marked missing, and cleared when the file returns.

Each linked item tracks `syncedRevisionId` (matches the file on disk) and
`selectedRevisionId` (the version the user wants). **Pending export** means a linked item
whose selected revision is not its synced one. Loose-file imports create unlinked items,
which have no source to export to, or, with `itemId`, new versions in that item's lineage.

Search uses `LIKE` over name, source path, description, and tags rather than FTS: the
first libraries are a few thousand items, and the query is simple to replace later.

Media is served by `pixel-media://{original,thumb,playback,frames}/<revisionId>`, only for revisions
in the active project, streamed from disk with HTTP `Range` (`206 Partial Content`) support. The
browser host maps `/media/...` (including query parameters) to the same streaming handler.
Removing a source, item, or project deletes its stored copies; files in source folders
are never modified by import or removal.

## Reviews and notes

A **review** is an ordered set of exact versions with a title, optional review-level instructions,
and a status (`active` or `completed`). Each entry is one revision and carries an optional
per-entry review `note` (schema 9, set via `entryNotes` on `review_create` and `review_update`,
visible beside the image in the viewer and previewed on review cards) and a decision
(`unreviewed`, `accepted`, `needs_changes`, `rejected`) with who decided it and when; the
decision belongs to those bytes. A newer version of the item never inherits it: it is a
separate entry, added on purpose (`addItemIds` or `addRevisionIds`), that starts
unreviewed, and entries report how many newer versions their item has. Reviews are created
from item ids (their selected versions), revision ids, or a `search_items` filter (up to
5000).

Every review change increments its `revision`. Title, instructions, entry notes, entry changes,
completion, and reopening require `expectedRevision` and fail with `REVISION_CONFLICT`
when it is out of date. Decisions do not, because each one targets a single entry.
Completing freezes the review: decisions, entries, entry notes, and new review notes are refused until
it is reopened, and items it shows (or sources holding them) cannot be deleted. Replies and
resolution stay open so agents can answer after completion. Deleting a review keeps its
notes on their items.

`review_wait` blocks until the review has activity after a cursor (decisions, notes and
replies, resolution, entry changes, completion, reopening), by default only the user's, or
with `until: completed` until it is completed. It returns the events, the review summary, a
new cursor, and `timedOut`. Waits default to 50 seconds (under common MCP client tool
timeouts) and go up to 30 minutes. `pixelchat watch-review` loops it into a JSON-lines
stream for agents that hold one connection.

A root note may name a zero-based `frame`. An absent frame applies across the version. Timed marks appear only on their revision and frame in both the viewer and `view_image`. Selecting a frame note seeks to it. The viewer labels frames starting at 1.

A **note** belongs to an item and a revision, and optionally to a review, in which case
the revision must be one of the review's entries (by default the item's entry there). A
review shows the threads on its entries' versions. Root notes may
carry a pin in that revision's pixels: a point `{x, y}` or a box `{x, y, width, height}`,
rounded and clamped to the image, and a drawing (`sketch`, schema 6): freehand strokes of
flat `x, y` points with a width and a color, clamped to the image. A root note with a
`sketch` may have an empty `body` (`""`), allowing standalone drawings without text. Replies
hang off a root (replies to replies attach to the root), require a non-empty body, and carry
neither pins nor drawings. Root notes are resolved or reopened by either side; agents may
edit or delete only their own notes. Item summaries count open root notes, and
`search_items` filters by `open_notes`.

A review has a mode, `standard` or `contest`, and each entry a role, `subject` or `reference`
(schema 5). Counts, progress, and decisions cover subjects only; `decide` refuses a reference
entry. In a contest, a candidate is only picked (`accepted`) or left `unreviewed`, and the other
decisions are refused. `picks` (schema 7, default 1, fewer than the candidates) says how many
win; a pick past the limit clears the oldest in the same transaction and logs it, and one call
cannot accept more than the limit. Lowering `picks` below the current picks is refused. Contests
made before this keep any recorded rejections, shown but no longer offered. References are
context beside the decision (notes allowed, never decided), set by `review_create` /
`review_update` (`referenceItemIds`, `referenceRevisionIds`, `addReference*`).

`ui_open` (and `review_create` with `open`) shows a review (optionally at one of its
items) or a single item. The renderer owns the decision: with no review board open it
switches project and view and acknowledges `opened`, and the main process restores and raises the
window (working around Windows foreground focus locks). While the user is in a different review it
leaves them there, shows an Open prompt for the target, flashes the taskbar when unfocused, and
acknowledges `offered`.

The viewer draws the image on a canvas at the exact zoomed size, with a mark layer (one
SVG in image pixels) over it. It opens at Fit, which scales the art up or down to the stage
(measured with a `ResizeObserver`). Ctrl+wheel zooms smoothly around the cursor (a native
non-passive listener; the image point under the cursor is kept by adjusting the scroll in a
layout effect); the buttons and `+`/`-` step through presets, `0` fits, `1` is 1:1, and
displayed edges stay under 32768 pixels. Middle-drag or Space+drag pans; on animations and
videos, `K` or a Space tap toggles playback and `,`/`.` steps one frame. Tools: Draw (D,
default; freehand lines in a chosen color, 3 screen pixels wide at the zoom drawn, saved
immediately into a drawing note so strokes persist even without text; typing a note attaches
text to that drawing, and navigating, scrubbing, deciding, or closing keeps it saved), Pin
(P; click a point, drag a box), and, in the Library viewer only, Mask (M; paint the edit area
with a brush, Shift+drag a box, E erase, `[`/`]` brush size). Image editing (`EditPanel` and
the Mask tool) is omitted inside reviews. Ctrl+Z undoes the last stroke; Escape clears a draft
pin, returns to Draw from another tool, or closes the viewer. Active drawing sessions detach
(keeping saved lines) when the version, item, or animation frame changes; the edit mask belongs
to the viewed version and is cleared when it changes. When an entry carries a review note, it
appears above Notes in the viewer sidebar and previews on its review card.
Marks written against another revision are dashed and mapped proportionally. Review keys: A accept and advance, R reject and advance,
C needs changes and focus the note composer, U clear, N note; they apply to the entry's
version, and are off while another version of the item is shown. A contest has only A (pick,
staying on the candidate), U, and N. Review board cards carry Accept, Changes, and Reject
buttons for deciding without opening the viewer, or just Pick in a contest. A board's
header has a menu of the project's active reviews for switching between them, and
completing a review from its board returns to the review list.

## Image providers and jobs

The model decides the provider (`src/shared/image-models.ts`): Codex models run over the
ChatGPT sign-in (`providers/codex-images.ts`), Gemini models over an API key
(`providers/gemini-images.ts`). Both implement one `ImageProvider.run` contract and map
failures to `ImageProviderError`, whose `responded` flag says whether the provider
answered. Provider details are in [knowledge](knowledge/README.md).

Credentials are set only through the fixed credential commands, never through operations.
Codex OAuth tokens and the Gemini key are kept in `<profile>/secrets` by `SecureStore`;
the snapshot and `status` report only readiness.

`generate_images` and `edit_image` (`src/main/images.ts`) validate the request and queue
one durable `jobs` row per image. A caller `requestId` is the batch id: repeating it
returns the original jobs, and reusing it with different arguments is a
`REQUEST_CONFLICT`. Admission enforces model quality, input-image limits, and
transparency: `background: auto` on a transparent source means keep transparency, which
needs a model with native alpha and a non-JPEG format. Background instructions are chosen
by code and appended to the user's prompt, which is otherwise sent verbatim.

`edit_image` may carry a mask: brush strokes and boxes in the source's pixels, later ones
painting or (`erase`) clearing. Only models with `mask` support (Codex) take one; it needs a
source, counts toward the input limit, and must cover some pixels. `src/main/mask.ts`
rasterizes it at the source's size to the ImageGenCli format (opaque white keeps,
transparent black edits), it is sent as the last input image, and a fixed mask instruction
joins the background instructions. The mask is targeting guidance, not a pixel-exact
whitelist; results are never composited back onto the source. The job input and provenance
keep the shapes. Edits default
to the source's dimensions and to the format of the file they will be exported to.

Model inputs (the edit source and references) must be still PNG, WebP, or JPEG versions;
GIF and animated versions are refused with `UNSUPPORTED_IMAGE`, and results never default
to GIF. A scheduler runs up to four jobs at once. A 429 with a Retry-After of at most 120 seconds
is retried up to twice; nothing else is retried. When the provider never answered
(timeout, transport, abort), the job becomes `uncertain`: it may have been billed and is
never replayed. Jobs running at shutdown become `uncertain` on the next start; queued jobs
resume. Only queued jobs can be cancelled. `jobs_get` lists jobs and can wait for them.

A result is stored as a new revision (`generated` or `edited`, parent = source) of the
target item, or as a new item in the "Generated" collection. The selection does not
change. When the provider's format differs from the requested one, the result is
converted without resizing and the provider's bytes are kept beside it
(`provenance.providerFile`). Provenance records the job, batch, provider, model, quality,
background, requested and resolved size, exact prompt and instructions, input revisions,
request and response ids, and usage. A transparency request that yields a fully opaque
result finishes with a warning.

## Export

An item is pending export when its selected revision differs from its synced one.
`export_item` writes the selected revision's exact bytes to the linked source file
(or an absolute destination) through a temporary file and rename. It refuses with
`FORMAT_MISMATCH` when the file extension does not match the format, `SOURCE_CHANGED`
when the source file no longer hashes to the synced revision or is missing, and
`DESTINATION_EXISTS` for an existing destination; `force` overrides the last two.
Exporting to the source makes the exported revision the synced one.

In the Library viewer (not inside reviews), the Edit panel runs the user's prompt on the
viewed version, with the painted mask when one is set, can append open note threads (with
pin or drawing-box coordinates) to the prompt, and lists the item's jobs.
Versions show the model and a prompt excerpt; "Export to source" appears while the item
is pending export and asks before overwriting a changed or missing file.

## Inline assistant

A conversation is a session. `chat.ts` runs at most one turn per conversation: it stores the
user's message (naming an automatically titled conversation after it), then loops model
request → tool calls → tool outputs until the model answers without calls or the user stops
it. The provider input history is kept in `chat_history`; visible messages (user, assistant,
and activity lines for mutating tools) in `messages`.

Tools are the operation registry (`assistant.ts`) minus project and conversation
management, with `projectId` (and `sessionId` for `rename_session`) filled in. Every call is
recorded in the `tool_calls` ledger before it runs, and a call id already in the ledger
returns its recorded result instead of running again. `generate_images` and `edit_image`
get a `requestId` stored in the ledger before admission. At startup, running replies become
failed and in-flight calls uncertain, with the requestId to recover rather than replay.
Waiting reads stop waiting when the turn is stopped.

Each request's instructions add the project's item, pending-export, active-job, and review
counts, the conversation title and who set it, and what the user has open (the viewed
review and item), which the renderer sends with each message. `view_image` attaches its PNG
to the next request as an input image and shows a thumbnail in the conversation; only the
newest eight images stay in history. Outputs over 200,000 characters are refused with a
request to narrow.

Chat models (`chat-registry.ts`) are the built-in Codex models over the ChatGPT sign-in
(`providers/codex.ts`) plus custom endpoints (`providers/generic/`: Chat Completions,
Responses, Anthropic Messages). A custom model is saved only after a capability test passes
for every listed effort; the test also probes image input, and a model that cannot see
images is not offered `view_image`. Endpoint keys are in secure storage; a direct Gemini
endpoint uses the Gemini image key. The composer's context meter estimates tokens with
tiktoken (images by pixel count) against the Codex default context size.

## Agent workbench

The app publishes a token-authenticated local bridge (`bridge.ts`): a named pipe with
DPAPI-protected discovery on Windows, a Unix socket with owner-only discovery on Linux
(`shared/discovery.ts`). The bundled CLI (`src/cli/index.ts`, built to `out/agent/cli.cjs`
with a pinned Node runtime) forwards operations over it and serves them as a stdio MCP
server with review and pending-export resources. Image-generation and job operations
(`generate_images`, `edit_image`, `jobs_get`, `job_cancel`) are excluded from the CLI tool
catalog, MCP server, and local bridge (`AGENT_BRIDGE_EXCLUDED` in `operation-catalog.ts`)
so external harness agents use their own generation/editing tools and import results into
PixelChat for review. The MCP server answers from its built-in
catalog at once and reaches (or starts) the app per call. `view_image` renders a revision for
agent vision: flattened onto a chosen backdrop, enlarged by whole pixels or reduced to a
bound, with open note pins and drawings drawn (outlined) and numbered; the result lists
each mark's pin or drawing bounds. An animated version renders one chosen
frame and reports the frame count. The skill and its references (`workflow.md`, `library.md`)
live in `resources/skill`; `shared/guidance.ts` embeds the same texts for the `guidance`
operation and the installer. Antigravity and Codex share the project skill directory. Antigravity user installs use `~/.gemini/config/skills/pixelchat`. See [agent workbench](agent-workbench.md).

## Packaging and releases

`npm run package` builds for the current platform with `electron-builder.yml`: an unsigned
per-user NSIS installer on Windows (`PixelChat-Setup-<version>.exe`), and on Linux an AppImage
(`PixelChat-<version>-x86_64.AppImage`) plus a .deb (`pixelchat_<version>_amd64.deb`,
installed to `/opt/PixelChat`). The window icon is `icon.ico` on Windows and `icon.png` on
Linux. On Linux the secure store also refuses Electron's `basic_text` backend, so credentials
need a Secret Service keyring; without one, readiness reports secure storage unavailable.

`.github/workflows/build.yml` packages both platforms on every push to `main` and every pull
request, uploading the packages as workflow artifacts. A pushed `v*` tag must equal
`package.json`'s version; its run publishes a GitHub release with the three packages,
`SHA256SUMS.txt`, the install notes in `.github/release-notes.md`, and generated notes.
Releases do not update installed copies; users download the next one.

## Verification policy

This project carries no automated tests. Verification is `npm run typecheck`, the
production build, and live/manual runs of the app, recorded in [verification](verification.md).
