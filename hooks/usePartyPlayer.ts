"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { SyncController } from "@/lib/party/controller";
import { DRIFT_CHECK_INTERVAL, REPORT_INTERVAL, type Command, type Timeline } from "@/lib/party/protocol";
import { getSession } from "@/lib/party/session";
import type { VideoAdapter } from "@/lib/party/videoAdapter";

/** Keeps the player in `adapter` with the party, and tells the server how it does. */
export function usePartyController(adapter: VideoAdapter): { blocked: boolean; cannotPlay: boolean; missing: boolean; unblock(): void } {
  const controller = useRef<SyncController | null>(null);
  const [blocked, setBlocked] = useState(false);
  const [cannotPlay, setCannotPlay] = useState(false);
  const [missing, setMissing] = useState(false);

  useEffect(() => {
    const session = getSession();
    // Sleep has to be noticed before the server's time is used, so a tick goes before whatever wakes the controller.
    const unTick = adapter.onChange(() => session.tick());
    const c = new SyncController({
      adapter,
      queue: session.queue,
      serverNow: () => session.serverNow(),
      mustPause: () => session.mustPause(),
      delayMs: () => 0,
      timers: {
        set: (fn, ms) => setTimeout(() => { session.tick(); fn(); }, ms),
        clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
      },
      mono: () => performance.now(),
    });
    controller.current = c;
    const report = () => {
      const r = c.report();
      setBlocked(r.blocked);
      setCannotPlay(r.cannotPlay);
      session.report({ ...r, hidden: document.hidden });
    };
    const unReport = c.onReportChange(report);
    const unMissing = adapter.onChange(() => setMissing(adapter.missing()));
    const unSession = session.subscribe(() => c.wake());
    const check = setInterval(() => { session.tick(); c.check(); }, DRIFT_CHECK_INTERVAL);
    const beat = setInterval(report, REPORT_INTERVAL);
    document.addEventListener("visibilitychange", report);
    c.wake();
    return () => {
      document.removeEventListener("visibilitychange", report);
      clearInterval(beat);
      clearInterval(check);
      unSession();
      unMissing();
      unReport();
      unTick();
      c.stop();
      controller.current = null;
    };
  }, [adapter]);

  const unblock = useCallback(() => controller.current?.unblock(), []);
  return { blocked, cannotPlay, missing, unblock };
}

/** How long a press shows before the room has answered it. */
const SHOW_PRESS = 1000;

/** What the play button shows: what the room is doing, or for a moment what was just pressed. And how to command the room. */
export function usePartyCommands(timeline: Timeline | null): { playing: boolean; onCommand(c: Command): void } {
  const [pressed, setPressed] = useState<{ playing: boolean; rev: number } | null>(null);

  useEffect(() => {
    if (!pressed) return;
    const session = getSession();
    const timer = setTimeout(() => setPressed(null), SHOW_PRESS);
    const unsubscribe = session.subscribe(() => {
      const t = session.getState().timeline;
      // Of two quick presses the answer to the first does not confirm the second.
      if (!t || (t.rev > pressed.rev && t.intent === pressed.playing)) setPressed(null);
    });
    return () => {
      clearTimeout(timer);
      unsubscribe();
    };
  }, [pressed]);

  const onCommand = useCallback((c: Command) => {
    const session = getSession();
    if (c.type === "play" || c.type === "pause") setPressed({ playing: c.type === "play", rev: session.getState().timeline?.rev ?? 0 });
    session.command(c);
  }, []);

  return { playing: pressed?.playing ?? timeline?.intent ?? false, onCommand };
}
