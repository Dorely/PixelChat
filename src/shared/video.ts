import type { Revision, VideoMeta } from './types';

export const VIDEO_FORMATS = new Set<Revision['format']>(['mp4', 'webm', 'mov']);

/** True when a revision is a video clip rather than a still or animated image. */
export const isVideoFormat = (format: Revision['format'] | undefined): format is 'mp4' | 'webm' | 'mov' => !!format && VIDEO_FORMATS.has(format);

/** Shared video timing payload served by `pixel-media://frames/<revisionId>`. */
export interface VideoTimingPayload {
  fps: number;
  duration: number;
  startOffset: number;
  hasAudio: boolean;
  vfr: boolean;
  pts: number[] | null;
}

/** Extracts probed video timing metadata stored in a revision's provenance, when present. */
export function videoMeta(provenance: Record<string, unknown> | undefined | null): VideoMeta | null {
  const raw = provenance?.video;
  if (!raw || typeof raw !== 'object') return null;
  const v = raw as Record<string, unknown>;
  if (typeof v.fps !== 'number' || !Number.isFinite(v.fps) || v.fps <= 0) return null;
  if (typeof v.duration !== 'number' || !Number.isFinite(v.duration) || v.duration < 0) return null;
  return {
    fps: v.fps,
    duration: v.duration,
    hasAudio: v.hasAudio === true,
    codec: typeof v.codec === 'string' ? v.codec : '',
    ...(v.vfr === true ? { vfr: true } : {}),
    ...(typeof v.startOffset === 'number' && Number.isFinite(v.startOffset) && v.startOffset > 0 ? { startOffset: v.startOffset } : {}),
    ...(typeof v.streamIndex === 'number' && Number.isInteger(v.streamIndex) && v.streamIndex >= 0 ? { streamIndex: v.streamIndex } : {}),
    ...(typeof v.sarFilter === 'string' && v.sarFilter ? { sarFilter: v.sarFilter } : {}),
  };
}

/** Presentation time (seconds on the container timeline) for zero-based `frame`. */
export function frameStartTime(frame: number, fps: number, pts?: readonly number[] | null, startOffset = 0): number {
  const rel = pts && pts.length ? pts[Math.min(pts.length - 1, Math.max(0, frame))]! : Math.max(0, frame) / fps;
  return startOffset + rel;
}

/**
 * Timestamp (seconds) landing squarely inside zero-based `frame`'s display interval for `<video>.currentTime`.
 * Seeking to the midpoint avoids boundary rounding onto the previous frame.
 */
export function videoSeekTime(frame: number, frames: number, fps: number, duration: number, pts?: readonly number[] | null, startOffset = 0): number {
  const clamped = Math.min(Math.max(0, frames - 1), Math.max(0, Math.floor(frame)));
  const start = frameStartTime(clamped, fps, pts, startOffset);
  if (clamped === 0) return start;
  const next = clamped + 1 < frames ? frameStartTime(clamped + 1, fps, pts, startOffset) : Math.max(start + 1 / fps, startOffset + duration);
  const mid = clamped === frames - 1 ? start + Math.min(0.005, Math.max(0.001, (next - start) * 0.25)) : (start + next) / 2;
  const endLimit = duration > 0 ? Math.max(start, startOffset + duration - 0.001) : mid;
  return Math.min(endLimit, mid);
}

/**
 * Timestamp (seconds) for FFmpeg `-ss` before `-i` to extract exact zero-based `frame`.
 * FFmpeg selects the first frame with PTS >= seek, so aiming halfway between the previous frame and target hits target cleanly.
 */
export function ffmpegSeekTime(frame: number, fps: number, pts?: readonly number[] | null, startOffset = 0): number {
  if (frame <= 0) return Math.max(0, startOffset);
  const prev = frameStartTime(frame - 1, fps, pts, startOffset);
  const target = frameStartTime(frame, fps, pts, startOffset);
  return Math.max(0, (prev + target) / 2);
}

/** Zero-based frame index active at container presentation time `time` (seconds). */
export function timeToFrame(time: number, frames: number, fps: number, pts?: readonly number[] | null, startOffset = 0): number {
  if (frames <= 1 || !Number.isFinite(time)) return 0;
  const rel = time - startOffset;
  if (rel <= 0) return 0;
  const eps = Math.min(0.0005, 0.05 / Math.max(1, fps));
  if (pts && pts.length) {
    let lo = 0, hi = Math.min(frames, pts.length) - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (pts[mid]! <= rel + eps) lo = mid; else hi = mid - 1;
    }
    return lo;
  }
  return Math.min(frames - 1, Math.max(0, Math.floor((rel + eps) * fps)));
}

/** Formats seconds as `M:SS.cc` (or `H:MM:SS.cc` at an hour and up). */
export function formatTimecode(seconds: number): string {
  const safe = Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
  const totalCs = Math.round(safe * 100);
  const cs = totalCs % 100;
  const totalSec = Math.floor(totalCs / 100);
  const sec = totalSec % 60;
  const totalMin = Math.floor(totalSec / 60);
  const min = totalMin % 60;
  const hrs = Math.floor(totalMin / 60);
  const pad = (n: number) => String(n).padStart(2, '0');
  return hrs > 0 ? `${hrs}:${pad(min)}:${pad(sec)}.${pad(cs)}` : `${min}:${pad(sec)}.${pad(cs)}`;
}

/** Short duration badge such as `10.0s` or `1m 24s`. */
export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '0.0s';
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const min = Math.floor(seconds / 60), sec = Math.round(seconds % 60);
  return sec === 60 ? `${min + 1}m 0s` : `${min}m ${sec}s`;
}
