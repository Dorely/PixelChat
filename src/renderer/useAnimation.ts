import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { Revision } from '../shared/types'
import { frameStartTime, isVideoFormat, timeToFrame, videoMeta, videoSeekTime, type VideoTimingPayload } from '../shared/video'

export const PLAYBACK_RATES = [0.25, 0.5, 1, 2] as const

/**
 * Drives playback and exact frame seeking for both animated images (ImageDecoder on canvas)
 * and full-resolution videos (native HTMLVideoElement with Range streaming, canonical timing, and codec fallback).
 */
export function useAnimation(revision: Revision | null, onError: (message: string) => void) {
  const isVideo = isVideoFormat(revision?.format)
  const enabled = !!revision && (isVideo || revision.frames > 1)
  const count = revision?.frames ?? 1
  const meta = useMemo(() => (isVideo ? videoMeta(revision?.provenance) : null), [isVideo, revision?.id, revision?.provenance])

  const [canvas, setCanvas] = useState<HTMLCanvasElement | null>(null)
  const [video, setVideo] = useState<HTMLVideoElement | null>(null)
  const [decoder, setDecoder] = useState<ImageDecoder | null>(null)
  const [requested, setRequested] = useState(0)
  const [shown, setShown] = useState<{ index: number; delay: number } | null>(null)

  const [videoFrame, setVideoFrame] = useState<number | undefined>(undefined)
  const [seekingTo, setSeekingTo] = useState<number | null>(null)
  const [videoLoaded, setVideoLoaded] = useState(false)
  const [videoDuration, setVideoDuration] = useState<number | null>(null)
  const [timing, setTiming] = useState<VideoTimingPayload | null>(null)
  const [timingReady, setTimingReady] = useState(false)
  const [transcodeFallback, setTranscodeFallback] = useState(false)
  const [preparing, setPreparing] = useState(false)
  const [playing, setPlaying] = useState(true)
  const [rate, setRateState] = useState<number>(1)
  const [muted, setMutedState] = useState(false)

  const deadline = useRef(0)
  const errorRef = useRef(onError)
  errorRef.current = onError
  const playingRef = useRef(playing)
  playingRef.current = playing
  const rateRef = useRef(rate)
  rateRef.current = rate
  const mutedRef = useRef(muted)
  mutedRef.current = muted
  const liveFrameRef = useRef<number | undefined>(undefined)
  const seekTargetRef = useRef<number | null>(null)
  const transcodeRef = useRef(false)
  const playGenRef = useRef(0)

  const resolvedDuration = timing?.duration ?? meta?.duration ?? videoDuration
  const resolvedFps = timing?.fps ?? meta?.fps ?? (resolvedDuration && resolvedDuration > 0 && count > 0 ? count / resolvedDuration : null)
  const resolvedStartOffset = timing?.startOffset ?? meta?.startOffset ?? 0
  const resolvedPts = timing?.pts ?? null

  const timingRef = useRef({ fps: resolvedFps ?? 30, duration: resolvedDuration ?? 0, startOffset: resolvedStartOffset, pts: resolvedPts as number[] | null })
  timingRef.current = { fps: resolvedFps ?? 30, duration: resolvedDuration ?? 0, startOffset: resolvedStartOffset, pts: resolvedPts }

  // Reset per-revision playback state when the viewed revision changes.
  useLayoutEffect(() => {
    playGenRef.current++
    deadline.current = 0
    liveFrameRef.current = undefined
    seekTargetRef.current = null
    transcodeRef.current = false
    setDecoder(null)
    setRequested(0)
    setShown(null)
    setVideoFrame(undefined)
    setSeekingTo(null)
    setVideoLoaded(false)
    setVideoDuration(meta?.duration ?? null)
    setTiming(null)
    setTimingReady(!isVideo)
    setTranscodeFallback(false)
    setPreparing(false)
    setPlaying(count > 1)
    setRateState(1)
    rateRef.current = 1
  }, [revision?.id, count, isVideo, meta?.duration])

  // Fetch canonical frame timing (CFR, VFR pts, startOffset, and legacy pre-v0.8 probing) for every video.
  useEffect(() => {
    if (!isVideo || !revision) return
    const abort = new AbortController()
    void fetch(window.pixel.mediaUrl(`frames/${revision.id}`), { signal: abort.signal })
      .then(async res => {
        if (!res.ok) throw new Error('Could not load frame timing.')
        return res.json() as Promise<VideoTimingPayload>
      })
      .then(data => {
        if (abort.signal.aborted) return
        setTiming(data)
        setTimingReady(true)
      })
      .catch(() => {
        if (abort.signal.aborted) return
        if (meta?.vfr || !meta) {
          errorRef.current('Could not load exact frame timing for this video.')
        }
        setTimingReady(true)
      })
    return () => abort.abort()
  }, [isVideo, revision?.id, meta])

  // Animated GIF / WebP path via ImageDecoder.
  const imageUrl = enabled && !isVideo ? window.pixel.mediaUrl(`original/${revision.id}`) : ''
  const imageType = !isVideo && revision ? `image/${revision.format}` : ''
  useLayoutEffect(() => {
    if (!imageUrl) return
    const abort = new AbortController()
    let source: ImageDecoder | undefined
    void (async () => {
      const response = await fetch(imageUrl, { signal: abort.signal })
      if (!response.ok) throw new Error('Could not load the animation.')
      const data = await response.arrayBuffer()
      if (abort.signal.aborted) return
      source = new ImageDecoder({ type: imageType, data, preferAnimation: true })
      await source.tracks.ready
      if (!abort.signal.aborted) setDecoder(source)
    })().catch(() => { if (!abort.signal.aborted) errorRef.current('Could not open the animation for frame review.') })
    return () => { abort.abort(); source?.close() }
  }, [imageUrl, imageType])

  useLayoutEffect(() => {
    if (isVideo || !canvas || !decoder) return
    let cancelled = false
    void decoder.decode({ frameIndex: requested }).then(({ image }) => {
      try {
        if (cancelled) return
        if (canvas.width !== image.displayWidth || canvas.height !== image.displayHeight) {
          canvas.width = image.displayWidth; canvas.height = image.displayHeight
        }
        const ctx = canvas.getContext('2d')!
        ctx.clearRect(0, 0, canvas.width, canvas.height)
        ctx.drawImage(image, 0, 0)
        setShown({ index: requested, delay: Math.max(10, (image.duration ?? 100000) / 1000) })
      } finally { image.close() }
    }).catch(() => { if (!cancelled) { setPlaying(false); errorRef.current('Could not decode this frame.') } })
    return () => { cancelled = true }
  }, [isVideo, canvas, decoder, requested])

  useEffect(() => {
    if (isVideo || !playing || !shown || count < 2) return
    const scaled = Math.max(10, shown.delay / rate)
    const now = performance.now()
    deadline.current = Math.max(now - scaled, deadline.current || now) + scaled
    const timer = window.setTimeout(() => setRequested((shown.index + 1) % count), Math.max(0, deadline.current - now))
    return () => clearTimeout(timer)
  }, [isVideo, playing, shown, count, rate])

  const startVideoPlayback = useCallback((el: HTMLVideoElement) => {
    if (count < 2) return
    const gen = ++playGenRef.current
    el.playbackRate = rateRef.current
    el.muted = mutedRef.current
    const promise = el.play()
    if (!promise) return
    void promise.catch((err: unknown) => {
      if (gen !== playGenRef.current) return
      const name = (err as { name?: string })?.name
      if (name === 'AbortError') return
      // Autoplay with audio may be blocked when opened via agent navigation without a user click; retry muted.
      if (name === 'NotAllowedError' && !el.muted) {
        el.muted = true; mutedRef.current = true; setMutedState(true)
        const retryGen = ++playGenRef.current
        void el.play().catch((retryErr: unknown) => {
          if (retryGen !== playGenRef.current) return
          if ((retryErr as { name?: string })?.name === 'AbortError') return
          playingRef.current = false; setPlaying(false)
        })
      } else {
        playingRef.current = false; setPlaying(false)
      }
    })
  }, [count])

  // Native <video> path for MP4, WebM, and MOV with automatic WebM transcode fallback.
  const videoUrl = isVideo && revision ? window.pixel.mediaUrl(`playback/${revision.id}${transcodeFallback ? '?transcode=1' : ''}`) : ''
  useEffect(() => {
    if (!isVideo || !video || !videoUrl) return
    let cancelled = false
    let rvfcHandle: number | null = null
    const computeFrame = (t: number) => {
      const { fps, pts, startOffset } = timingRef.current
      return timeToFrame(t, count, fps, pts, startOffset)
    }
    const scheduleRvfc = () => {
      if (cancelled || !('requestVideoFrameCallback' in video)) return
      rvfcHandle = video.requestVideoFrameCallback((_now, metadata) => {
        if (cancelled) return
        const idx = computeFrame(metadata.mediaTime)
        if (seekTargetRef.current === null && !video.paused) {
          liveFrameRef.current = idx
          setVideoFrame(idx)
        }
        scheduleRvfc()
      })
    }
    const onMetadata = () => {
      if (cancelled) return
      if (Number.isFinite(video.duration) && video.duration > 0) setVideoDuration(video.duration)
    }
    const onLoadedData = () => {
      if (cancelled) return
      setPreparing(false)
      setVideoLoaded(true)
    }
    const onSeeked = () => {
      if (cancelled) return
      const actual = computeFrame(video.currentTime)
      seekTargetRef.current = null
      setSeekingTo(null)
      liveFrameRef.current = actual
      setVideoFrame(actual)
    }
    const onTimeUpdate = () => {
      if (cancelled || video.paused || seekTargetRef.current !== null) return
      const idx = computeFrame(video.currentTime)
      liveFrameRef.current = idx
      setVideoFrame(idx)
    }
    const onError = () => {
      if (cancelled) return
      if (!transcodeRef.current) {
        transcodeRef.current = true
        setVideoLoaded(false)
        setPreparing(true)
        setTranscodeFallback(true)
      } else {
        setPreparing(false)
        setSeekingTo(null)
        playingRef.current = false
        setPlaying(false)
        errorRef.current('Could not play this video for review.')
      }
    }

    video.muted = mutedRef.current
    video.playbackRate = rateRef.current
    video.loop = count > 1
    video.playsInline = true
    video.preload = 'auto'
    video.addEventListener('loadedmetadata', onMetadata)
    video.addEventListener('loadeddata', onLoadedData)
    video.addEventListener('seeked', onSeeked)
    video.addEventListener('timeupdate', onTimeUpdate)
    video.addEventListener('error', onError)
    scheduleRvfc()
    video.src = videoUrl
    video.load()

    return () => {
      cancelled = true
      playGenRef.current++
      if (rvfcHandle !== null && 'cancelVideoFrameCallback' in video) video.cancelVideoFrameCallback(rvfcHandle)
      video.removeEventListener('loadedmetadata', onMetadata)
      video.removeEventListener('loadeddata', onLoadedData)
      video.removeEventListener('seeked', onSeeked)
      video.removeEventListener('timeupdate', onTimeUpdate)
      video.removeEventListener('error', onError)
      video.pause()
      video.removeAttribute('src')
      video.load()
    }
  }, [isVideo, video, videoUrl, count])

  // Start video playback or apply a queued seek once BOTH the video data and canonical timing are ready.
  useEffect(() => {
    if (!isVideo || !video || !videoLoaded || !timingReady) return
    const { fps, duration, pts, startOffset } = timingRef.current
    if (seekTargetRef.current !== null) {
      const target = videoSeekTime(seekTargetRef.current, count, fps, duration || video.duration || 0, pts, startOffset)
      if (Math.abs(video.currentTime - target) < 0.0005) {
        const actual = timeToFrame(video.currentTime, count, fps, pts, startOffset)
        seekTargetRef.current = null
        setSeekingTo(null)
        liveFrameRef.current = actual
        setVideoFrame(actual)
      } else {
        video.currentTime = target
      }
      return
    }
    if (liveFrameRef.current === undefined) {
      if (startOffset > 0.001 && video.currentTime < startOffset - 0.001) {
        seekTargetRef.current = 0
        setSeekingTo(0)
        video.currentTime = startOffset
      } else {
        const initial = timeToFrame(video.currentTime, count, fps, pts, startOffset)
        liveFrameRef.current = initial
        setVideoFrame(initial)
      }
    }
    if (playingRef.current && count > 1 && video.paused) startVideoPlayback(video)
  }, [isVideo, video, videoLoaded, timingReady, count, startVideoPlayback])

  const seek = useCallback((index: number) => {
    const clamped = Math.min(Math.max(0, count - 1), Math.max(0, Math.floor(index)))
    playGenRef.current++
    deadline.current = 0
    playingRef.current = false
    setPlaying(false)
    if (!isVideo) { setRequested(clamped); return }
    seekTargetRef.current = clamped
    setSeekingTo(clamped)
    if (video && videoLoaded && timingReady) {
      video.pause()
      const { fps, duration, pts, startOffset } = timingRef.current
      const target = videoSeekTime(clamped, count, fps, duration || video.duration || 0, pts, startOffset)
      if (Math.abs(video.currentTime - target) < 0.0005) {
        const actual = timeToFrame(video.currentTime, count, fps, pts, startOffset)
        seekTargetRef.current = null
        setSeekingTo(null)
        liveFrameRef.current = actual
        setVideoFrame(actual)
      } else {
        video.currentTime = target
      }
    }
  }, [count, isVideo, video, videoLoaded, timingReady])

  const pause = useCallback(() => {
    if (!isVideo) { if (shown) seek(shown.index); return }
    if (!video) return
    if (!playingRef.current && liveFrameRef.current !== undefined) return
    playGenRef.current++
    playingRef.current = false
    setPlaying(false)
    video.pause()
    if (!videoLoaded || !timingReady) return
    const { fps, pts, startOffset } = timingRef.current
    const idx = liveFrameRef.current ?? timeToFrame(video.currentTime, count, fps, pts, startOffset)
    liveFrameRef.current = idx
    setVideoFrame(idx)
  }, [isVideo, shown, seek, video, videoLoaded, timingReady, count])

  const play = useCallback(() => {
    if (count < 2) return
    deadline.current = 0
    playingRef.current = true
    setPlaying(true)
    if (!isVideo || !video || !videoLoaded || !timingReady) return
    seekTargetRef.current = null
    setSeekingTo(null)
    startVideoPlayback(video)
  }, [count, isVideo, video, videoLoaded, timingReady, startVideoPlayback])

  const setRate = useCallback((next: number) => {
    rateRef.current = next
    setRateState(next)
    if (video) video.playbackRate = next
  }, [video])

  const setMuted = useCallback((next: boolean) => {
    mutedRef.current = next
    setMutedState(next)
    if (video) video.muted = next
  }, [video])

  const frame = isVideo ? (timingReady && videoLoaded ? videoFrame : undefined) : shown?.index
  const seeking = isVideo ? seekingTo !== null : (!isVideo && enabled && shown !== null && shown.index !== requested)
  const scrubberFrame = isVideo ? (seekingTo ?? frame ?? 0) : requested
  const frameTimestamp = useCallback((index: number): number | null => {
    if (!isVideo || !resolvedFps) return null
    return frameStartTime(index, resolvedFps, resolvedPts, resolvedStartOffset)
  }, [isVideo, resolvedFps, resolvedPts, resolvedStartOffset])
  const currentTime = frame !== undefined ? frameTimestamp(frame) : null
  const hasAudio = isVideo && (timing ? timing.hasAudio : meta ? meta.hasAudio : true)

  return {
    enabled, isVideo, setCanvas, setVideo, frame, scrubberFrame, seeking, playing, preparing,
    rate, setRate, hasAudio, muted, setMuted,
    fps: resolvedFps, duration: resolvedDuration, currentTime, frameTimestamp,
    play, pause, seek,
  }
}
