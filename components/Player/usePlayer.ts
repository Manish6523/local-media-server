"use client";

import { useState, useRef, useCallback, useEffect } from "react";
import Hls from "hls.js";
import { PlayerTimeStore } from "./playerTime";
import { fetchStreamStart, keepStreamAlive } from "./hlsClient";

export interface SubtitleTrack {
  label: string;
  language: string;
  url: string;
}

export interface AudioTrack {
  index: number;
  label: string;
  language: string;
  codec: string;
}

export type StreamMode = "direct" | "hls";

export interface PlayerState {
  isPlaying: boolean;
  duration: number;
  volume: number;
  isMuted: boolean;
  isBuffering: boolean;
  isFullscreen: boolean;
  showControls: boolean;
  activeSubtitle: number | null;
  activeAudioTrack: number;
  subtitleTracks: SubtitleTrack[];
  audioTracks: AudioTrack[];
  skipAnimation: "left" | "right" | null;
  currentCueText: string;
  subtitleSize: "small" | "medium" | "large" | "extra-large";
  subtitleColor: "white" | "yellow" | "cyan" | "green";
  subtitleBg: "box" | "shadow" | "none";
  subtitleOffset: number;
}

export function usePlayer(
  mediaId: string, 
  baseNeedsTranscode: boolean, 
  exactDuration: number, 
  initialWatchProgress: number = 0,
  /** Played by the party's controller: the file itself, nothing on its own. */
  isParty: boolean = false,
  /** One shared row per title: in a party the host's. */
  savesProgress: boolean = true
) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const hideTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const skipAnimTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** Time and loaded range: not in the state, so that the player is not rendered anew several times a second. */
  const [time] = useState(() => new PlayerTimeStore(initialWatchProgress));

  const [state, setState] = useState<PlayerState>({
    isPlaying: false,
    duration: exactDuration || 0,
    volume: typeof window !== "undefined" ? parseFloat(localStorage.getItem("vidlock_volume") || "1") : 1,
    isMuted: typeof window !== "undefined" ? localStorage.getItem("vidlock_muted") === "true" : false,
    isBuffering: true,
    isFullscreen: false,
    showControls: true,
    activeSubtitle: null,
    activeAudioTrack: 0,
    subtitleTracks: [],
    audioTracks: [],
    skipAnimation: null,
    currentCueText: "",
    subtitleSize: (typeof window !== "undefined" && localStorage.getItem("vidlock_subtitle_size")) as any || "medium",
    subtitleColor: (typeof window !== "undefined" && localStorage.getItem("vidlock_subtitle_color")) as any || "white",
    subtitleBg: (typeof window !== "undefined" && localStorage.getItem("vidlock_subtitle_bg")) as any || "box",
    subtitleOffset: 0,
  });

  const [transcodeStartTime, setTranscodeStartTime] = useState(0);
  const [showResumeToast, setShowResumeToast] = useState(initialWatchProgress > 0);
  const [streamMode, setStreamMode] = useState<StreamMode>("direct");
  const [streamToast, setStreamToast] = useState<string | null>(null);
  const streamToastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const showStreamToastMessage = useCallback((msg: string) => {
    setStreamToast(msg);
    if (streamToastTimer.current) clearTimeout(streamToastTimer.current);
    streamToastTimer.current = setTimeout(() => setStreamToast(null), 4000);
  }, []);

  const pendingDirectSeekTimeRef = useRef<number | null>(
    initialWatchProgress > 0 ? initialWatchProgress : null
  );

  // Resume toast auto-hide
  useEffect(() => {
    if (showResumeToast) {
      const timer = setTimeout(() => setShowResumeToast(false), 3000);
      return () => clearTimeout(timer);
    }
  }, [showResumeToast]);

  // Progress: every 5 s while playing, and where it stops, be it a pause, another page or a closed tab
  const progressRef = useRef({ duration: 1, isPlaying: false });
  useEffect(() => {
    progressRef.current = { duration: state.duration || exactDuration || 1, isPlaying: state.isPlaying };
  });
  /** Where the last save said it was. */
  const savedAt = useRef<number | null>(null);
  const saveProgress = useCallback((last: boolean) => {
    const { duration } = progressRef.current;
    const { currentTime } = time.get();
    if (currentTime < 5) return;
    savedAt.current = currentTime;
    const body = JSON.stringify({ id: parseInt(mediaId, 10), currentTime, duration });
    const put = (keepalive: boolean) => fetch("/api/watch-progress", { method: "PUT", headers: { "Content-Type": "application/json" }, body, keepalive });
    if (!last) {
      put(false).catch(() => {});
      return;
    }
    // A page on its way out may not send a plain fetch at all: one kept alive, and a beacon if even that cannot be sent.
    try {
      put(true).catch(() => { navigator.sendBeacon?.("/api/watch-progress", body); });
    } catch {
      navigator.sendBeacon?.("/api/watch-progress", body);
    }
  }, [mediaId, time]);
  useEffect(() => {
    if (!savesProgress) return;
    const timer = setInterval(() => { if (progressRef.current.isPlaying) saveProgress(false); }, 5000);
    const onHide = () => saveProgress(true);
    // A typed address or a closed tab: the page may be gone before pagehide is of any use, so also when it is hidden.
    const onVisibility = () => { if (document.visibilityState === "hidden") onHide(); };
    window.addEventListener("pagehide", onHide);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      clearInterval(timer);
      window.removeEventListener("pagehide", onHide);
      document.removeEventListener("visibilitychange", onVisibility);
      onHide();
    };
  }, [savesProgress, saveProgress]);
  // On a pause. Pauses near the position saved last (within 1 s) at most once per 2 s, the last of them at the end; a pause
  // elsewhere at once, as the player's own pauses (a wait to start on time) must not hold back the user's.
  const wasPlaying = useRef(false);
  const pauseSave = useRef<{ at: number; timer: ReturnType<typeof setTimeout> | null }>({ at: -Infinity, timer: null });
  useEffect(() => {
    if (savesProgress && wasPlaying.current && !state.isPlaying) {
      const last = pauseSave.current;
      const save = () => { last.timer = null; last.at = Date.now(); saveProgress(true); };
      const wait = last.at + 2000 - Date.now();
      const isElsewhere = savedAt.current === null || Math.abs(time.get().currentTime - savedAt.current) > 1;
      if (wait <= 0 || isElsewhere) {
        if (last.timer !== null) clearTimeout(last.timer);
        save();
      } else last.timer ??= setTimeout(save, wait);
    }
    wasPlaying.current = state.isPlaying;
  }, [savesProgress, saveProgress, state.isPlaying, time]);
  useEffect(() => () => { // leaving saves anyway
    const last = pauseSave.current;
    if (last.timer !== null) clearTimeout(last.timer);
    last.timer = null;
  }, []);

  // If in HLS mode or user selects an alternate audio track on an MP4, transcode on server
  const needsTranscode = !isParty && (streamMode === "hls" || state.activeAudioTrack > 0);

  // Stable client identifier for server-side process tracking
  // Each usePlayer instance (host / guest) gets a unique ID so the server
  // can kill old FFmpeg processes when the same viewer seeks
  const clientIdRef = useRef(Math.random().toString(36).slice(2, 8));

  // Build video source URL. The route takes a plain number with at most 20 decimals as the start; a seek gives a
  // full-precision float, which is rounded to the millisecond so the URL, and the stream it names, stay the same.
  const urlStart = Math.max(0, Math.round(transcodeStartTime * 1000) / 1000);
  const videoSrc = needsTranscode
    ? `/api/hls/${mediaId}/${state.activeAudioTrack}/${urlStart}/playlist.m3u8?clientId=${clientIdRef.current}`
    : `/api/stream?id=${mediaId}`;

  console.log('[Player] Stream mode:', streamMode, '| Video src:', videoSrc);

  // Where the HLS stream really starts, in movie time, from the playlist's X-HLS-Actual-Start (spec 11.10): a copied
  // video starts at a keyframe before the position asked, a GOP or more. Element time + this = movie time, for the
  // seek bar, subtitles and the progress saved. Until the header is read, the position asked.
  const [hlsStart, setHlsStart] = useState<{ src: string; start: number } | null>(null);
  const streamStartKnown = !needsTranscode || hlsStart?.src === videoSrc;
  const streamOffset = !needsTranscode ? 0 : hlsStart?.src === videoSrc ? hlsStart.start : urlStart;
  const streamOffsetRef = useRef(streamOffset);
  streamOffsetRef.current = streamOffset;
  // A stream the server purged (a fragment 404) is made again: the movie time to resume at, and the effect's trigger.
  const [streamGeneration, setStreamGeneration] = useState(0);
  const resumeAtRef = useRef<number | null>(null);

  // hls.js integration
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !needsTranscode) return;

    let hls: Hls | null = null;
    let cancelled = false;
    let stopKeepAlive: (() => void) | null = null;
    const aborter = new AbortController();
    const asked = urlStart;
    // Where to be in the movie once attached: the position asked, or where a purged stream was left.
    const target = resumeAtRef.current ?? asked;
    resumeAtRef.current = null;

    const attach = (start: number) => {
      // Into the stream as far as it starts before the position asked.
      const into = Math.max(0, target - start);
      if (Hls.isSupported()) {
        hls = new Hls({
          maxBufferLength: 30,
          maxMaxBufferLength: 60,
          startPosition: into > 0.02 ? into : -1,
        });
        hls.loadSource(videoSrc);
        hls.attachMedia(video);
        hls.on(Hls.Events.MANIFEST_PARSED, () => {
          console.log("[HLS] Manifest parsed");
          setState(s => ({ ...s, isBuffering: false }));
          if (wasPlayingBeforeSeekRef.current) {
            wasPlayingBeforeSeekRef.current = false;
            // Wait for video to have enough data before calling play()
            const attemptPlay = () => {
              if (video.readyState >= 3) {
                // HAVE_FUTURE_DATA — safe to play
                video.play().catch(err =>
                  console.error('[Player] play() failed:', err)
                );
              } else {
                video.addEventListener('canplay', () => {
                  video.play().catch(err =>
                    console.error('[Player] play() failed:', err)
                  );
                }, { once: true });
              }
            };
            setTimeout(attemptPlay, 100);
          }
        });
        hls.on(Hls.Events.ERROR, (event, data) => {
          // A fragment that is gone: the server purged the stream (10 min without access). It is made again, here.
          if (data.details === Hls.ErrorDetails.FRAG_LOAD_ERROR && data.response?.code === 404) {
            console.warn("[HLS] Stream purged by the server; making it again");
            resumeAtRef.current = streamOffsetRef.current + video.currentTime;
            wasPlayingBeforeSeekRef.current = !video.paused;
            hls?.destroy();
            hls = null;
            setStreamGeneration((n) => n + 1);
            return;
          }
          if (data.fatal) {
            switch (data.type) {
              case Hls.ErrorTypes.NETWORK_ERROR:
                hls?.startLoad();
                break;
              case Hls.ErrorTypes.MEDIA_ERROR:
                hls?.recoverMediaError();
                break;
              default:
                hls?.destroy();
                break;
            }
          }
        });
      } else if (video.canPlayType("application/vnd.apple.mpegurl")) {
        // Native Safari support
        video.src = videoSrc;
        if (into > 0.02) video.addEventListener("loadedmetadata", () => { video.currentTime = into; }, { once: true });
      }
    };

    // The playlist is read first for its X-HLS-Actual-Start (this also starts the stream; a failed read or a start
    // not measured yet is tried again); hls.js then loads it again.
    fetchStreamStart(videoSrc, asked, { signal: aborter.signal }).then(({ start }) => {
      if (cancelled) return;
      setHlsStart({ src: videoSrc, start });
      attach(start);
      // While mounted, also when paused, the playlist is read once a minute so the server keeps the stream.
      stopKeepAlive = keepStreamAlive(videoSrc, ({ start: measured }) => {
        if (cancelled) return;
        setHlsStart((prev) => (prev && prev.src === videoSrc && prev.start !== measured ? { src: videoSrc, start: measured } : prev));
      });
    });

    return () => {
      cancelled = true;
      aborter.abort();
      stopKeepAlive?.();
      if (hls) {
        hls.destroy();
      }
    };
  }, [videoSrc, needsTranscode, urlStart, streamGeneration]);

  const fetchSubtitles = useCallback(() => {
    fetch(`/api/subtitles?id=${mediaId}`)
      .then((r) => r.json())
      .then((data) => {
        if (Array.isArray(data)) setState((s) => ({ ...s, subtitleTracks: data }));
      })
      .catch(console.error);
  }, [mediaId]);

  // Fetch subtitle and audio tracks
  useEffect(() => {
    fetchSubtitles();

    fetch(`/api/audio-tracks?id=${mediaId}`)
      .then((r) => r.json())
      .then((data: AudioTrack[]) => {
        if (Array.isArray(data)) {
          setState((s) => ({ ...s, audioTracks: data }));
        }
      })
      .catch(console.error);
  }, [mediaId]);

  const ignorePauseRef = useRef(false);
  const wasPlayingBeforeSeekRef = useRef(false);

  // ---- Video event bindings ----
  const bindVideoEvents = useCallback(() => {
    const v = videoRef.current;
    if (!v) return;

    // Apply saved volume preferences to the video element
    const savedVolume = parseFloat(localStorage.getItem("vidlock_volume") || "1");
    const savedMuted = localStorage.getItem("vidlock_muted") === "true";
    v.volume = savedVolume;
    v.muted = savedMuted;

    const applyPendingDirectSeek = () => {
      if (!needsTranscode && pendingDirectSeekTimeRef.current !== null) {
        const target = pendingDirectSeekTimeRef.current;
        if (v.duration && isFinite(v.duration)) {
          try {
            v.currentTime = Math.min(target, v.duration);
            pendingDirectSeekTimeRef.current = null;
          } catch {
            // Will retry on canplay
          }
        }
      }
    };

    // Each changes the state only when it changes something: a new state renders the whole player.
    const onPlay = () => setState((s) => (s.isPlaying ? s : { ...s, isPlaying: true }));
    const onPause = () => {
      if (!ignorePauseRef.current) {
        setState((s) => (s.isPlaying ? { ...s, isPlaying: false } : s));
      }
    };
    const onTimeUpdate = () => {
      // If we are transcoding, we add where the stream really starts to the native currentTime
      // so the progress bar represents the global time in the movie
      time.set({ currentTime: streamOffset + v.currentTime });
    };
    const onDurationChange = () => {
      applyPendingDirectSeek();
      // Only override duration if we don't have an exact one from the server
      if (!exactDuration && v.duration && isFinite(v.duration)) {
        setState((s) => (s.duration === v.duration ? s : { ...s, duration: v.duration }));
      }
    };
    const onWaiting = () => setState((s) => (s.isBuffering ? s : { ...s, isBuffering: true }));
    const onCanPlay = () => {
      applyPendingDirectSeek();
      setState((s) => (s.isBuffering ? { ...s, isBuffering: false } : s));
    };
    const onProgress = () => {
      if (v.buffered.length > 0) {
        const end = v.buffered.end(v.buffered.length - 1);
        time.set({ bufferedEnd: streamOffset + end });
      }
    };
    const onVolumeChange = () => {
      setState((s) => (s.volume === v.volume && s.isMuted === v.muted ? s : { ...s, volume: v.volume, isMuted: v.muted }));
    };
    const onError = () => {
      if (streamMode === "direct" && !isParty) {
        console.warn("[Player] Direct playback error on video element:", v.error);
        showStreamToastMessage("Direct playback unsupported. Switched to HLS transcode.");
        const currentPos = isFinite(v.currentTime) && v.currentTime > 0
          ? v.currentTime
          : time.get().currentTime;

        pendingDirectSeekTimeRef.current = null;
        setTranscodeStartTime(Math.floor(currentPos));
        setStreamMode("hls");
        time.set({ currentTime: currentPos, bufferedEnd: currentPos });
        setState((s) => ({ ...s, isBuffering: true }));
      }
    };

    v.addEventListener("play", onPlay);
    v.addEventListener("pause", onPause);
    v.addEventListener("timeupdate", onTimeUpdate);
    v.addEventListener("durationchange", onDurationChange);
    v.addEventListener("loadedmetadata", onDurationChange);
    v.addEventListener("waiting", onWaiting);
    v.addEventListener("canplay", onCanPlay);
    v.addEventListener("canplaythrough", onCanPlay);
    v.addEventListener("playing", onCanPlay);
    v.addEventListener("seeked", onCanPlay);
    v.addEventListener("progress", onProgress);
    v.addEventListener("volumechange", onVolumeChange);
    v.addEventListener("error", onError);

    return () => {
      v.removeEventListener("play", onPlay);
      v.removeEventListener("pause", onPause);
      v.removeEventListener("timeupdate", onTimeUpdate);
      v.removeEventListener("durationchange", onDurationChange);
      v.removeEventListener("loadedmetadata", onDurationChange);
      v.removeEventListener("waiting", onWaiting);
      v.removeEventListener("canplay", onCanPlay);
      v.removeEventListener("canplaythrough", onCanPlay);
      v.removeEventListener("playing", onCanPlay);
      v.removeEventListener("seeked", onCanPlay);
      v.removeEventListener("progress", onProgress);
      v.removeEventListener("volumechange", onVolumeChange);
      v.removeEventListener("error", onError);
    };
  // Not bound anew with every time update: an event that falls between is lost (seen: a pause never seen, under load).
  }, [exactDuration, isParty, needsTranscode, streamMode, streamOffset, showStreamToastMessage, time]);

  // ---- Controls auto-hide ----
  const resetControlsTimer = useCallback(() => {
    setState((s) => ({ ...s, showControls: true }));
    if (hideTimer.current) clearTimeout(hideTimer.current);
    hideTimer.current = setTimeout(() => {
      setState((s) => ({ ...s, showControls: false }));
    }, 3000);
  }, []);

  const forceHideControls = useCallback(() => {
    if (hideTimer.current) clearTimeout(hideTimer.current);
    setState((s) => ({ ...s, showControls: false }));
  }, []);

  // ---- Player actions ----
  const togglePlay = useCallback(() => {
    const v = videoRef.current;
    if (!v) return;
    v.paused ? v.play() : v.pause();
  }, []);

  const seek = useCallback((to: number) => {
    const v = videoRef.current;
    if (!v) return;
    const targetTime = Math.max(0, Math.min(to, state.duration || 0));
    
    if (needsTranscode) {
      // In HLS, check if target is within our current buffered ranges.
      // hls.js manages the native video buffer. If it's buffered, native seek works.
      // But because our HLS stream starts near transcodeStartTime and goes forward,
      // the native video element's time is relative to where that stream really starts.
      const relativeTarget = targetTime - streamOffset;
      
      let isBuffered = false;
      for (let i = 0; i < v.buffered.length; i++) {
        if (relativeTarget >= v.buffered.start(i) && relativeTarget <= v.buffered.end(i)) {
          isBuffered = true;
          break;
        }
      }

      // Allow a small forward seek (e.g. 10s) without restarting transcode if it's close to the buffered edge
      const distanceToEdge = v.buffered.length > 0 ? relativeTarget - v.buffered.end(v.buffered.length - 1) : 100;

      if (isBuffered || (relativeTarget > v.currentTime && distanceToEdge < 15)) {
        // Native seek within HLS buffer
        v.currentTime = relativeTarget;
      } else {
        // Full transcode seek
        const wasPlaying = !v.paused;
        wasPlayingBeforeSeekRef.current = wasPlaying;
        ignorePauseRef.current = true;
        setTranscodeStartTime(targetTime);
        time.set({ currentTime: targetTime, bufferedEnd: targetTime });
        setState(s => ({ ...s, isBuffering: true }));
        
        let bufferTimeout: ReturnType<typeof setTimeout>;
        
        const onPlaying = () => {
          clearTimeout(bufferTimeout);
          setState(s => ({ ...s, isBuffering: false }));
          ignorePauseRef.current = false;
          wasPlayingBeforeSeekRef.current = false;
          v.removeEventListener("playing", onPlaying);
        };

        v.addEventListener("playing", onPlaying);

        // Safety timeout — if MANIFEST_PARSED play() and onPlaying never fire
        bufferTimeout = setTimeout(() => {
          setState(s => ({ ...s, isBuffering: false }));
          ignorePauseRef.current = false;
          if (wasPlayingBeforeSeekRef.current) {
            wasPlayingBeforeSeekRef.current = false;
            // Last-resort play attempt
            const attemptPlay = () => {
              if (v.readyState >= 3) {
                v.play().catch(err =>
                  console.error('[Player] play() failed after timeout:', err)
                );
              } else {
                v.addEventListener('canplay', () => {
                  v.play().catch(err =>
                    console.error('[Player] play() failed after timeout+canplay:', err)
                  );
                }, { once: true });
              }
            };
            setTimeout(attemptPlay, 100);
          }
          v.removeEventListener("playing", onPlaying);
        }, 8000);
      }
    } else {
      v.currentTime = targetTime;
    }
  }, [needsTranscode, state.duration, streamOffset, time]);

  const skipBack = useCallback(() => {
    seek(time.get().currentTime - 10);
    setState((s) => ({ ...s, skipAnimation: "left" }));
    if (skipAnimTimer.current) clearTimeout(skipAnimTimer.current);
    skipAnimTimer.current = setTimeout(() => {
      setState((s) => ({ ...s, skipAnimation: null }));
    }, 600);
  }, [seek, time]);

  const skipForward = useCallback(() => {
    seek(time.get().currentTime + 10);
    setState((s) => ({ ...s, skipAnimation: "right" }));
    if (skipAnimTimer.current) clearTimeout(skipAnimTimer.current);
    skipAnimTimer.current = setTimeout(() => {
      setState((s) => ({ ...s, skipAnimation: null }));
    }, 600);
  }, [seek, time]);

  const setVolume = useCallback((vol: number) => {
    const v = videoRef.current;
    if (!v) return;
    const clamped = Math.max(0, Math.min(1, vol));
    v.volume = clamped;
    if (vol > 0 && v.muted) v.muted = false;
    localStorage.setItem("vidlock_volume", clamped.toString());
  }, []);

  const toggleMute = useCallback(() => {
    const v = videoRef.current;
    if (!v) return;
    v.muted = !v.muted;
    localStorage.setItem("vidlock_muted", v.muted.toString());
  }, []);

  const toggleFullscreen = useCallback(() => {
    const c = containerRef.current;
    if (!c) return;
    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => {});
      setState((s) => ({ ...s, isFullscreen: false }));
    } else {
      const root = (c.closest("[data-fullscreen-root]") as HTMLElement) || c;
      root.requestFullscreen().catch(() => {});
      setState((s) => ({ ...s, isFullscreen: true }));
    }
  }, []);

  const setActiveSubtitle = useCallback((index: number | null) => {
    setState((s) => ({ ...s, activeSubtitle: index }));
  }, []);

  const setActiveAudioTrack = useCallback((index: number) => {
    const v = videoRef.current;
    const currentTime = v?.currentTime || 0;
    const realTime = streamOffset + currentTime;
    // A new HLS stream starts at the position asked by itself; only a stream that starts where this one did keeps
    // the element time.
    const keepsElementTime = !(streamMode === "direct" && index > 0);

    if (streamMode === "direct" && index > 0) {
      showStreamToastMessage("Switched to HLS to support alternate audio track");
      setTranscodeStartTime(Math.floor(realTime));
      setStreamMode("hls");
    }

    setState((s) => ({ ...s, activeAudioTrack: index }));
    // After state update triggers source change, restore time
    setTimeout(() => {
      const v2 = videoRef.current;
      if (v2 && keepsElementTime) {
        const onLoaded = () => {
          v2.currentTime = currentTime;
          v2.play().catch(() => {});
          v2.removeEventListener("loadeddata", onLoaded);
        };
        v2.addEventListener("loadeddata", onLoaded);
      }
    }, 100);
  }, [streamOffset, streamMode, showStreamToastMessage]);

  const switchStreamMode = useCallback((targetMode: StreamMode) => {
    const v = videoRef.current;
    if (!v) return;

    const currentPos = streamOffset + (v.currentTime || 0);

    const wasPlaying = !v.paused;
    v.pause();
    ignorePauseRef.current = true;

    if (targetMode === "hls") {
      pendingDirectSeekTimeRef.current = null;
      wasPlayingBeforeSeekRef.current = wasPlaying;
      setTranscodeStartTime(Math.floor(currentPos));
      setStreamMode("hls");
      time.set({ currentTime: currentPos, bufferedEnd: currentPos });
      setState((s) => ({ ...s, isBuffering: true }));
      showStreamToastMessage("Switched to Direct Stream (Audio Transcode)");
    } else {
      setTranscodeStartTime(0);
      pendingDirectSeekTimeRef.current = currentPos;
      wasPlayingBeforeSeekRef.current = wasPlaying;

      const activeTrack = state.audioTracks.find((t) => t.index === state.activeAudioTrack) || state.audioTracks[0];
      const codec = activeTrack?.codec?.toLowerCase();
      const INCOMPATIBLE_BROWSER_AUDIO = ['eac3', 'ac3', 'dts', 'dts-hd', 'truehd'];
      const hasDolby = codec && INCOMPATIBLE_BROWSER_AUDIO.includes(codec);

      time.set({ currentTime: currentPos });
      if (state.activeAudioTrack > 0) {
        setState((s) => ({ ...s, activeAudioTrack: 0, isBuffering: true }));
        showStreamToastMessage(hasDolby ? `Direct Play (Warning: ${codec.toUpperCase()} may not play sound in browser)` : "Switched to Direct Play");
      } else {
        setState((s) => ({ ...s, isBuffering: true }));
        showStreamToastMessage(hasDolby ? `Direct Play (Warning: ${codec.toUpperCase()} may not play sound in browser)` : "Switched to Direct Play");
      }
      setStreamMode("direct");
    }

    setTimeout(() => {
      ignorePauseRef.current = false;
    }, 300);
  }, [streamOffset, state.activeAudioTrack, state.audioTracks, showStreamToastMessage, time]);

  const setCueText = useCallback((text: string) => {
    setState((s) => ({ ...s, currentCueText: text }));
  }, []);

  const setSubtitleSize = useCallback((size: "small" | "medium" | "large" | "extra-large") => {
    setState((s) => ({ ...s, subtitleSize: size }));
    if (typeof window !== "undefined") localStorage.setItem("vidlock_subtitle_size", size);
  }, []);

  const setSubtitleColor = useCallback((color: "white" | "yellow" | "cyan" | "green") => {
    setState((s) => ({ ...s, subtitleColor: color }));
    if (typeof window !== "undefined") localStorage.setItem("vidlock_subtitle_color", color);
  }, []);

  const setSubtitleBg = useCallback((bg: "box" | "shadow" | "none") => {
    setState((s) => ({ ...s, subtitleBg: bg }));
    if (typeof window !== "undefined") localStorage.setItem("vidlock_subtitle_bg", bg);
  }, []);

  const setSubtitleOffset = useCallback((offset: number | ((prev: number) => number)) => {
    setState((s) => ({ ...s, subtitleOffset: typeof offset === "function" ? offset(s.subtitleOffset) : offset }));
  }, []);

  // Fullscreen change listener
  useEffect(() => {
    const handler = () => {
      setState((s) => ({ ...s, isFullscreen: !!document.fullscreenElement }));
    };
    document.addEventListener("fullscreenchange", handler);
    return () => document.removeEventListener("fullscreenchange", handler);
  }, []);

  // Cleanup timers
  useEffect(() => {
    return () => {
      if (hideTimer.current) clearTimeout(hideTimer.current);
      if (skipAnimTimer.current) clearTimeout(skipAnimTimer.current);
    };
  }, []);

  return {
    videoRef,
    containerRef,
    state,
    time,
    videoSrc,
    needsTranscode,
    transcodeStartTime,
    streamOffset,
    streamStartKnown,
    bindVideoEvents,
    resetControlsTimer,
    togglePlay,
    seek,
    skipBack,
    skipForward,
    setVolume,
    toggleMute,
    toggleFullscreen,
    setActiveSubtitle,
    setActiveAudioTrack,
    setCueText,
    setSubtitleSize,
    setSubtitleColor,
    setSubtitleBg,
    setSubtitleOffset,
    showResumeToast,
    updateTranscodeStart: setTranscodeStartTime,
    forceHideControls,
    fetchSubtitles,
    streamMode,
    switchStreamMode,
    streamToast,
    setStreamToast,
  };
}
