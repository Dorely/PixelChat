# Review workflow

## Reviews

A review is an ordered board of exact versions with optional review-level instructions and
optional per-entry review notes. Versions are immutable: an entry's `revisionId` names the
bytes the user saw, and its decision (`unreviewed`, `accepted`, `needs_changes`, or
`rejected`) belongs to them. New art never inherits a decision. When you import or rescan a
new version, it is unreviewed until you put it in front of the user: add it to an active
review (`review_update` with `addItemIds` or `addRevisionIds`; it sits beside the old entry)
or create a new review. `newerVersions` on an entry tells you the item has moved on since.

- Give each entry its own review context with `entryNotes` on `review_create` or
  `review_update`: pass `[{ itemId, note }]` or `[{ revisionId, note }]` (use `revisionId`
  when an item has more than one version in the review; an empty string clears a note).
  Each entry's `note` appears beside the image in the viewer (and previews on the board
  card), so prefer per-item review notes over cramming per-asset details into top-level
  `instructions`. Keep optional review-level `instructions` for brief guidance that applies
  to the whole review.
- A review is `standard` (the user decides on each entry) or a `contest` (`mode: "contest"`,
  at least two entries): the entries are candidates and the user picks the winners. `picks`
  sets how many (default 1, fewer than the candidates); set it when you know more than one
  should win. A pick is `accepted`; a pick past the limit clears the oldest. The other
  candidates stay `unreviewed` and need no decision: `needs_changes` and `rejected` are
  refused, so the user's feedback on them arrives as notes. Use a contest to let the user
  choose between variations, not to ask yes/no on each. Read the outcome from `review_get`:
  the entries with decision `accepted` are the winners; fewer than `picks` means the user has
  not finished choosing. Do not record a pick yourself unless asked, and `review_wait` until
  the review completes or the user picks.
- Reference images give context for the decision (a style target, the current in-game art, a
  sibling asset): pass `referenceItemIds` or `referenceRevisionIds` to `review_create`, or
  `addReferenceItemIds` / `referenceRevisionIds` to `review_update`. Entries have a `role` of
  `subject` or `reference`. References show in their own section, may carry entry review
  notes and feedback notes, take no decision, and do not count toward progress. A version is
  one or the other.
- `review_get` returns entries (with their `note`, decision, and open-note counts) and the
  note threads on their versions.
- `review_decide` names entries by `revisionId`.
- Title, instructions, entry notes, entries, completion, and reopening require
  `expectedRevision`. On `REVISION_CONFLICT`, read the review again and reapply your change
  if it still applies.
- Completed reviews are frozen: decisions, entries, entry notes, and new review notes are
  refused, and their items cannot be deleted. Replies and resolution still work. Do not
  reopen a review just to get around the lock; put new versions in a new review.
- Create a review (`review_create` with `itemIds`, `revisionIds`, or a `search_items` filter)
  to put new or revised art in front of the user; it opens unless `open` is false. If the
  user is in another review, PixelChat only offers it (`offered`) and leaves them where they
  are: say it is ready rather than opening it again.

## Reviewing video and animation

Present videos, animations, and motion sequences directly in PixelChat at full resolution and
intended cadence as playable review entries — including 1080p/4K renders and multi-minute
clips. Do not pre-downscale, trim, convert videos into GIFs, or dump contact sheets into chat
just to review them.

- **Formats:** GIF and animated WebP import directly. MP4, WebM, and MOV use FFmpeg and
  FFprobe on the PixelChat host; original bytes are always preserved untouched for export.
  Native codecs stream directly with Range seeking and audio; non-native codecs (such as MOV,
  HEVC, ProRes, 10-bit, or H.264 on Linux) are fast-transcoded to a WebM playback copy with
  audio and alpha preserved.
- **Importing and presenting:** Call `import_files` with an absolute path (pass `itemId` when
  uploading a new pass/cut of an existing shot so versions stay in one lineage) and always
  inspect `failed` in the result. If an import fails, report or fix the exact error rather than
  silently skipping PixelChat. Pass the returned item or revision ID to `review_create` (which
  opens and raises PixelChat automatically unless `open` is false) or `review_update` (then
  call `ui_open` to bring the updated review up). If `review_create` returns `offered: true`
  or `ui_open` returns `status: "offered"`, tell the user the review is ready in PixelChat
  (naming its project and title) and that PixelChat showed an Open banner without leaving
  their current review.
