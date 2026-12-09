---
name: pixelchat
description: Review, annotate, and export game art through the PixelChat workspace. Present generated or edited art for human review, read review decisions, drawings, and region-pinned notes, look at the art, answer and resolve notes, and export chosen versions back to source files.
---

# PixelChat

Work through the installed workspace. PixelChat owns the library, original bytes, reviews,
and notes. Generate and edit art with your own harness's tools, then bring results into
PixelChat for review. Do not copy its database or build a separate review page.

1. Read `guidance` and compare its hash with `guidance.json` beside this skill; use the
   returned documents if they differ. Discover tools through MCP or `pixelchat tools`;
   CLI calls use `pixelchat call <operation> --input <request.json>`. Choose the project
   explicitly with `projects_list`; the project visible in the window is not your context.
2. Find the work: `review_list` and `review_get` give per-item review notes, decisions, and
   note threads with drawings and pins; `search_items` with status `open_notes` or
   `pending_export` finds items across reviews. Read [review workflow](references/workflow.md)
   for review setup, notes, drawings, pins, and following changes.
3. Look before you judge. `view_image` returns the image with open drawings and pins
   numbered and drawn; use it whenever a note refers to what the art looks like — especially
   for drawing-only notes whose `body` is empty and whose strokes carry the feedback. Size
   and alpha facts are not a visual review, and file names are not evidence of content.
4. Decisions are the user's. Record `review_decide` only when the user asks. Reply to a
   note with `note_add` and `parentId`; resolve the thread with `note_update` once the
   change exists, and say what changed. To respond as the user works, loop on
   `review_wait` (or run `pixelchat watch-review`) as described in the workflow reference.
5. Art you create or rework belongs in the library before review: rescan its source with
   `source_rescan` or import it with `import_files` (pass `itemId` for a new version of an
   existing item). Every version is a new, unreviewed asset; add it to a review and show it
   with `ui_open`. A completed review is final; never expect new art to appear in it.

   For animation or sequence feedback, prefer a playable GIF, animated WebP, MP4, or WebM
   clip at the intended timing. Import it and add its exact revision as the review subject,
   or as a reference when it demonstrates another asset. Reviewers can pause, step, draw,
   and pin. Inspect a frame note with `view_image` using its `revisionId` and zero-based
   `frame`.
6. The user chooses a version ("Use this version"), which makes the item pending export.
   Set `selectedRevisionId` yourself only when asked. Export with `export_item` as
   described in [library and export](references/library.md); never pass `force` without the
   user's explicit instruction.
7. Shape the review to the question and annotate what to check. Attach per-item review notes
   with `entryNotes` on `review_create` or `review_update` so the reviewer sees context
   beside each image while inspecting it (use optional review-level `instructions` for
   guidance that applies across the whole review). For "which of these?", create a contest
   (`review_create` with `mode: "contest"` and at least two candidates, and `picks` when
   more than one should win); the winners are the entries the user accepted, the rest take
   no decision, and fewer accepted than `picks` means the user is not done. For yes/no or
   fix-it feedback, use a standard review. Attach reference images (`referenceItemIds`: a
   style target, the art currently in the game, sibling assets) to either kind when the
   user needs context to judge; references take notes but no decision. See the workflow
   reference.
