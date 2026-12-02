"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { SyncController } from "@/lib/party/controller";
import { readDelay, writeDelay } from "@/lib/party/delay";
import { NO_PRESSES, answered, press, shown, type Presses } from "@/lib/party/presses";
import { DRIFT_CHECK_INTERVAL, REPORT_INTERVAL, type Command, type Timeline } from "@/lib/party/protocol";
import { getSession } from "@/lib/party/session";
import type { VideoAdapter } from "@/lib/party/videoAdapter";

const storage = () => {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
};

export interface PartyController {
  blocked: boolean;
  cannotPlay: boolean;
  missing: boolean;
  unblock(): void;
  /** This device's delay setting (ms), kept in the browser. */
  delayMs: number;
  setDelay(ms: number): void;
}

/** Keeps the player in `adapter` with the party, and tells the server how it does. */
export function usePartyController(adapter: VideoAdapter): PartyController {
  const controller = useRef<SyncController | null>(null);
  // Nothing of it is shown before the page runs in a browser.
  const [delayMs, setDelayMs] = useState(() => (typeof window === "undefined" ? 0 : readDelay(storage())));
  /** Read by the controller at each step: a change applies without starting anything anew. */
  const delay = useRef(delayMs);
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
      delayMs: () => delay.current,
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
  const setDelay = useCallback((ms: number) => {
    const value = writeDelay(storage(), ms);
    delay.current = value;
    setDelayMs(value);
    controller.current?.wake();
  }, []);
  return { blocked, cannotPlay, missing, unblock, delayMs, setDelay };
}

/** How long a press shows before the room has answered it. */
const SHOW_PRESS = 1000;

/** What the play button shows: what the room is doing, or for a moment what was just pressed. And how to command the room. */
export function usePartyCommands(timeline: Timeline | null): { playing: boolean; onCommand(c: Command): void } {
  const [presses, setPresses] = useState<Presses>(NO_PRESSES);

  useEffect(() => {
    if (!presses.list.length) return;
    const session = getSession();
    const timer = setTimeout(() => setPresses(NO_PRESSES), SHOW_PRESS);
    const hear = () => {
      const t = session.getState().timeline; // read now: an updater may run later
      setPresses((p) => answered(p, t));
    };
    const unsubscribe = session.subscribe(hear);
    hear(); // what came between the press and now
    return () => {
      clearTimeout(timer);
      unsubscribe();
    };
  }, [presses]);

  const onCommand = useCallback((c: Command) => {
    const session = getSession();
    if (c.type === "play" || c.type === "pause") {
      const rev = session.getState().timeline?.rev ?? 0;
      setPresses((p) => press(p, c.type === "play", rev));
    }
    session.command(c);
  }, []);

  return { playing: shown(presses, timeline), onCommand };
}
