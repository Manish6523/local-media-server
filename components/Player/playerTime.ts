"use client";

import { useCallback, useSyncExternalStore } from "react";

export interface PlayerTime {
  /** Movie time (s). */
  currentTime: number;
  /** End of what is loaded, movie time (s). */
  bufferedEnd: number;
}

/**
 * Time and loaded range of a player, outside React state: they change several times a second, and only what shows them
 * subscribes, so the player itself is not rendered anew for each.
 */
export class PlayerTimeStore {
  private value: PlayerTime;
  private readonly listeners = new Set<() => void>();

  constructor(currentTime = 0) {
    this.value = { currentTime, bufferedEnd: 0 };
  }

  get = (): PlayerTime => this.value;

  set(change: Partial<PlayerTime>): void {
    const next = { ...this.value, ...change };
    if (next.currentTime === this.value.currentTime && next.bufferedEnd === this.value.bufferedEnd) return;
    this.value = next;
    for (const fn of this.listeners) fn();
  }

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  };
}

/** A part of the time; renders only when that part changes. */
export function usePlayerTime<T>(store: PlayerTimeStore, select: (t: PlayerTime) => T): T {
  const snapshot = useCallback(() => select(store.get()), [store, select]);
  return useSyncExternalStore(store.subscribe, snapshot, snapshot);
}
