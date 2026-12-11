import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
import { access, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import sharp from 'sharp';
import { WorkbenchError } from '../shared/workbench';
import type { Revision, VideoMeta } from '../shared/types';
import { ffmpegSeekTime, isVideoFormat, videoMeta, type VideoTimingPayload } from '../shared/video';
import type { DiagnosticLog } from './diagnostics';
import { redactText } from './diagnostics';
import type { RevisionInput } from './store';

type VideoFormat = 'mp4' | 'webm' | 'mov';

const THUMBNAIL_SIZE = 384;
const ANIMATED_THUMB_MAX_FRAMES = 120;
const ANIMATED_THUMB_MAX_PIXELS = 64_000_000;
const OPACITY_CHUNK_PIXELS = 16_000_000;
const WEBP_MAX_DIMENSION = 16_000;
const ALPHA_PIX_FMTS = /^(?:yuva|rgba|bgra|argb|abgr|gbrap|ya\d|pal8|ayuv|vuya)/i;

const EXTENSIONS: Record<Revision['format'], string> = { png: 'png', webp: 'webp', jpeg: 'jpg', gif: 'gif', mp4: 'mp4', webm: 'webm', mov: 'mov' };
export const MEDIA_TYPES: Record<Revision['format'], string> = {
  png: 'image/png', webp: 'image/webp', jpeg: 'image/jpeg', gif: 'image/gif',
  mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime',
};
/** Imported file extensions. */
export const MEDIA_EXTENSIONS = new Set(['.png', '.webp', '.jpg', '.jpeg', '.gif', '.mp4', '.webm', '.mov']);
const runFile = promisify(execFile);

/** Explicit FFmpeg/FFprobe input demuxer so crafted media files cannot trigger concat/playlist demuxers. */
const demuxerFor = (format: VideoFormat): string => (format === 'webm' ? 'matroska' : 'mov');

export interface VideoProbe {
  width: number; height: number; frames: number; fps: number; duration: number; startOffset: number;
  hasAlpha: boolean; hasAudio: boolean; codec: string; audioCodec: string; pixFmt: string;
  videoStreamIndex: number; sarFilter: string | null; vfr: boolean; pts: number[];
}

export interface VideoFrameTiming {
  format: VideoFormat; fps: number; duration: number; startOffset: number; hasAudio: boolean;
  codec: string; hasAlpha: boolean; videoStreamIndex: number | null; sarFilter: string | null;
  vfr: boolean; pts: number[] | null;
}

const parseRatio = (value: unknown): number => {
  if (typeof value !== 'string') return 0;
  const [n, d = '1'] = value.split(/[:/]/);
  const num = Number(n), den = Number(d);
  return Number.isFinite(num) && Number.isFinite(den) && num > 0 && den > 0 ? num / den : 0;
};

const streamRotation = (stream: Record<string, any>): number => {
  const list = Array.isArray(stream.side_data_list) ? stream.side_data_list : [];
  for (const entry of list) {
    if (typeof entry?.rotation === 'number' && Number.isFinite(entry.rotation)) return entry.rotation;
  }
  const tag = Number(stream.tags?.rotate);
  return Number.isFinite(tag) ? tag : 0;
};

const videoInputDecoder = (codec: string, hasAlpha: boolean): string[] => {
  if (!hasAlpha) return [];
  if (codec === 'vp9') return ['-c:v', 'libvpx-vp9'];
  if (codec === 'vp8') return ['-c:v', 'libvpx'];
  return [];
};

const needsPlaybackTranscode = (format: VideoFormat, probe: VideoProbe): boolean => {
  const standardYuv = !probe.pixFmt || ['yuv420p', 'yuvj420p', 'yuva420p'].includes(probe.pixFmt);
  if (!standardYuv) return true;
  if (format === 'webm' && ['vp8', 'vp9', 'av1'].includes(probe.codec) && (!probe.audioCodec || ['opus', 'vorbis'].includes(probe.audioCodec))) return false;
  if (format === 'mp4' && !probe.hasAlpha && ['vp9', 'av1'].includes(probe.codec) && (!probe.audioCodec || ['opus', 'flac'].includes(probe.audioCodec))) return false;
  // Windows and macOS Electron builds decode 8-bit H.264/AAC natively; Linux stock Electron needs open codecs.
  if ((process.platform === 'win32' || process.platform === 'darwin') && format === 'mp4' && !probe.hasAlpha && probe.codec === 'h264'
    && (!probe.audioCodec || ['aac', 'mp3', 'opus', 'flac'].includes(probe.audioCodec))) return false;
  return true;
};

const stderrSummary = (error: unknown, stripPath?: string): string => {
  const err = error as { stderr?: string | Buffer; message?: string; killed?: boolean; signal?: string };
  if (err.killed || err.signal === 'SIGTERM') return 'FFmpeg timed out while processing the video.';
  const raw = typeof err.stderr === 'string' ? err.stderr : Buffer.isBuffer(err.stderr) ? err.stderr.toString('utf8') : '';
  let line = raw.split(/\r?\n/).map(s => s.trim()).filter(Boolean).pop() || err.message || 'Could not decode the video.';
  if (stripPath) line = line.replaceAll(stripPath, '').replace(/^:\s*/, '').trim();
  return redactText(line || 'Could not decode the video.');
};

const fileExists = (path: string) => access(path).then(() => true, () => false);

/** Owns revision bytes under the profile: exact originals, derived thumbnails, and optional video playback copies/frame maps. */
export class MediaStore {
  private transcodes = new Map<string, Promise<string>>();
  private timings = new Map<string, Promise<VideoFrameTiming>>();
  constructor(readonly root: string, private diagnostics?: Pick<DiagnosticLog, 'record'>) {}
  async init() { await Promise.all(['originals', 'thumbnails'].map(name => mkdir(join(this.root, name), { recursive: true }))); }
  path(file: string) { return join(this.root, file); }
  thumbnailPath(revisionId: string) { return join(this.root, 'thumbnails', `${revisionId}.webp`); }
  /** Fast-decoded WebM playback copy, created only when the original video is not natively playable. */
  playbackWebmPath(id: string) { return join(this.root, 'thumbnails', `${id}.playback.webm`); }
  /** Legacy animated WebP playback path from earlier versions, kept only for cleanup on removal. */
  legacyPlaybackPath(id: string) { return join(this.root, 'thumbnails', `${id}.playback.webp`); }
  /** Cached per-frame timestamp table for VFR or legacy-probed videos. */
  framesPath(id: string) { return join(this.root, 'thumbnails', `${id}.frames.json`); }

  async hasPlaybackWebm(id: string) { return fileExists(this.playbackWebmPath(id)); }

  async importMedia(bytes: Buffer, extension: string): Promise<Omit<RevisionInput, 'origin' | 'parentId' | 'provenance'> & { video?: VideoMeta }> {
    const ext = extension.toLowerCase();
    if (ext === '.mp4' || ext === '.webm' || ext === '.mov') return this.importVideo(bytes, ext.slice(1) as VideoFormat);
    return this.ingest(bytes);
  }

  private async importVideo(bytes: Buffer, format: VideoFormat): Promise<Omit<RevisionInput, 'origin' | 'parentId' | 'provenance'> & { video: VideoMeta }> {
    const id = randomUUID(), file = `originals/${id}.${format}`;
    const original = this.path(file);
    await this.write(original, bytes);
    try {
      const probe = await this.probeVideo(original, format);
      const opaque = probe.hasAlpha ? await this.checkVideoOpacity(original, format, probe) : true;
      await this.writeVideoThumbnail(original, id, format, probe);
      if (probe.vfr) {
        await this.writeTimingCache(id, {
          fps: probe.fps, duration: probe.duration, startOffset: probe.startOffset,
          hasAudio: probe.hasAudio, vfr: true, pts: probe.pts,
        });
      }
      if (needsPlaybackTranscode(format, probe)) {
        await this.transcodeWebm(id, original, format, probe);
      }
      const video: VideoMeta = {
        fps: probe.fps, duration: probe.duration, hasAudio: probe.hasAudio, codec: probe.codec,
        ...(probe.vfr ? { vfr: true } : {}),
        ...(probe.startOffset > 0.0005 ? { startOffset: probe.startOffset } : {}),
        ...(probe.videoStreamIndex !== 0 ? { streamIndex: probe.videoStreamIndex } : {}),
        ...(probe.sarFilter ? { sarFilter: probe.sarFilter } : {}),
      };
      return {
        id, file, sha256: sha256(bytes), bytes: bytes.length,
        width: probe.width, height: probe.height, frames: probe.frames, format,
        hasAlpha: probe.hasAlpha, opaque, video,
      };
    } catch (error) {
      await this.remove([file]);
      if (error instanceof WorkbenchError) throw error;
      const code = (error as NodeJS.ErrnoException).code;
      const detail = stderrSummary(error, original);
      this.diagnostics?.record('media.video_import_failed', { format, code: code ?? null, message: detail });
      if (code === 'ENOENT') {
        throw new WorkbenchError('UNSUPPORTED_VIDEO', 'MP4, WebM, and MOV import requires FFmpeg and FFprobe on PATH. Animated GIF and WebP can be imported directly.');
      }
      throw new WorkbenchError('UNSUPPORTED_VIDEO', `Could not import video: ${detail}`);
    }
  }

  /** Probes stream dimensions, codec, alpha, audio, and presentation-ordered frame timestamps without decoding pixels. */
  async probeVideo(filePath: string, format: VideoFormat): Promise<VideoProbe> {
    const demuxer = demuxerFor(format);
    const { stdout: metaOut } = await runFile('ffprobe', [
      '-v', 'error', '-protocol_whitelist', 'file', '-f', demuxer, '-show_streams', '-show_format', '-of', 'json', filePath,
    ], { windowsHide: true, timeout: 30_000, maxBuffer: 8 * 1024 * 1024 });
    const parsed = JSON.parse(metaOut) as { streams?: Record<string, any>[]; format?: Record<string, any> };
    const streams = parsed.streams ?? [];
    const video = streams.find(s => s.codec_type === 'video' && !s.disposition?.attached_pic);
    if (!video || !Number(video.width) || !Number(video.height)) {
      throw new WorkbenchError('UNSUPPORTED_VIDEO', 'The video file does not contain a readable video stream.');
    }
    const audio = streams.find(s => s.codec_type === 'audio');
    const codedW = Number(video.width), codedH = Number(video.height);
    const sar = parseRatio(video.sample_aspect_ratio);
    const sarScaledW = sar > 0 && Math.abs(sar - 1) > 0.01 ? Math.max(2, Math.round((codedW * sar) / 2) * 2) : codedW;
    const rotated = Math.abs(Math.round(streamRotation(video))) % 180 === 90;
    const width = rotated ? codedH : sarScaledW;
    const height = rotated ? sarScaledW : codedH;
    const sarFilter = sarScaledW !== codedW ? `scale=${rotated ? `${width}:${height}` : `${sarScaledW}:${codedH}`}` : null;
    const codec = String(video.codec_name ?? '').toLowerCase();
    const pixFmt = String(video.pix_fmt ?? '').toLowerCase();
    const hasAlpha = ALPHA_PIX_FMTS.test(pixFmt) || String(video.tags?.alpha_mode ?? '') === '1';

    const { stdout: pktOut } = await runFile('ffprobe', [
      '-v', 'error', '-protocol_whitelist', 'file', '-f', demuxer, '-select_streams', String(video.index),
      '-show_entries', 'packet=pts_time,dts_time,duration_time', '-of', 'compact=p=0', filePath,
    ], { windowsHide: true, timeout: 60_000, maxBuffer: 32 * 1024 * 1024 });

    const formatStart = Number.isFinite(Number(parsed.format?.start_time)) ? Number(parsed.format?.start_time) : 0;
    const streamStart = Number.isFinite(Number(video.start_time)) ? Number(video.start_time) : formatStart;
    const rawPackets: { t: number; dur: number }[] = [];
    for (const line of pktOut.split(/\r?\n/)) {
      if (!line) continue;
      let pts = NaN, dts = NaN, dur = NaN;
      for (const field of line.split('|')) {
        if (field.startsWith('pts_time=')) pts = Number(field.slice(9));
        else if (field.startsWith('dts_time=')) dts = Number(field.slice(9));
        else if (field.startsWith('duration_time=')) dur = Number(field.slice(14));
      }
      const t = Number.isFinite(pts) ? pts : dts;
      if (Number.isFinite(t)) rawPackets.push({ t, dur: Number.isFinite(dur) && dur > 0 ? dur : 0 });
    }
    if (!rawPackets.length) {
      throw new WorkbenchError('UNSUPPORTED_VIDEO', 'The video file contains no decodable video frames.');
    }
    // Filter edit-list preroll frames whose PTS precedes stream start_time when visible frames exist.
    const visible = rawPackets.filter(p => p.t >= streamStart - 0.0005);
    const packets = (visible.length ? visible : rawPackets).sort((a, b) => a.t - b.t);
    const first = packets[0]!.t;
    const startOffset = Math.max(0, +(first - formatStart).toFixed(6));
    const pts = packets.map(p => Math.max(0, +(p.t - first).toFixed(6)));
    const frames = pts.length;
    const parsedFps = parseRatio(video.avg_frame_rate) || parseRatio(video.r_frame_rate);
    const span = pts.at(-1)!;
    const lastDur = packets.at(-1)!.dur || (parsedFps > 0 ? 1 / parsedFps : 1 / 30);
    const streamDur = Number(video.duration) > 0 ? Number(video.duration) : 0;
    const formatDur = Number(parsed.format?.duration) > 0 ? Math.max(0, Number(parsed.format?.duration) - startOffset) : 0;
    const headerDur = streamDur > 0 ? streamDur : formatDur;
    const duration = +Math.max(headerDur, span + lastDur, lastDur).toFixed(3);
    const fps = +(parsedFps > 0 ? parsedFps : frames > 1 && span > 0 ? (frames - 1) / span : 30).toFixed(4);
    const tol = Math.max(0.004, 0.25 / Math.max(1, fps));
    const vfr = frames > 1 && pts.some((t, i) => Math.abs(t - i / fps) > tol);

    return {
      width, height, frames, fps, duration, startOffset, hasAlpha, hasAudio: !!audio, codec,
      audioCodec: audio ? String(audio.codec_name ?? '').toLowerCase() : '',
      pixFmt, videoStreamIndex: Number(video.index), sarFilter, vfr, pts,
    };
  }

  /**
   * Exhaustively checks every frame's alpha plane in one bounded-memory streaming FFmpeg pass,
   * exiting immediately on the first transparent pixel (`YMIN < 255`).
   */
  private checkVideoOpacity(filePath: string, format: VideoFormat, probe: VideoProbe): Promise<boolean> {
    return new Promise((resolve, reject) => {
      const child = spawn('ffmpeg', [
        '-nostdin', '-v', 'error', '-protocol_whitelist', 'file', '-f', demuxerFor(format),
        ...videoInputDecoder(probe.codec, probe.hasAlpha),
        '-i', filePath, '-map', `0:${probe.videoStreamIndex}`,
        '-vf', 'alphaextract,signalstats,metadata=print:key=lavfi.signalstats.YMIN:file=-',
        '-f', 'null', '-',
      ], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      let settled = false, buffer = '', stderr = '';
      const timeout = setTimeout(() => {
        if (settled) return;
        settled = true;
        child.kill();
        reject(new WorkbenchError('UNSUPPORTED_VIDEO', 'FFmpeg timed out while inspecting video transparency.'));
      }, Math.max(60_000, Math.min(300_000, Math.ceil(probe.duration * 5_000))));
      const finish = (opaque: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        resolve(opaque);
      };
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        if (settled) return;
        buffer += chunk;
        let idx: number;
        while ((idx = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, idx).trim();
          buffer = buffer.slice(idx + 1);
          if (line.startsWith('lavfi.signalstats.YMIN=')) {
            const min = Number(line.slice('lavfi.signalstats.YMIN='.length));
            if (Number.isFinite(min) && min < 255) {
              child.kill();
              finish(false);
              return;
            }
          }
        }
      });
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk: string) => { if (stderr.length < 4096) stderr += chunk; });
      child.on('error', err => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        reject(err);
      });
      child.on('close', code => {
        if (settled) return;
        clearTimeout(timeout);
        if (code === 0) { finish(true); return; }
        settled = true;
        reject(new WorkbenchError('UNSUPPORTED_VIDEO', `Could not inspect video transparency: ${stderrSummary({ stderr }, filePath)}`));
      });
    });
  }

  private async writeVideoThumbnail(filePath: string, id: string, format: VideoFormat, probe: VideoProbe) {
    // Downscale before `thumbnail=n=...` so FFmpeg only buffers small 384px frames instead of full 4K frames.
    const filters: string[] = [];
    if (probe.sarFilter) filters.push(probe.sarFilter, 'setsar=1');
    filters.push(`scale=${THUMBNAIL_SIZE}:${THUMBNAIL_SIZE}:force_original_aspect_ratio=decrease`);
    if (probe.frames >= 6) filters.push(`thumbnail=n=${Math.min(probe.frames, 48)}`);
    const { stdout } = await runFile('ffmpeg', [
      '-nostdin', '-v', 'error', '-protocol_whitelist', 'file', '-f', demuxerFor(format),
      ...videoInputDecoder(probe.codec, probe.hasAlpha),
      '-i', filePath, '-map', `0:${probe.videoStreamIndex}`, '-vf', filters.join(','),
      '-frames:v', '1', '-f', 'image2pipe', '-vcodec', 'png', 'pipe:1',
    ], { encoding: 'buffer', windowsHide: true, timeout: 60_000, maxBuffer: 32 * 1024 * 1024 });
    const thumb = await sharp(stdout).resize(THUMBNAIL_SIZE, THUMBNAIL_SIZE, { fit: 'inside', withoutEnlargement: true }).webp({ quality: 82, alphaQuality: 90 }).toBuffer();
    await this.write(this.thumbnailPath(id), thumb);
  }

  /** Ensures a universally playable WebM copy exists for a video revision (deduplicated per revision). */
  async ensureWebmPlayback(id: string, file: string, format: VideoFormat): Promise<string> {
    const target = this.playbackWebmPath(id);
    if (await fileExists(target)) return target;
    const inflight = this.transcodes.get(id);
    if (inflight) return inflight;
    const task = (async () => {
      const original = this.path(file);
      const probe = await this.probeVideo(original, format);
      return this.transcodeWebm(id, original, format, probe);
    })().finally(() => this.transcodes.delete(id));
    this.transcodes.set(id, task);
    return task;
  }

  private async transcodeWebm(id: string, original: string, format: VideoFormat, probe: VideoProbe): Promise<string> {
    const target = this.playbackWebmPath(id);
    const temp = `${target}.${randomUUID()}.partial`;
    const gop = String(Math.max(15, Math.min(60, Math.round(probe.fps))));
    const timeout = Math.max(120_000, Math.min(600_000, Math.ceil(probe.duration * 10_000)));
    const commonIn = [
      '-y', '-nostdin', '-v', 'error', '-protocol_whitelist', 'file', '-f', demuxerFor(format),
      ...videoInputDecoder(probe.codec, probe.hasAlpha), '-i', original, '-map', `0:${probe.videoStreamIndex}`,
    ];
    const vf = probe.sarFilter ? ['-vf', probe.sarFilter] : [];
    const timingFlags = ['-fps_mode', 'passthrough', '-enc_time_base', 'demux'];
    const audioOut = probe.hasAudio ? ['-map', '0:a:0?', '-c:a', 'libopus', '-b:a', '128k'] : ['-an'];
    const vp9Args = [
      ...commonIn, ...vf, ...timingFlags, '-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-cpu-used', '8', '-row-mt', '1',
      '-crf', '24', '-b:v', '0', '-threads', '0', '-g', gop,
      ...(probe.hasAlpha ? ['-pix_fmt', 'yuva420p', '-auto-alt-ref', '0'] : ['-pix_fmt', 'yuv420p']),
      ...audioOut, '-f', 'webm', temp,
    ];
    try {
      await runFile('ffmpeg', vp9Args, { windowsHide: true, timeout, maxBuffer: 8 * 1024 * 1024 });
    } catch (vp9Error) {
      await rm(temp, { force: true }).catch(() => undefined);
      // Fallback to VP8 when libvpx-vp9 is unavailable in a custom FFmpeg build.
      const vp8Args = [
        ...commonIn, ...vf, ...timingFlags, '-c:v', 'libvpx', '-deadline', 'realtime', '-cpu-used', '8',
        '-crf', '18', '-b:v', '8M', '-threads', '0', '-g', gop,
        ...(probe.hasAlpha ? ['-pix_fmt', 'yuva420p', '-auto-alt-ref', '0'] : ['-pix_fmt', 'yuv420p']),
        ...audioOut, '-f', 'webm', temp,
      ];
      try {
        await runFile('ffmpeg', vp8Args, { windowsHide: true, timeout, maxBuffer: 8 * 1024 * 1024 });
      } catch {
        await rm(temp, { force: true }).catch(() => undefined);
        throw vp9Error;
      }
    }
    try { await rename(temp, target); }
    catch (error) {
      await rm(temp, { force: true }).catch(() => undefined);
      if (await fileExists(target)) return target;
      throw error;
    }
    return target;
  }

  private async writeTimingCache(id: string, payload: VideoTimingPayload) {
    await this.write(this.framesPath(id), Buffer.from(JSON.stringify(payload)));
  }

  /**
   * Resolves canonical frame timing for any video revision (CFR, VFR, or legacy pre-v0.8).
   * Shared by `view_image` and the `pixel-media://frames/<id>` route so viewer and agent stay aligned.
   */
  async videoFrameTiming(revision: Pick<Revision, 'id' | 'format' | 'hasAlpha' | 'provenance'>, file: string): Promise<VideoFrameTiming> {
    if (!isVideoFormat(revision.format)) throw new WorkbenchError('UNSUPPORTED_VIDEO', 'Timing is only available for videos.');
    const format = revision.format;
    const meta = videoMeta(revision.provenance);
    if (meta) {
      let pts: number[] | null = null;
      if (meta.vfr) {
        try {
          const raw = JSON.parse(await readFile(this.framesPath(revision.id), 'utf8')) as { pts?: number[] };
          if (Array.isArray(raw.pts) && raw.pts.length) pts = raw.pts;
        } catch { /* fall back to probing below if sidecar missing */ }
      }
      if (!meta.vfr || pts) {
        return {
          format, fps: meta.fps, duration: meta.duration, startOffset: meta.startOffset ?? 0, hasAudio: meta.hasAudio,
          codec: meta.codec, hasAlpha: revision.hasAlpha, videoStreamIndex: meta.streamIndex ?? null,
          sarFilter: meta.sarFilter ?? null, vfr: !!meta.vfr, pts,
        };
      }
    }
    // Check cached timing JSON for legacy revisions (or repaired VFR sidecars) before invoking FFprobe.
    try {
      const cached = JSON.parse(await readFile(this.framesPath(revision.id), 'utf8')) as Partial<VideoTimingPayload> & { codec?: string; hasAlpha?: boolean; streamIndex?: number | null; sarFilter?: string | null };
      if (typeof cached.fps === 'number' && cached.fps > 0 && typeof cached.duration === 'number') {
        return {
          format, fps: cached.fps, duration: cached.duration, startOffset: typeof cached.startOffset === 'number' ? cached.startOffset : 0,
          hasAudio: cached.hasAudio === true, codec: typeof cached.codec === 'string' ? cached.codec : '',
          hasAlpha: typeof cached.hasAlpha === 'boolean' ? cached.hasAlpha : revision.hasAlpha,
          videoStreamIndex: typeof cached.streamIndex === 'number' ? cached.streamIndex : null,
          sarFilter: typeof cached.sarFilter === 'string' ? cached.sarFilter : null,
          vfr: cached.vfr === true, pts: Array.isArray(cached.pts) ? cached.pts : null,
        };
      }
    } catch { /* probe below */ }

    const inflight = this.timings.get(revision.id);
    if (inflight) return inflight;
    const task = (async (): Promise<VideoFrameTiming> => {
      const probe = await this.probeVideo(this.path(file), format);
      const result: VideoFrameTiming = {
        format, fps: probe.fps, duration: probe.duration, startOffset: probe.startOffset, hasAudio: probe.hasAudio,
        codec: probe.codec, hasAlpha: probe.hasAlpha, videoStreamIndex: probe.videoStreamIndex,
        sarFilter: probe.sarFilter, vfr: probe.vfr, pts: probe.vfr ? probe.pts : null,
      };
      // Cache probed timing on disk so future viewer loads and view_image calls skip FFprobe.
      await this.write(this.framesPath(revision.id), Buffer.from(JSON.stringify({
        fps: result.fps, duration: result.duration, startOffset: result.startOffset, hasAudio: result.hasAudio,
        vfr: result.vfr, pts: result.pts, codec: result.codec, hasAlpha: result.hasAlpha,
        streamIndex: result.videoStreamIndex, sarFilter: result.sarFilter,
      }))).catch(() => undefined);
      return result;
    })().finally(() => this.timings.delete(revision.id));
    this.timings.set(revision.id, task);
    return task;
  }

  /** Returns the JSON timing payload served over `pixel-media://frames/<revisionId>`. */
  async videoTimingPayload(revision: Pick<Revision, 'id' | 'format' | 'hasAlpha' | 'provenance'>, file: string): Promise<VideoTimingPayload> {
    const timing = await this.videoFrameTiming(revision, file);
    return {
      fps: timing.fps, duration: timing.duration, startOffset: timing.startOffset,
      hasAudio: timing.hasAudio, vfr: timing.vfr, pts: timing.pts,
    };
  }

  /** Extracts exact zero-based `frame` from a video file as PNG bytes. */
  async extractVideoFrame(filePath: string, frame: number, timing: VideoFrameTiming): Promise<Buffer> {
    const seek = ffmpegSeekTime(frame, timing.fps, timing.pts, timing.startOffset);
    const demuxer = demuxerFor(timing.format);
    const decode = videoInputDecoder(timing.codec, timing.hasAlpha);
    const vf = timing.sarFilter ? ['-vf', timing.sarFilter] : [];
    const streamMap = timing.videoStreamIndex === null ? '0:v:0' : `0:${timing.videoStreamIndex}`;
    const fastArgs = [
      '-nostdin', '-v', 'error', '-protocol_whitelist', 'file', '-f', demuxer,
      ...(seek > 0 ? ['-ss', seek.toFixed(6)] : []),
      ...decode, '-i', filePath, '-map', streamMap, ...vf,
      '-frames:v', '1', '-f', 'image2pipe', '-vcodec', 'png', 'pipe:1',
    ];
    try {
      const { stdout } = await runFile('ffmpeg', fastArgs, { encoding: 'buffer', windowsHide: true, timeout: 30_000, maxBuffer: 64 * 1024 * 1024 });
      if (stdout.length > 8) return stdout;
    } catch { /* fall through to sequential select fallback */ }
    const select = timing.sarFilter ? `select=eq(n\\,${frame}),${timing.sarFilter}` : `select=eq(n\\,${frame})`;
    const { stdout } = await runFile('ffmpeg', [
      '-nostdin', '-v', 'error', '-protocol_whitelist', 'file', '-f', demuxer,
      ...decode, '-i', filePath, '-map', streamMap,
      '-vf', select, '-fps_mode', 'passthrough', '-frames:v', '1',
      '-f', 'image2pipe', '-vcodec', 'png', 'pipe:1',
    ], { encoding: 'buffer', windowsHide: true, timeout: 60_000, maxBuffer: 64 * 1024 * 1024 });
    if (stdout.length <= 8) throw new WorkbenchError('UNSUPPORTED_VIDEO', `Could not extract frame ${frame} from the video.`);
    return stdout;
  }

  /**
   * Stores exact bytes as a new image/animation revision file and returns its facts. Nothing is re-encoded.
   * When the bytes were converted from a provider's output, the provider original is kept beside it.
   */
  async ingest(bytes: Buffer, providerOriginal?: { data: Buffer; format: Revision['format'] }): Promise<Omit<RevisionInput, 'origin' | 'parentId' | 'provenance'> & { providerFile?: string }> {
    const metadata = await imageFacts(bytes);
    const format = metadata.format as Revision['format'];
    const hasAlpha = !!metadata.hasAlpha, frames = metadata.pages ?? 1;
    const framePixels = metadata.width * metadata.height;
    const totalPixels = framePixels * frames;
    let opaque = true;
    if (hasAlpha) {
      if (frames === 1 || totalPixels <= OPACITY_CHUNK_PIXELS) {
        opaque = (await sharp(bytes, frames > 1 ? { animated: true } : undefined).stats()).isOpaque;
      } else {
        // Exhaustively check every frame in bounded-memory chunks so sharp never hits its full-filmstrip pixel limit.
        const pages = Math.max(1, Math.floor(OPACITY_CHUNK_PIXELS / framePixels));
        for (let page = 0; opaque && page < frames; page += pages) {
          opaque = (await sharp(bytes, { page, pages: Math.min(pages, frames - page) }).stats()).isOpaque;
        }
      }
    }
    const id = randomUUID(), file = `originals/${id}.${EXTENSIONS[format]}`;
    const thumbScale = Math.min(1, THUMBNAIL_SIZE / Math.max(metadata.width, metadata.height));
    const thumbHeight = Math.max(1, Math.round(metadata.height * thumbScale));
    const animateThumb = frames > 1 && frames <= ANIMATED_THUMB_MAX_FRAMES && totalPixels <= ANIMATED_THUMB_MAX_PIXELS && thumbHeight * frames <= WEBP_MAX_DIMENSION;
    const thumbnail = await sharp(bytes, animateThumb ? { animated: true } : { page: 0 })
      .resize(THUMBNAIL_SIZE, THUMBNAIL_SIZE, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 82, alphaQuality: 90 }).toBuffer();
    await this.write(this.path(file), bytes);
    await this.write(this.thumbnailPath(id), thumbnail);
    const providerFile = providerOriginal ? `originals/${id}.provider.${EXTENSIONS[providerOriginal.format]}` : undefined;
    if (providerOriginal && providerFile) await this.write(this.path(providerFile), providerOriginal.data);
    return { ...(providerFile ? { providerFile } : {}), id, file, sha256: sha256(bytes), bytes: bytes.length, width: metadata.width, height: metadata.height, frames, format, hasAlpha, opaque };
  }
  read(file: string) { return readFile(this.path(file)); }
  /** Best-effort removal of revision files whose records were deleted. */
  async remove(files: string[]) {
    for (const file of files) {
      const id = file.slice('originals/'.length).replace(/\.[a-z0-9]+$/, '');
      const providerFiles = Object.values(EXTENSIONS).map(extension => `originals/${id}.provider.${extension}`);
      await Promise.all([
        ...[file, ...providerFiles].map(path => rm(this.path(path), { force: true })),
        rm(this.thumbnailPath(id), { force: true }),
        rm(this.playbackWebmPath(id), { force: true }),
        rm(this.legacyPlaybackPath(id), { force: true }),
        rm(this.framesPath(id), { force: true }),
      ]).catch(() => undefined);
    }
  }
  private async write(path: string, bytes: Buffer) {
    const temp = `${path}.${randomUUID()}.partial`;
    await writeFile(temp, bytes, { flag: 'wx' });
    await rename(temp, path);
  }
}

/** Decoded facts for PNG, WebP, JPEG, or GIF bytes (width and height of one frame); anything else is unsupported. */
export async function imageFacts(bytes: Buffer): Promise<sharp.Metadata & { format: Revision['format']; width: number; height: number }> {
  let metadata: sharp.Metadata;
  try { metadata = await sharp(bytes).metadata(); } catch { throw new WorkbenchError('UNSUPPORTED_IMAGE', 'The bytes are not a readable PNG, WebP, JPEG, or GIF image.'); }
  if (!['png', 'jpeg', 'gif', 'webp'].includes(metadata.format ?? '') || !metadata.width || !metadata.height) throw new WorkbenchError('UNSUPPORTED_IMAGE', `Unsupported image format: ${metadata.format ?? 'unknown'}.`);
  return metadata as sharp.Metadata & { format: Revision['format']; width: number; height: number };
}
export const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
export { isVideoFormat };
