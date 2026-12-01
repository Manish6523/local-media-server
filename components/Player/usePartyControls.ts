"use client";

import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import type { Command } from "@/lib/party/protocol";
import type { VideoAdapter } from "@/lib/party/videoAdapter";
import type { PlayerState } from "./usePlayer";

/** In a party the controls say what the room is to do. Only the party's own controller touches the video. */
export interface WatchPartyMode {
  isHost: boolean;
  adapter: VideoAdapter;
  playing: boolean;
  onCommand(c: Command): void;
  onLeave(): void;
  memberCount?: number;
  unreadCount?: number;
  isChatOpen?: boolean;
  onToggleChat?: () => void;
}

const SKIP = 10;
/** A seek is carried out within this (ms): the longest lead and a round trip. */
const SEEK_SHOWN = 1500;
/** Closing the picture-in-picture window also pauses, and either may come first (ms). */
const PIP_CLOSING = 500;
const SAVE_INTERVAL = 5000;
const SAVE_FROM = 5;

export function usePartyControls(
  mode: WatchPartyMode | undefined,
  videoRef: RefObject<HTMLVideoElement | null>,
  mediaId: string,
  state: PlayerState,
) {
  const isParty = mode !== undefined;
  const isHost = mode?.isHost ?? false;
  const adapter = mode?.adapter;
  const { duration } = state;

  const latest = useRef(mode);
  /** Also right between two presses that nothing was rendered between. */
  const isPlaying = useRef(false);
  useEffect(() => {
    latest.current = mode;
    isPlaying.current = mode?.playing ?? false;
  });

  /** Where a seek will go, until it has. */
  const wanted = useRef<{ to: number; at: number } | null>(null);
  const [shownSeek, setShownSeek] = useState<number | null>(null);

  const isOnTheWay = useCallback(() => {
    const w = wanted.current;
    if (!w || !adapter) return false;
    const ahead = adapter.position() - w.to;
    const waited = performance.now() - w.at;
    return waited < SEEK_SHOWN && (ahead < -0.3 || ahead > waited / 1000);
  }, [adapter]);

  useEffect(() => {
    if (shownSeek === null || !adapter) return;
    const look = () => { if (!isOnTheWay()) setShownSeek(null); };
    const unsubscribe = adapter.onChange(look);
    const timer = setTimeout(() => setShownSeek(null), SEEK_SHOWN);
    return () => {
      unsubscribe();
      clearTimeout(timer);
    };
  }, [shownSeek, adapter, isOnTheWay]);

  const command = useCallback((type: "play" | "pause") => {
    const m = latest.current;
    if (!m?.isHost) return;
    isPlaying.current = type === "play";
    m.onCommand({ type });
  }, []);

  const toggle = useCallback(() => command(isPlaying.current ? "pause" : "play"), [command]);

  const seek = useCallback((time: number) => {
    const m = latest.current;
    if (!m?.isHost) return;
    const to = Math.max(0, duration > 0 ? Math.min(time, duration) : time);
    wanted.current = { to, at: performance.now() };
    setShownSeek(to);
    m.onCommand({ type: "seek", to });
  }, [duration]);

  /** From where the last seek goes, so that every press counts. */
  const skip = useCallback((by: number) => {
    const m = latest.current;
    if (m?.isHost) seek((isOnTheWay() ? wanted.current!.to : m.adapter.position()) + by);
  }, [seek, isOnTheWay]);

  const skipBack = useCallback(() => skip(-SKIP), [skip]);
  const skipForward = useCallback(() => skip(SKIP), [skip]);

  // Media keys. Without handlers the system would pause a guest's video by itself.
  useEffect(() => {
    if (!isParty || !("mediaSession" in navigator)) return;
    const handlers: [MediaSessionAction, MediaSessionActionHandler][] = [
      ["play", () => command("play")],
      ["pause", () => command("pause")],
      ["stop", () => command("pause")],
      ["seekto", (d) => { if (typeof d.seekTime === "number") seek(d.seekTime); }],
      ["seekbackward", (d) => skip(-(d.seekOffset || SKIP))],
      ["seekforward", (d) => skip(d.seekOffset || SKIP)],
    ];
    const set = (action: MediaSessionAction, handler: MediaSessionActionHandler | null) => {
      try { navigator.mediaSession.setActionHandler(action, handler); } catch { /* not every browser knows every key */ }
    };
    for (const [action, handler] of handlers) set(action, handler);
    return () => { for (const [action] of handlers) set(action, null); };
  }, [isParty, command, seek, skip]);

  useEffect(() => {
    if (!isParty || !("mediaSession" in navigator)) return;
    navigator.mediaSession.playbackState = mode?.playing ? "playing" : "paused";
    return () => { navigator.mediaSession.playbackState = "none"; };
  }, [isParty, mode?.playing]);

  // The picture-in-picture window has a button of its own, which some browsers apply to the video directly.
  useEffect(() => {
    if (!adapter) return;
    let closedAt = -Infinity;
    const onClose = () => { closedAt = performance.now(); };
    document.addEventListener("leavepictureinpicture", onClose, true);
    const unsubscribe = adapter.onOutside((what) => {
      const isInPip = videoRef.current !== null && document.pictureInPictureElement === videoRef.current;
      if (isInPip || performance.now() - closedAt < PIP_CLOSING) command(what);
    });
    return () => {
      document.removeEventListener("leavepictureinpicture", onClose, true);
      unsubscribe();
    };
  }, [adapter, videoRef, command]);

  const hasAudio = state.audioTracks.length > 0;
  useEffect(() => adapter?.setExpectsAudio(hasAudio), [adapter, hasAudio]);

  // One shared row per title: the host's.
  useEffect(() => {
    if (!isHost) return;
    const timer = setInterval(() => {
      const v = videoRef.current;
      if (!v || v.paused || v.currentTime < SAVE_FROM) return;
      fetch("/api/watch-progress", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: parseInt(mediaId, 10), currentTime: v.currentTime, duration: duration || v.duration || 1 }),
      }).catch(() => {});
    }, SAVE_INTERVAL);
    return () => clearInterval(timer);
  }, [isHost, videoRef, mediaId, duration]);

  return { toggle, seek, skipBack, skipForward, shownSeek };
}
