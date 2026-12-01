"use client";

import { useSyncExternalStore } from "react";
import { getSession, type SessionState } from "@/lib/party/session";

/** What a page shows before it runs in a browser. */
const NOTHING: SessionState = {
  connection: "connecting", room: null, members: [], messages: [], requests: [], pending: false, ended: null, notice: null, timeline: null,
};

const subscribe = (fn: () => void) => getSession().subscribe(fn);
const current = () => getSession().getState();
const onServer = () => NOTHING;

/** The party of this page, as it is now. To do something in it: `getSession()`, in handlers and effects only. */
export function useWatchParty(): SessionState {
  return useSyncExternalStore(subscribe, current, onServer);
}

const NAME_KEY = "vidlock_party_name";

/** The name this tab last used. Storage may be forbidden. */
export function rememberedName(): string {
  try {
    return sessionStorage.getItem(NAME_KEY) ?? "";
  } catch {
    return "";
  }
}

export function rememberName(name: string): void {
  try {
    sessionStorage.setItem(NAME_KEY, name);
  } catch { /* it is asked for again */ }
}

const REASONS: Record<string, string> = {
  noRoom: "This watch party has ended.",
  replaced: "This watch party is open in another tab.",
  full: "This watch party is full.",
  busy: "Too fast. Please try again in a moment.",
  update: "VidLock was updated. Please reload this page.",
  offline: "The server cannot be reached. Please try again.",
  timeout: "The server cannot be reached. Please try again.",
  noMedia: "This title is not in the library any more.",
};

/** Why it did not work, for people. */
export function reasonOf(error: string | undefined): string {
  return REASONS[error ?? ""] ?? "That did not work. Please try again.";
}
