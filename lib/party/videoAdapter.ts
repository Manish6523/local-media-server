// The controller's player on a real <video>. Framework-free; the element may come, go and be replaced at any time.
import type { PlayerAdapter } from './controller';
import { READY_BUFFER } from './protocol';

export interface VideoAdapterOptions {
  canChangeRate: boolean;
  /** ms */
  now?(): number;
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
/** Data starting this much after the position is played all the same. */
const RANGE_START = 0.1;
/** Without any sound decoded after playing this long (s), there will be none. */
const AUDIO_AFTER = 3;

export class VideoAdapter implements PlayerAdapter {
  readonly canChangeRate: boolean;
  private readonly now: () => number;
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

  constructor(o: VideoAdapterOptions) {
    this.canChangeRate = o.canChangeRate;
    this.now = o.now ?? (() => performance.now());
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
      this.forget();
      el.playbackRate = 1;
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
    return this.el !== null && this.el.readyState >= 1 && this.el.duration !== Infinity;
  }

  seeking(): boolean {
    this.sample();
    return this.el !== null && (this.el.seeking || (this.wanted !== null && !this.el.error));
  }

  buffered(): number {
    const { el } = this;
    if (!el || this.seeking()) return 0;
    const end = this.rangeEnd(el.currentTime);
    const ahead = end === null ? 0 : Math.max(0, end - el.currentTime);
    // Chrome guesses the ranges of a file from its bytes: with a varying bitrate, or in MKV, they are seconds off or missing.
    return el.readyState === 4 ? Math.max(ahead, READY_BUFFER) : ahead;
  }

  isBuffered(to: number): boolean {
    return this.rangeEnd(to) !== null;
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
    if (el.error && (el.error.code === 3 || el.error.code === 4)) return true;
    // A browser counting no picture either does not count at all.
    return this.expectsAudio && this.played >= AUDIO_AFTER && el.webkitAudioDecodedByteCount === 0 && el.webkitVideoDecodedByteCount !== 0;
  }

  play(): Promise<void> {
    return this.el ? Promise.resolve(this.el.play()) : Promise.reject(Object.assign(new Error('no player'), { name: 'AbortError' }));
  }

  pause(): void {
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

  // ---- the element

  private bind(el: Video): void {
    this.el = el;
    for (const type of NEWS) el.addEventListener(type, this.onNews);
    el.addEventListener('timeupdate', this.look);
    this.sample();
    this.setPoll();
  }

  private unbind(): void {
    const { el } = this;
    if (!el) return;
    for (const type of NEWS) el.removeEventListener(type, this.onNews);
    el.removeEventListener('timeupdate', this.look);
    this.unmute();
    this.el = null;
    this.away = el;
    this.setPoll();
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
    this.sample();
    const { el } = this;
    if (e.type === 'loadedmetadata' && el && this.wanted !== null) {
      const to = this.wanted;
      this.wanted = null;
      if (!el.seeking && Math.abs(el.currentTime - to) > PROGRESS) this.seek(to);
    }
    if (e.type === 'seeking') this.reachedEnd = false;
    if (e.type === 'seeking' || e.type === 'seeked') this.moved = this.waitingAt = null;
    if (e.type === 'ended' && el?.ended) this.reachedEnd = true;
    if (e.type === 'waiting' && this.moved) this.waitingAt = this.position();
    this.setPoll();
    this.schedule();
  };

  /** Some changes come without an event. */
  private readonly look = (): void => {
    if (this.summary() !== this.said) this.schedule();
  };

  private setPoll(): void {
    const isOn = this.el !== null && !this.el.paused && !this.el.ended;
    if (isOn === (this.poll !== null)) return;
    if (this.poll !== null) clearInterval(this.poll);
    this.poll = isOn ? setInterval(this.look, POLL) : null;
  }

  private summary(): string {
    return [this.stalled(), this.ended(), this.cannotPlay()].join();
  }

  // ---- what the film did

  /** `same`: the same film loads again. */
  private forget(same = false): void {
    if (!same) this.wanted = null;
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
    const position = el.currentTime;
    if (!el.seeking && (el.ended || (el.duration > 0 && position >= el.duration))) this.reachedEnd = true;
    if (el.paused || el.seeking || el.ended) {
      this.moved = this.waitingAt = null;
      return;
    }
    if (this.waitingAt !== null && Math.abs(position - this.waitingAt) > PROGRESS) this.waitingAt = null;
    if (this.moved && position > this.moved.position) this.played += position - this.moved.position;
    if (position !== this.moved?.position) this.moved = { position, at: this.now() };
  }

  private rangeEnd(at: number): number | null {
    const { el } = this;
    if (!el || this.seeking()) return null;
    const ranges = el.buffered;
    for (let i = 0; i < ranges.length; i++) {
      if (at >= ranges.start(i) - RANGE_START && at <= ranges.end(i)) return ranges.end(i);
    }
    return null;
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
