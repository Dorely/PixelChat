import { z } from 'zod';
import { DEFAULT_IMAGE_MODEL, IMAGE_MODELS, MAX_IMAGE_COUNT } from './image-models';

export const idSchema = z.string().uuid();
const nameSchema = z.string().trim().min(1).max(60);
const titleSchema = z.string().trim().min(1).max(70);
const project = { projectId: idSchema };
const session = { ...project, sessionId: idSchema };
const source = { ...project, sourceId: idSchema };
const item = { ...project, itemId: idSchema };
const review = { ...project, reviewId: idSchema };
const note = { ...project, noteId: idSchema };
const globs = z.array(z.string().trim().min(1).max(200)).max(50);
const tagsSchema = z.array(z.string().trim().min(1).max(40)).max(30);
const obj = <T extends z.ZodRawShape>(shape: T) => z.object(shape).strict();
const itemFilter = { query: z.string().trim().max(200).optional(), collection: z.string().max(500).optional(), sourceId: idSchema.optional(), status: z.enum(['all', 'pending_export', 'missing', 'open_notes']).optional() };
const itemIdsSchema = z.array(idSchema).min(1).max(5000);
const revisionIdsSchema = z.array(idSchema).min(1).max(5000);
const referenceIdsSchema = z.array(idSchema).max(200);
const modeSchema = z.enum(['standard', 'contest']).describe('standard: the user decides on each entry. contest: the entries are candidates and the user picks the winners (accepted); the rest take no decision, and a pick past the limit replaces the oldest.');
const picksSchema = z.number().int().min(1).max(4999).describe('Contests only: how many winners the user picks. Default 1. Must be fewer than the candidates.');
const decisionSchema =z.enum(['unreviewed', 'accepted', 'needs_changes', 'rejected']);
const expectedRevision = z.number().int().positive();
const pinSchema = obj({ x: z.number().finite(), y: z.number().finite(), width: z.number().positive().optional(), height: z.number().positive().optional() })
  .describe('Image pixels of the noted revision. A point, or a box when width and height are both set. Clamped to the image.');
