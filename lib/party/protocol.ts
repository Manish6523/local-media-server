// Wire types and constants for watch party. Times are ms, positions are seconds.
export const PROTOCOL = 2;

export const LEAD_MIN = 150;
export const LEAD_MAX = 1000;
export const BROADCAST_INTERVAL = 2000;
export const CLOCK_INITIAL_PINGS = 8;
export const CLOCK_PING_INTERVAL = 10_000;
export const CLOCK_SAMPLES = 16;
export const DRIFT_CHECK_INTERVAL = 250;
export const REPORT_INTERVAL = 1000;
export const GATHER_LIMIT = 5000;
export const LOAD_LIMIT = 15_000;
export const STALL_BUDGET = 10_000;
export const STALL_BUDGET_WINDOW = 60_000;
export const READY_BUFFER = 2;
export const READY_TOLERANCE = 0.15;
export const STALL_THRESHOLD = 1000;
export const CATCHING_UP_LIMIT = 60_000;
export const CATCHING_UP_MAX_EPISODES = 3;
export const CATCHING_UP_WINDOW = 5 * 60_000;
export const SILENT_AFTER = 3000;
export const OFFLINE_AFTER = 5000;
export const COAST_LIMIT = 10_000;
export const SEAT_RELEASE_AFTER = 30_000;
export const TOKEN_LIFETIME = 10 * 60_000;
export const HOST_RECLAIM_LIFETIME = 10 * 60_000;
export const ROOM_LIFETIME = 10 * 60_000;
export const EMPTY_PAUSE_AFTER = 30_000;
export const SCRUB_INTERVAL = 250;
export const PING_INTERVAL = 5000;
export const PING_TIMEOUT = 5000;
/** Bytes of one message. Everything said here, and the old voice offers, are a few kB. */
export const MESSAGE_MAX = 256 * 1024;
/** The device's own delay setting (ms): what it follows is shifted by this, for speakers that lag or lead. */
export const DELAY_MIN = -500;
export const DELAY_MAX = 500;
export const DELAY_STEP = 50;

/** `duration <= 0` means unknown. `intent` is what the room does when not waiting. `serverTime` is the send time. */
export interface Timeline {
  rev: number;
  mediaId: number;
  playing: boolean;
  intent: boolean;
  gathering: boolean;
  position: number;
  at: number;
  duration: number;
  serverTime: number;
}

export type Command =
  | { type: 'play' }
  | { type: 'pause' }
  | { type: 'seek'; to: number }
  | { type: 'continue' }
  | { type: 'waitForAll' }
  | { type: 'media'; mediaId: number };

export interface Report {
  rev: number;
  mediaId: number;
  position: number;
  buffered: number;
  stalled: boolean;
  loaded: boolean;
  hidden: boolean;
  blocked: boolean;
  ended: boolean;
  cannotPlay: boolean;
  rtt: number;
}

export type MemberStatus =
  | 'loading' | 'insync' | 'catchingUp' | 'reconnecting' | 'blocked' | 'hidden' | 'cannotPlay';

export interface PublicMember {
  id: string;
  name: string;
  isHost: boolean;
  home: boolean;
  status: MemberStatus;
  waitingFor: boolean;
  socketId: string | null;
}

/** A mono gap between timer ticks over this: the session re-pings (without reset). Not used by suspicious(). */
export const CLOCK_MONO_GAP = 2000;
/** Wall time advancing this much more than mono means mono stopped (sleep). */
export const CLOCK_WALL_EXTRA = 1000;
/** A broadcast ahead of the estimate by more than this contradicts it. */
export const CLOCK_CONTRADICTION = 300;