- **Context and comparisons:** Use `entryNotes` to tell the reviewer what to check (for
  example, specific timestamps or beats, pacing, audio sync, or what changed since the last
  cut). Attach previous cuts, storyboards, style frames, or reference clips with
  `referenceItemIds` / `referenceRevisionIds`.
- **Viewer playback and frame notes:** Opening a clip starts playback automatically. Reviewers
  can play/pause (`K` or `Space` tap), step one frame at a time (`‹`/`›` or `,`/`.`), scrub
  along the timeline (with markers on frames that have open notes), adjust playback speed
  (`0.25×`–`2×`), toggle audio mute/unmute when the clip has audio, and see both timecode and
  1-based frame numbers. Starting a drawing, pin, or note pauses on the displayed frame and
  attaches to it; clicking a saved frame note jumps straight back to that frame.
- **Inspecting feedback:** Frame numbers shown in the viewer start at 1. In `review_get`,
  a root note's `frame` is zero-based (`0` is Frame 1) or `null` when it applies to the clip
  as a whole. For whole-clip notes in `note_add`, omit `frame` (do not pass `null`). In
  `view_image`, pass the note's `revisionId` and integer `frame` when non-null (or omit
  `frame` to inspect frame `0`) to see the exact annotated frame with drawings, pins, and
  frame timestamp. When feedback concerns motion, timing, or transitions, inspect a few
  neighboring frames around the noted frame too.

## Notes, drawings, and pins

Notes belong to an item and to the version they were written on; a review note is on one
of that review's versions (`note_add` defaults to the item's entry there). Draw is the
default viewer tool and saves strokes automatically even without written text, so a root
note may carry a drawing (`sketch`) with an empty `body` (`""`). A root note may carry a
drawing (`sketch`: strokes with flat `points` `[x1, y1, x2, y2, ...]`, a `size`, and a
`color`, where the user circled, crossed out, or sketched what they mean), a pin in that
version's pixels (a point `{x, y}` or a box `{x, y, width, height}`), or both. Marks on
another version than the one you are looking at still describe the older pixels.

- Treat open root notes — including drawing-only notes with an empty `body` — as the work
  list. `needs_changes` with notes or drawings is a change request; `rejected` usually means
  start over, not polish.
- `view_image` draws open drawings and pins numbered in note order (a drawing's number
  sits where it starts) and reports each one's pin or drawing bounds, so you can match a
  note to the region it means. Always look at drawings with `view_image`; their shape (an
  arrow, an outline, a crossed-out area, a sketched part) is often the feedback itself. Use
  `revisionId` to see the version a note was written on.
- Reply with `note_add` and `parentId`. Resolve with `note_update { resolved: true }`
  after the change exists, not when you start. You may edit or delete only your own notes.

## Following the user

To respond while the user reviews, wait on the review:

- `review_wait { projectId, reviewId }` blocks until the user decides, draws, writes or
  resolves a note, changes entries, completes, or reopens the review, then returns those
  `events`, the review summary, and a `cursor`. Pass the cursor as `afterSeq` next time so
  nothing is missed, act on the events (read notes with `review_get`, look with `view_image`,
  reply), and wait again. `until: "completed"` waits for completion instead. On `timedOut`,
  just wait again. Waits default to 50 seconds; pass a longer `wait` (up to 1800) only if
  your client allows long tool calls.
- From a shell, `pixelchat watch-review <projectId> <reviewId>` holds one connection and
  prints each event as a JSON line until the review is completed. Run it in the background
  and react to each line.

`activity_get` lists all attributed changes in order: decisions, notes, selections, imports,
and exports, with the same `cursor`/`afterSeq` and `wait`. Over MCP, subscribe to
`pixelchat://projects/{projectId}/pending-exports` or a review resource for change
notifications; the waits work without them.