const pointsSchema = z.array(z.number().finite()).min(2).max(8000).refine(points => points.length % 2 === 0, 'points are x, y pairs');
const sketchSchema = z.array(obj({ points: pointsSchema, size: z.number().positive().max(512), color: z.string().regex(/^#[0-9a-fA-F]{6}$/) })).min(1).max(200)
  .describe('A freehand drawing in image pixels of the noted revision: strokes of flat [x0, y0, x1, y1, …] points with a line width and a hex color. Clamped to the image.');
const maskSchema = z.array(z.discriminatedUnion('kind', [
  obj({ kind: z.literal('stroke'), points: pointsSchema, size: z.number().positive().max(4096), erase: z.boolean().optional() }),
  obj({ kind: z.literal('box'), x: z.number().finite(), y: z.number().finite(), width: z.number().positive(), height: z.number().positive(), erase: z.boolean().optional() }),
])).min(1).max(500)
  .describe('Edit mask in source pixels, applied in order: a stroke paints a round-capped line of size width, a box fills a rectangle; erase removes area instead. The painted area is what the edit should change. Codex models only; the mask uses one input image slot. It targets the edit but is not pixel-exact: the model may still adjust lighting or shadows outside it.');
const reviewTitle = z.string().trim().min(1).max(120);
const instructionsSchema = z.string().max(8000);
const entryNoteSchema = z.string().max(4000);
const entryNotesSchema = z.array(obj({ revisionId: idSchema.optional(), itemId: idSchema.optional(), note: entryNoteSchema })).max(5000)
  .describe('Optional per-entry review notes shown beside each image during review. Name each entry by revisionId or itemId (use revisionId when an item has multiple versions in the review); an empty string clears a note.');
const optionalNoteBody = z.string().trim().max(4000);
const waitSeconds = z.number().int().min(0).max(300);
const imageOptions = {
  prompt: z.string().trim().min(1).max(32000),
  model: z.enum(IMAGE_MODELS.map(model => model.id) as [string, ...string[]]).optional().describe(`Default ${DEFAULT_IMAGE_MODEL}. The model selects its provider; see status for each model's qualities and transparency.`),
  quality: z.string().trim().max(20).optional().describe('Default auto. Providers may serve a different quality.'),
  background: z.enum(['auto', 'opaque', 'transparent']).optional().describe(`transparent requests native alpha (Image 2.5 Flare or Sunburst, PNG or WebP). auto keeps an edit source's transparency. PixelChat appends the background instruction to the prompt.`),
  format: z.enum(['png', 'webp', 'jpeg']).optional().describe(`Default: the item's file format, else PNG. Converted locally without resizing; the provider original is kept.`),
  size: z.string().trim().max(32).optional().describe('auto, square, portrait, landscape, wide, an aspect such as 16:9, or WIDTHxHEIGHT. Edits default to the source size. The provider returns its nearest supported raster.'),
  count: z.number().int().min(1).max(MAX_IMAGE_COUNT).optional().describe('Images to make; each is a separate provider request.'),
  referenceItemIds: z.array(idSchema).max(4).optional().describe('Items whose selected versions are sent as reference images.'),
  requestId: idSchema.optional().describe('Idempotency key. Repeating a request with the same requestId returns the original jobs instead of paying again.'),
};

/** One registry serves the UI, the in-app assistant, the CLI and MCP. */
export const operationDefinitions = {
  status: { schema: obj({}), description: 'App readiness and workspace status.' },
  guidance: { schema: obj({ topics: z.array(z.string().min(1)).min(1).max(10).optional() }), description: 'Read the PixelChat skill references by topic (workflow, library). Omit topics for all. The hash covers the complete set; compare it with the installed skill.' },
  projects_list: { schema: obj({}), description: 'List projects.' },
  project_create: { schema: obj({ name: nameSchema }), description: 'Create a project without changing the visible project.' },
  project_get: { schema: obj(project), description: 'Inspect a project.' },
  project_rename: { schema: obj({ ...project, name: nameSchema }), description: 'Rename a project.' },
  project_delete: { schema: obj(project), description: 'Permanently delete a project with its workspace records and stored image copies. Files in source folders are not touched. Requires explicit user intent.' },
  sessions_list: { schema: obj(project), description: 'List conversations in a project.' },
  session_create: { schema: obj({ ...project, title: titleSchema.optional() }), description: 'Create a conversation in a project. Without a title it is named from its first message.' },
  session_get: { schema: obj(session), description: 'Inspect a conversation.' },
  rename_session: { schema: obj({ ...session, title: titleSchema }), description: 'Keep a conversation label specific to the current work.' },
  session_delete: { schema: obj(session), description: 'Permanently delete a conversation. Project art, reviews and notes remain. Requires explicit user intent.' },
  sources_list: { schema: obj(project), description: 'List linked source folders with item counts, scan progress, and the last scan report.' },
  source_add: { schema: obj({ ...project, root: z.string().min(1).max(1000), include: globs.optional(), exclude: globs.optional() }), description: 'Link an absolute folder and start importing its PNG, WebP, JPEG, GIF, MP4, WebM, and MOV files. Globs match forward-slash paths relative to the root, e.g. exclude ["concepts/**"]. Dot-folders are skipped. Returns immediately; use source_get with wait to follow the scan.' },
  source_get: { schema: obj({ ...source, wait: z.number().int().min(0).max(120).optional() }), description: 'Inspect a source; with wait (seconds), first wait for a running scan to finish.' },
  source_rescan: { schema: obj(source), description: 'Rescan a source: new files are added, a changed file becomes a new synced version in its item\'s lineage, absent files are marked missing. Stored versions never change: reviews and notes keep the versions they were made on, and a new version is unreviewed until added to a review.' },
  source_remove: { schema: obj(source), description: 'Remove a source and its items, versions, and stored copies from the project. Refused while a completed review shows any of its art. Files in the source folder are not touched. Requires explicit user intent.' },
  import_files: { schema: obj({ ...project, paths: z.array(z.string().min(1).max(1000)).min(1).max(200), collection: z.string().trim().max(200).optional(), itemId: idSchema.optional() }), description: 'Import images, animations, or full-resolution videos (PNG, WebP, JPEG, GIF, MP4, WebM, MOV) from absolute paths. Video import uses FFmpeg/FFprobe on PATH and keeps original bytes intact. Always check failed in the response. Without itemId each file is a new unlinked item, which cannot be exported back to a source. With itemId each file becomes a new version in that item\'s lineage (derived from its selected version); select and export it to ship it.' },
  search_items: { schema: obj({ ...project, ...itemFilter, limit: z.number().int().min(1).max(2000).optional(), offset: z.number().int().min(0).optional() }), description: 'Find items by name, path, description, or tag; filter by collection (source folder), source, or status (pending_export, missing, open_notes). Returns totals and collection counts.' },
  item_get: { schema: obj(item), description: 'Inspect an item (a lineage of immutable versions) with every version, its provenance, its linked source file, and its note threads.' },
  item_update: { schema: obj({ ...item, name: z.string().trim().min(1).max(120).optional(), description: z.string().max(4000).optional(), tags: tagsSchema.optional(), selectedRevisionId: idSchema.optional() }), description: 'Edit item metadata or choose which revision is selected. Selecting a revision other than the synced one makes the item pending export.' },
  item_delete: { schema: obj(item), description: 'Delete an item with its versions, review entries, and notes. Refused while a completed review shows it. A linked item reappears on the next rescan while its file exists. Files in source folders are not touched. Requires explicit user intent.' },
  review_list: { schema: obj({ ...project, status: z.enum(['active', 'completed', 'all']).default('active') }), description: 'List reviews with decision counts and open notes. Defaults to active; completed finds archived reviews.' },
  review_create: { schema: obj({ ...project, title: reviewTitle, instructions: instructionsSchema.optional(), mode: modeSchema.default('standard'), picks: picksSchema.optional(), itemIds: itemIdsSchema.optional(), revisionIds: revisionIdsSchema.optional(), filter: obj(itemFilter).optional(), referenceItemIds: referenceIdsSchema.optional(), referenceRevisionIds: referenceIdsSchema.optional(), entryNotes: entryNotesSchema.optional(), open: z.boolean().default(true) }), description: 'Create a review from exactly one of: ordered itemIds (each item\'s selected version), ordered revisionIds (exact versions), or a search_items filter (up to 5000). Each entry is one immutable version and may carry its own review note via entryNotes, shown beside the image during review (alongside optional review-level instructions). mode contest (at least two entries) makes them candidates for the user to choose winners from: picks of them (default 1); the others need no decision. referenceItemIds / referenceRevisionIds attach reference images: shown beside the entries as context for the decision, with notes allowed but no decision, accept/reject, or counts. Opens it in the PixelChat window unless open is false; while the user is in another review the window only offers it (offered: true) instead of switching.' },
  review_get: { schema: obj({ ...review, decision: decisionSchema.optional(), includeResolved: z.boolean().default(false) }), description: 'Read a review: entries (each an exact version, with its review note, decision, open notes, and how many newer versions its item has) and the note threads on those versions, including pins and drawings (a drawing-only note may have an empty body). Resolved threads are omitted unless includeResolved.' },
  review_wait: { schema: obj({ ...review, afterSeq: z.number().int().min(0).optional(), until: z.enum(['change', 'completed']).default('change'), from: z.enum(['user', 'any']).default('user'), wait: z.number().int().min(0).max(1800).default(50) }), description: 'Block until the user acts on a review: a decision, a note or reply, a resolved note, an entry change, completion, or reopening (from any includes agents). until completed waits for the review to be completed. Returns the events after afterSeq (default: now), the review summary, a cursor to pass as afterSeq next time, and timedOut. wait is seconds (default 50, under common client tool timeouts; raise it only when your client allows longer calls). Loop on it to respond as the user reviews; for one streaming connection run pixelchat watch-review.' },
  review_update: { schema: obj({ ...review, expectedRevision, title: reviewTitle.optional(), instructions: instructionsSchema.optional(), mode: modeSchema.optional(), picks: picksSchema.optional(), revisionIds: revisionIdsSchema.optional(), addRevisionIds: revisionIdsSchema.optional(), addItemIds: itemIdsSchema.optional(), referenceRevisionIds: referenceIdsSchema.optional(), addReferenceRevisionIds: referenceIdsSchema.optional(), addReferenceItemIds: referenceIdsSchema.optional(), entryNotes: entryNotesSchema.optional() }), description: 'Change title, instructions, mode, picks, entries, or per-entry review notes only if the review revision still matches. revisionIds replaces the ordered entries to decide on (retained versions keep decisions and review notes); addRevisionIds appends exact versions; addItemIds appends each item\'s selected version. referenceRevisionIds replaces the reference images (context only, no decision; empty clears them); addReferenceRevisionIds / addReferenceItemIds append. entryNotes sets or clears individual entries\' review notes after any entry list changes. A version is either an entry or a reference, so move one by listing it in only one list. A new version of an item is its own unreviewed entry beside the old one.' },
  review_decide: { schema: obj({ ...review, decisions: z.array(obj({ revisionId: idSchema, decision: decisionSchema })).min(1).max(5000) }), description: 'Record accept, needs_changes, reject, or unreviewed for review entries, named by the entry\'s revisionId. Decisions are the user\'s call; agents record them only when asked. Reference entries take none. In a contest, candidates take only accepted (the pick) or unreviewed; a pick past the review\'s picks limit clears the oldest.' },
  review_complete: { schema: obj({ ...review, expectedRevision }), description: 'Mark a review completed. Freezes its entries, decisions, and new review notes until review_reopen, and its items cannot be deleted. Replies and resolving notes still work.' },
  review_reopen: { schema: obj({ ...review, expectedRevision }), description: 'Restore a completed review to active. Completion stays in the activity log.' },
  review_delete: { schema: obj(review), description: 'Delete a review and its decisions. Notes stay on their items. Requires explicit user intent.' },
  activity_get: { schema: obj({ ...project, reviewId: idSchema.optional(), itemId: idSchema.optional(), afterSeq: z.number().int().min(0).default(0), limit: z.number().int().min(1).max(500).default(200), wait: waitSeconds.optional() }), description: 'Attributed changes in order (decisions, notes, selections, imports, exports), optionally for one review or item. Returns entries and a cursor; pass the cursor as afterSeq to continue. With wait (seconds), first wait until a matching change exists after afterSeq.' },
  generate_images: { schema: obj({ ...project, ...imageOptions, itemId: idSchema.optional(), collection: z.string().trim().min(1).max(200).optional(), name: z.string().trim().min(1).max(120).optional() }), description: `Generate images from a prompt. Billed to the user's provider account: run only for the user's request. Results become new items in collection (default "Generated"), or new versions of itemId. Returns queued jobs; follow them with jobs_get.` },
  edit_image: { schema: obj({ ...item, ...imageOptions, revisionId: idSchema.optional(), mask: maskSchema.optional() }), description: `Edit an item's selected version (or revisionId) with a prompt, optionally limited to a mask region. Billed to the user's provider account: run only for the user's request. Each result becomes a new version of the item for the user to choose; the selection is not changed. Returns queued jobs; follow them with jobs_get.` },
  jobs_get: { schema: obj({ ...project, jobIds: z.array(idSchema).min(1).max(200).optional(), batchId: idSchema.optional(), itemId: idSchema.optional(), active: z.boolean().optional(), wait: z.number().int().min(0).max(600).optional() }), description: 'List image jobs (newest first), filtered by ids, batch, item, or active. With wait (seconds), first wait until the matching jobs finish. Uncertain jobs may have been billed without a recorded result and are never replayed.' },
  job_cancel: { schema: obj({ ...project, jobId: idSchema }), description: 'Cancel a queued image job. A running request is already with the provider and cannot be cancelled.' },
  export_item: { schema: obj({ ...item, destination: z.string().min(1).max(1000).optional(), force: z.boolean().optional() }), description: `Write an item's selected version to its linked source file, making it the synced version, or to an absolute destination file. Refuses with SOURCE_CHANGED when the source file differs from what PixelChat last read, and with DESTINATION_EXISTS for an existing destination; force overwrites only with explicit user intent. Find work to export with search_items status pending_export.` },
  view_image: { schema: obj({ ...item, revisionId: idSchema.optional(), pins: z.boolean().default(true), background: z.string().regex(/^#[0-9a-fA-F]{6}$/).default('#808080'), maxSize: z.number().int().min(256).max(2048).default(1024), frame: z.number().int().min(0).default(0).describe('Animated images and videos: zero-based frame to show.') }), description: 'Look at an item version (default: selected) as a PNG image: transparency flattened onto background, open note pins and drawings drawn and numbered in viewer order (dashed when written on another version). Small art is enlarged by whole pixels, large art reduced to maxSize. Animated images and videos show one zero-based frame; the result reports frame count (and fps, duration, and timestamp for videos). Use a background unlike the art to judge edges.' },
  ui_open: { schema: obj({ ...project, reviewId: idSchema.optional(), itemId: idSchema.optional() }), description: 'Show a review (optionally focused on one of its items) or a single item in the PixelChat window. Returns status opened, or offered when the user is in another review: the window then shows an Open prompt instead of switching away.' },
  note_add: { schema: obj({ ...item, body: optionalNoteBody.optional(), reviewId: idSchema.optional(), revisionId: idSchema.optional(), parentId: idSchema.optional(), frame: z.number().int().nonnegative().optional().describe('Zero-based frame for a root note on an animation or video.'), pin: pinSchema.optional(), sketch: sketchSchema.optional() }), description: 'Add a note on an item version, optionally in a review, pinned to a region, or with a freehand drawing. Root notes may omit body when sketch is provided. The version defaults to the item\'s entry in reviewId, else its selected version; a review note must be on a version in that review. parentId replies to a thread; replies require body, inherit its review and version, and cannot be pinned or drawn on.' },
  note_update: { schema: obj({ ...note, body: optionalNoteBody.optional(), pin: pinSchema.nullable().optional(), sketch: sketchSchema.nullable().optional(), resolved: z.boolean().optional() }), description: 'Edit a note body, pin, or drawing (agents: own notes only), or resolve/reopen a root thread. A root note must keep either text or a drawing. Resolve a thread after its change is made, and reply to say what changed.' },
  note_delete: { schema: obj(note), description: 'Delete a note with its replies. Agents may delete only their own notes.' },
};
export type OperationName = keyof typeof operationDefinitions;

/** Image generation and job operations remain in-app only; external CLI and MCP agents use their own tools and import art for review. */
export const AGENT_BRIDGE_EXCLUDED = new Set<string>(['generate_images', 'edit_image', 'jobs_get', 'job_cancel']);

/** The CLI and MCP tool list; built into the CLI so agents connect without waiting on the app. */
export function operationCatalog() {
  return Object.entries(operationDefinitions)
    .filter(([name]) => !AGENT_BRIDGE_EXCLUDED.has(name))
    .map(([name, value]) => ({ name, description: value.description, inputSchema: z.toJSONSchema(value.schema) }));
}
