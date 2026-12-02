// The controller's player on a real <video>. Framework-free; the element may come, go and be replaced at any time.
import type { PlayerAdapter } from './controller';
import { READY_BUFFER } from './protocol';

export interface VideoAdapterOptions {
  canChangeRate: boolean;
  /** ms */
  now?(): number;
  fetch?: typeof globalThis.fetch;
}

type Video = HTMLVideoElement & {
  webkitAudioDecodedByteCount?: number;
  webkitVideoDecodedByteCount?: number;
};

const STREAM = /^(?:[^?#]*\/)?api\/stream\?(?:[^#]*&)?id=(\d+)(?=[&#]|$)/;
const NEWS = ['loadstart', 'emptied', 'loadedmetadata', 'loadeddata', 'durationchange', 'canplay', 'canplaythrough', 'play', 'playing',
  'pause', 'waiting', 'stalled', 'suspend', 'abort', 'progress', 'seeking', 'seeked', 'ended', 'error', 'ratechange'];
const POLL = 250;
/** Not moving for this long (ms) without data is a stall. */
const STALL_AFTER = 400;
/** Moved (s). */
const PROGRESS = 0.01;
const END = 0.05;
/** Data starting this much (s) after the position, or after other data, is played all the same. */
const HOLE = 0.3;
/** Nothing loading and nothing new for this long (ms): it has all it wants. */
const IDLE_FOR = 250;
const IDLE = 1;
/** How long after a failure the film is asked for again (ms); the last one over and over. */
const RETRY_AFTER = [1000, 2000, 4000, 8000];
/** The server's word on whether the film can be had (ms). */
const ASK_LIMIT = 5000;
/** A film that broke on the way is given another try this often (ms). */
const BROKEN_EVERY = 60_000;
/** Without any sound decoded after playing this long (s), there will be none. */
const AUDIO_AFTER = 3;

export class VideoAdapter implements PlayerAdapter {
  readonly canChangeRate: boolean;
  private readonly now: () => number;
  private readonly fetch: typeof globalThis.fetch;
  private readonly listeners = new Set<() => void>();
  private disposed = false;

  private el: Video | null = null;
  /** Detached in this task: coming straight back, as in a re-render, it was never gone. */
  private away: Video | null = null;
  /** Counts elements; `told` is what the listeners last knew, 0 for none. */
  private element = 0;
  private told = 0;
  private hidden = false;
  private scheduled = false;
  private poll: ReturnType<typeof setInterval> | null = null;
  private said = '';
  /** Until idle has held. */
  private idleTimer: ReturnType<typeof setTimeout> | null = null;

  private expectsAudio = false;
  private userMuted: boolean | null = null;

  // What is known of the film in the element.
  private src: string | null = null;
  /** A seek asked for before there was metadata. */
  private wanted: number | null = null;
  private reachedEnd = false;
  private played = 0;
  /** The last progress, while it should be playing. */
  private moved: { position: number; at: number } | null = null;
  private waitingAt: number | null = null;
  /** When it last loaded or sought. */
  private busyAt = 0;
  private loads = 0;

  /** What has shown a picture here. If that cannot be opened any more, the way to it is gone, not the film. */
  private readonly seen = new Set<string>();
  /** A browser calls a film it could not get and one it cannot play the same: what the server says of it. */
  private answer: 'lost' | 'missing' | 'there' | null = null;
  private asking: AbortController | null = null;
  /** Unplayable although the file was there: asked again in a while, as the server may only have come and gone. */
  private askAgain: ReturnType<typeof setTimeout> | null = null;
  private brokenAt = -Infinity;
  private isBroken = false;
  private retries = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  /** The last thing the element was told, here or by somebody else. */
  private asked: 'play' | 'pause' | null = null;
  private readonly outsiders = new Set<(what: 'play' | 'pause') => void>();

  constructor(o: VideoAdapterOptions) {
    this.canChangeRate = o.canChangeRate;
    this.now = o.now ?? (() => performance.now());
    this.fetch = o.fetch ?? ((input, init) => globalThis.fetch(input, init));
  }

  /** Any time, any number of times. Another element is another player, whatever it shows. */
  attach(el: HTMLVideoElement | null): void {
    if (this.disposed || el === this.el) return;
    this.unbind();
    if (el && el === this.away) {
      this.away = null;
    } else if (el) {
      this.letGo();
      this.element++;
      this.asked = null;
      this.forget();
      this.busyAt = this.now();
      el.defaultPlaybackRate = el.playbackRate = 1; // loading goes back to the default
      for (const name of ['preservesPitch', 'webkitPreservesPitch', 'mozPreservesPitch']) {
        if (name in el) (el as unknown as Record<string, boolean>)[name] = true;
      }
      el.preload = 'auto';
    }
    if (el) this.bind(el);
    this.schedule();
  }

  dispose(): void {
    if (this.disposed) return;
    this.unbind();
    this.letGo();
    this.disposed = true;
    this.listeners.clear();
    this.outsiders.clear();
  }

  /** The film has sound, so silence means the browser cannot decode it. */
  setExpectsAudio(expects: boolean): void {
    if (expects === this.expectsAudio) return;
    this.expectsAudio = expects;
    this.schedule();
  }

  mediaId(): number {
    if (!this.el || this.hidden || this.el.srcObject) return 0;
    const m = STREAM.exec(this.el.getAttribute('src') ?? '');
    return m ? Number(m[1]) : 0;
  }

  position(): number {
    return this.el?.currentTime ?? 0;
  }

  paused(): boolean {
    return this.el?.paused ?? true;
  }

  duration(): number {
    return this.el?.duration ?? NaN;
  }

  loaded(): boolean {
    return this.el !== null && this.el.readyState >= 1 && this.el.duration !== Infinity && !this.failed();
  }

  seeking(): boolean {
    this.sample();
    return this.el !== null && (this.el.seeking || (this.wanted !== null && !this.el.error));
  }

  buffered(): number {
    const { el } = this;
    if (!el || this.seeking()) return 0;
    let ahead = 0;
    for (const [start, end] of this.ahead()) ahead += end - start;
    return this.isSettled() ? Math.max(ahead, READY_BUFFER) : ahead;
  }

  isBuffered(to: number): boolean {
    const { el } = this;
    if (!el || this.seeking()) return false;
    if (this.isSettled() && to >= el.currentTime && to <= el.currentTime + READY_BUFFER) return true;
    for (let i = 0; i < el.buffered.length; i++) {
      if (to >= el.buffered.start(i) - HOLE && to <= el.buffered.end(i)) return true;
    }
    return false;
  }

  /** Changes while anything loads, also where the ranges do not show it. */
  progress(): number {
    const { el } = this;
    let total = this.loads;
    for (let i = 0; el && i < el.buffered.length; i++) total += el.buffered.end(i) - el.buffered.start(i);
    return total;
  }

  stalled(): boolean {
    this.sample();
    const { el, moved } = this;
    if (!el || !moved) return false;
    return this.waitingAt !== null || (el.readyState < 3 && this.now() - moved.at >= STALL_AFTER);
  }

  ended(): boolean {
    this.sample();
    const { el } = this;
    if (!el) return false;
    return el.ended || (this.reachedEnd && !el.seeking && Number.isFinite(el.duration) && el.currentTime >= el.duration - END);
  }

  cannotPlay(): boolean {
    this.sample();
    const { el } = this;
    if (!el) return false;
    if (this.answer === 'there' || this.isBroken) return true;
    // A browser counting no picture either does not count at all.
    return this.expectsAudio && this.played >= AUDIO_AFTER && el.webkitAudioDecodedByteCount === 0 && el.webkitVideoDecodedByteCount !== 0;
  }

  /** The film cannot be had at the moment. It is asked for again by itself. */
  failed(): boolean {
    this.sample();
    switch (this.el?.error?.code) {
      case 2: return true;
      case 4: return (this.src !== null && this.seen.has(this.src)) || this.answer === 'lost' || this.answer === 'missing';
      default: return false;
    }
  }

  /** The server does not have it, as far as it says. */
  missing(): boolean {
    this.sample();
    return this.answer === 'missing';
  }

  play(): Promise<void> {
    this.asked = 'play';
    return this.el ? Promise.resolve(this.el.play()) : Promise.reject(Object.assign(new Error('no player'), { name: 'AbortError' }));
  }

  pause(): void {
    this.asked = 'pause';
    this.el?.pause();
  }

  seek(to: number): void {
    const { el } = this;
    if (!el) return;
    this.sample();
    this.reachedEnd = false;
    this.moved = this.waitingAt = null;
    el.currentTime = to;
    this.wanted = el.readyState === 0 && this.src !== null ? to : null;
  }

  setRate(r: number): void {
    if (this.el) this.el.playbackRate = r;
  }

  setMuted(m: boolean): void {
    const { el } = this;
    if (!el) return;
    if (m) {
      this.userMuted ??= el.muted;
      el.muted = true;
    } else this.unmute();
  }

  onChange(fn: () => void): () => void {
    const own = () => fn();
    this.listeners.add(own);
    return () => { this.listeners.delete(own); };
  }

  /** Somebody else has started or stopped the element: the browser's own controls, or the system. */
  onOutside(fn: (what: 'play' | 'pause') => void): () => void {
    this.outsiders.add(fn);
    return () => { this.outsiders.delete(fn); };
  }

  // ---- the element

  private bind(el: Video): void {
    this.el = el;
    for (const type of NEWS) el.addEventListener(type, this.onNews);
    el.addEventListener('timeupdate', this.look);
    this.sample();
    this.setPoll();
    this.waitForIdle();
    this.onFault();
  }

  private unbind(): void {
    const { el } = this;
    if (!el) return;
    this.stopRetry();
    this.stopAsking();
    for (const type of NEWS) el.removeEventListener(type, this.onNews);
    el.removeEventListener('timeupdate', this.look);
    this.unmute();
    this.el = null;
    this.away = el;
    this.setPoll();
    this.waitForIdle();
  }

  /** It is someone else's now. */
  private letGo(): void {
    if (this.away) this.away.playbackRate = 1;
    this.away = null;
  }

  private unmute(): void {
    if (this.el && this.userMuted !== null) this.el.muted = this.userMuted;
    this.userMuted = null;
  }

  /** A media event is the only moment some of this shows. */
  private readonly onNews = (e: Event): void => {
    if (e.type === 'emptied') this.forget(true);
    if (e.type === 'seeking' || e.type === 'seeked') this.moved = this.waitingAt = null;
    this.sample();
    if (e.type === 'progress') this.loads++;
    if (e.type === 'progress' || e.type === 'seeking') this.busyAt = this.now();
    const { el } = this;
    if (e.type === 'loadedmetadata' && el && this.wanted !== null) {
      const to = this.wanted;
      this.wanted = null;
      if (!el.seeking && Math.abs(el.currentTime - to) > PROGRESS) this.seek(to);
    }
    if (e.type === 'seeking') this.reachedEnd = false;
    if (e.type === 'ended' && el?.ended) this.reachedEnd = true;
    if (e.type === 'waiting' && this.moved) this.waitingAt = this.position();
    if (e.type === 'canplay') this.retries = 0;
    if (e.type === 'error') this.onFault();
    if (e.type === 'play' || e.type === 'pause') this.noteOutside(e.type);
    this.setPoll();
    this.waitForIdle();
    this.schedule();
  };

  /** Some changes come without an event. */
  private readonly look = (): void => {
    if (this.summary() !== this.said) this.schedule();
  };

  /** An event that the element's state does not bear out is of something that was undone since. */
  private noteOutside(what: 'play' | 'pause'): void {
    const { el } = this;
    if (!el || el.paused !== (what === 'pause') || el.ended || el.error || this.asked === what) return;
    this.asked = what;
    for (const fn of [...this.outsiders]) fn(what);
  }

  private onFault(): void {
    if (this.el?.error?.code === 4) this.ask();
    if (this.el?.error?.code === 3 && !this.isBroken) {
      this.isBroken = this.now() - this.brokenAt < BROKEN_EVERY;
      this.brokenAt = this.now();
      if (!this.isBroken) this.reload();
    }
    this.retryLater();
  }

  /** Whether it is the film that this browser cannot play, or only the way to it. */
  private ask(): void {
    const { el, src } = this;
    if (!el || src === null) return;
    if (this.answer === 'there') {
      this.askAgain ??= setTimeout(() => {
        this.askAgain = null;
        if (this.el?.error?.code === 4 && this.answer === 'there') this.question();
      }, BROKEN_EVERY);
      return;
    }
    this.question();
  }

  private question(): void {
    const { src } = this;
    if (src === null) return;
    this.stopAsking();
    const asking = (this.asking = new AbortController());
    const timer = setTimeout(() => asking.abort(), ASK_LIMIT);
    const answered = (status: number) => {
      clearTimeout(timer);
      if (this.asking === asking) this.onAnswer(status);
      asking.abort(); // the film itself is not wanted
    };
    this.fetch(src, { headers: { Range: 'bytes=0-0' }, cache: 'no-store', signal: asking.signal }).then((r) => answered(r.status), () => answered(0));
  }

  private stopAsking(): void {
    const { asking } = this;
    this.asking = null;
    asking?.abort();
    if (this.askAgain !== null) clearTimeout(this.askAgain);
    this.askAgain = null;
  }

  private onAnswer(status: number): void {
    this.asking = null;
    const isThere = status === 200 || status === 206;
    const isSeen = this.src !== null && this.seen.has(this.src);
    if (isThere) this.answer = isSeen ? null : 'there';
    else this.answer = status === 0 || status === 408 || status === 429 || status >= 500 ? 'lost' : 'missing';
    if (this.answer === 'there') { // but perhaps only just
      this.stopRetry();
      this.reload();
    } else {
      this.retryLater();
    }
    this.schedule();
  }

  private retryLater(): void {
    if (this.retryTimer !== null || !this.failed()) return;
    const wait = RETRY_AFTER[Math.min(this.retries++, RETRY_AFTER.length - 1)];
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (this.failed()) this.reload();
    }, wait);
  }

  private stopRetry(): void {
    if (this.retryTimer !== null) clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }

  private reload(): void {
    if (!this.el) return;
    const at = this.wanted ?? this.el.currentTime;
    this.el.load();
    this.wanted = at;
  }

  private setPoll(): void {
    const isOn = this.el !== null && !this.el.paused && !this.el.ended;
    if (isOn === (this.poll !== null)) return;
    if (this.poll !== null) clearInterval(this.poll);
    this.poll = isOn ? setInterval(this.look, POLL) : null;
  }

  private waitForIdle(): void {
    if (this.idleTimer !== null) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    if (this.el?.networkState !== IDLE || this.el.seeking) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      this.schedule();
    }, Math.max(0, this.busyAt + IDLE_FOR - this.now()));
  }

  private summary(): string {
    return [this.stalled(), this.ended(), this.cannotPlay()].join();
  }

  // ---- what the film did

  /** `same`: the same film loads again. */
  private forget(same = false): void {
    if (!same) {
      this.wanted = null;
      this.retries = 0;
      this.answer = null;
      this.brokenAt = -Infinity;
      this.isBroken = false;
      this.stopRetry();
      this.stopAsking();
    }
    this.reachedEnd = false;
    this.played = 0;
    this.moved = this.waitingAt = null;
  }

  private sample(): void {
    const { el } = this;
    if (!el) return;
    const src = el.getAttribute('src');
    if (src !== this.src) {
      this.src = src;
      this.forget();
    } else if (el.readyState === 0) this.forget(true);
    if (src !== null && el.readyState >= 2 && !el.error) {
      this.seen.add(src);
      this.answer = null;
    }
    if (el.seeking || el.networkState !== IDLE) this.busyAt = this.now();
    const position = el.currentTime;
    if (!el.seeking && (el.ended || (el.duration > 0 && position >= el.duration))) this.reachedEnd = true;
    if (el.paused || el.seeking || el.ended) {
      this.moved = this.waitingAt = null;
      return;
    }
    if (this.waitingAt !== null && Math.abs(position - this.waitingAt) > PROGRESS) this.waitingAt = null;
    if (this.moved && position > this.moved.position) { // further than time allows is a seek
      const most = ((this.now() - this.moved.at) / 1000) * Math.max(1, el.playbackRate) + PROGRESS;
      this.played += Math.min(most, position - this.moved.position);
    }
    if (position !== this.moved?.position) this.moved = { position, at: this.now() };
  }

  /** The pieces of data it will play from here without a stop. */
  private ahead(): [number, number][] {
    const ranges = this.el!.buffered;
    const pieces: [number, number][] = [];
    let at = this.el!.currentTime;
    for (let i = 0; i < ranges.length; i++) {
      const end = ranges.end(i);
      if (end <= at) continue;
      const start = Math.max(at, ranges.start(i));
      if (start > at + HOLE) break;
      pieces.push([start, end]);
      at = end;
    }
    return pieces;
  }

  /**
   * It has loaded all it wants from here. Chrome guesses the ranges of a file from its bytes: in MKV, or with a varying
   * bitrate, they are seconds off or missing. readyState 4 alone means a fraction of a second.
   */
  private isSettled(): boolean {
    this.sample();
    return this.el?.readyState === 4 && this.now() - this.busyAt >= IDLE_FOR;
  }

  // ---- telling

  private schedule(): void {
    if (this.scheduled) return;
    this.scheduled = true;
    void Promise.resolve().then(() => {
      this.scheduled = false;
      if (!this.disposed) this.tell();
    });
  }

  private tell(): void {
    this.letGo();
    const current = this.el ? this.element : 0;
    const isAnother = this.told !== 0 && current !== 0 && current !== this.told;
    this.told = current;
    if (isAnother) {
      this.hidden = true;
      this.fire();
      this.hidden = false;
    }
    this.said = this.summary();
    this.fire();
  }

  private fire(): void {
    for (const fn of [...this.listeners]) {
      try { fn(); } catch { /* the others hear it all the same */ }
    }
  }
}
