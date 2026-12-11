---
name: pixelchat
description: Review, annotate, and export images, animations, and videos through the PixelChat workspace. Present generated, edited, or rendered art and video clips for human review, read review decisions, drawings, and region- or frame-pinned notes, inspect frames, answer and resolve notes, and export chosen versions back to source files.
---

# PixelChat

Work through the installed workspace. PixelChat owns the library, original bytes, reviews,
and notes for still art, animations, and videos. Generate, render, and edit media with your
own harness's tools, then bring results into PixelChat for review. Do not copy its database,
build a separate review page, or dump review frames/videos into chat instead of PixelChat.

1. Read `guidance` and compare its hash with `guidance.json` beside this skill; use the
   returned documents if they differ. Discover tools through MCP or `pixelchat tools`;
   CLI calls use `pixelchat call <operation> --input <request.json>`. Choose the project
   explicitly with `projects_list`; the project visible in the window is not your context.
2. Find the work: `review_list` and `review_get` give per-item review notes, decisions, and
   note threads with drawings and pins; `search_items` with status `open_notes` or
   `pending_export` finds items across reviews. Read [review workflow](references/workflow.md)
   for review setup, video/animation review, notes, drawings, pins, and following changes.
3. Look before you judge. `view_image` returns the image (or chosen zero-based video/animation
   frame) with open drawings and pins numbered and drawn; use it whenever a note refers to
   what the art looks like — especially for drawing-only notes whose `body` is empty and whose
   strokes carry the feedback. Size, duration, and alpha facts are not a visual review, and
   file names are not evidence of content.
4. Decisions are the user's. Record `review_decide` only when the user asks. Reply to a
   note with `note_add` and `parentId`; resolve the thread with `note_update` once the
   change exists, and say what changed. To respond as the user works, loop on
   `review_wait` (or run `pixelchat watch-review`) as described in the workflow reference.
5. Media you create, render, or rework belongs in the library before review: rescan its source
   with `source_rescan` or import it with `import_files` (pass `itemId` for a new version of
   an existing item) and check `failed` in the result. Every version is a new, unreviewed
   asset; create a review with `review_create` (opens automatically unless `open` is false) or
   add it to an active review with `review_update` and bring it up with `ui_open`. If the user
   already has another review open (`review_create` returns `offered: true`, or `ui_open`
   returns `status: "offered"`), tell them the new review is ready in PixelChat by project and
   title. A completed review is final; never expect new art to appear in it.

   For video, animation, or sequence feedback, import the full-resolution MP4, WebM, MOV, GIF,
   or animated WebP directly at its intended timing and audio — do not downscale, trim, or
   convert to GIFs or contact sheets just for review. If `import_files` reports an entry in
   `failed`, read and address or report the exact error rather than silently falling back to
   chat. Add the clip's exact revision as the review subject (or as a reference when comparing
   against a previous cut, storyboard, or style frame). Reviewers can play with audio, change
   speed, scrub, step frame-by-frame, draw, and pin on exact frames. Inspect frame notes (and
   neighboring frames for motion context) with `view_image` using `revisionId` and zero-based
   `frame`.
6. The user chooses a version ("Use this version"), which makes the item pending export.
   Set `selectedRevisionId` yourself only when asked. Export with `export_item` as
   described in [library and export](references/library.md); never pass `force` without the
   user's explicit instruction.
7. Shape the review to the question and annotate what to check. Attach per-item review notes
   with `entryNotes` on `review_create` or `review_update` so the reviewer sees context
   beside each image or clip while inspecting it (use optional review-level `instructions` for
   guidance that applies across the whole review). For "which of these?", create a contest
   (`review_create` with `mode: "contest"` and at least two candidates, and `picks` when
   more than one should win); the winners are the entries the user accepted, the rest take
   no decision, and fewer accepted than `picks` means the user is not done. For yes/no or
   fix-it feedback, use a standard review. Attach reference entries (`referenceItemIds`: a
   style target, a previous cut, the art currently in the game, sibling assets) to either kind
   when the user needs context to judge; references take notes but no decision. See the
   workflow reference.
