// A room with a fake clock and collected emits. `advance` ticks every 250 ms, as the server does, every `tick` ms,
// or only when the room asks for it.
import { PartyRoom } from '../../lib/party/room';
import { positionAt } from '../../lib/party/timeline';
import type { Command, PublicMember, Report, Timeline } from '../../lib/party/protocol';

export const TICK = 250;
export const START = 1_000_000;
export const WAITING_TEXT = 'Waiting for the host';

export interface Emit { at: number; to: string; event: string; data: unknown; json: string }
export interface Seat { id: string; token: string; socket: string }

export interface WorldOptions { mediaId?: number; startPosition?: number; duration?: number; tick?: number | 'marks' }

export function world(o: WorldOptions = {}) {
  const mediaId = o.mediaId ?? 7;
  let now = START;
  const marks = o.tick === 'marks';
  const tick = o.tick === 'marks' ? Infinity : o.tick ?? TICK;
  let nextTick = START + tick;
  let tokens = 0;
  let sockets = 0;
  let commands = 0;
  const emits: Emit[] = [];
  const said = new Map<string, Partial<Report>>();
  const durations = new Map<number, number>([[mediaId, o.duration ?? 1000]]);
  const room = new PartyRoom('ABCD', mediaId, o.startPosition ?? 0, {
    now: () => now,
    randomToken: () => `secret-token-${++tokens}`,
    durationOf: (id) => durations.get(id) ?? 0,
    emit: (to, event, data) => { emits.push({ at: now, to, event, data, json: JSON.stringify(data) }); },
  });

  const w = {
    room, emits, durations,
    now: () => now,
    /** Moves time with its ticks, so a tick falls exactly on every multiple. */
    advance(ms: number) {
      const end = now + ms;
      for (let at = marks ? room.nextMark() : null; at !== null && at <= end; at = room.nextMark()) {
        now = Math.max(now, at);
        room.tick();
        const next = room.nextMark();
        if (next !== null && next <= now) throw new Error(`a timer would spin: ${next} at ${now}`);
      }
      while (nextTick <= end) {
        now = nextTick;
        nextTick += tick;
        room.tick();
      }
      now = end;
    },
    /** Moves time without ticks; the next tick comes late, then on schedule again. */
    skip(ms: number) {
      now += ms;
      if (nextTick < now) nextTick = now;
    },
    join(name: string, home = true, socket = `s${++sockets}`): Seat {
      const { memberId, token } = room.addMember(name, socket, home);
      return { id: memberId, token, socket };
    },
    drop(...seats: Seat[]) { for (const s of seats) room.disconnect(s.socket); },
    /** Resumes on a new socket and remembers it. */
    back(s: Seat) {
      s.socket = `s${++sockets}`;
      return room.resume(s.token, s.socket);
    },
    cmd(who: Seat, c: Command, id = `c${++commands}`) { return room.command(who.id, id, c); },
    report(who: Seat, r: Partial<Report> = {}) {
      const t = w.latest();
      said.set(who.id, r);
      room.report(who.id, {
        rev: t.rev, mediaId: t.mediaId, position: positionAt(t, now), buffered: 10, stalled: false, loaded: true,
        hidden: false, blocked: false, ended: false, cannotPlay: false, rtt: 20, ...r,
      });
    },
    /** Each is at the target with everything it needs. */
    ready(...seats: Seat[]) { for (const s of seats) w.report(s); },
    /** Each is ready again, hidden or not as it last said, with a short round trip so that a block cannot change the lead. */
    readyAgain(seats: Seat[]) { for (const s of seats) w.report(s, { ...said.get(s.id), rtt: 20 }); },
    /**
     * Time passes in ticks while members report every second, first at once. A `null` says nothing, a function
     * is asked at each report. They stay in step with the ticks, so a step never blocks the server.
     */
    live(ms: number, players: [Seat, Partial<Report> | null | (() => Partial<Report> | null)][]) {
      for (let t = 0; t < ms; t += TICK) {
        if (t % 1000 === 0) {
          for (const [s, r] of players) {
            const now = typeof r === 'function' ? r() : r;
            if (now) w.report(s, now);
          }
        }
        w.advance(Math.min(TICK, ms - t));
      }
    },
    timelines(): Timeline[] { return room.snapshot('').timelines; },
    latest(): Timeline { const l = w.timelines(); return l[l.length - 1]; },
    position(): number { return positionAt(w.latest(), now); },
    members(): PublicMember[] { return room.snapshot('').members; },
    member(who: Seat) { return w.members().find((m) => m.id === who.id); },
    hosts(): string[] { return w.members().filter((m) => m.isHost).map((m) => m.id); },
    isHost(who: Seat) { return room.snapshot(who.id).isHost; },
    sent(event: string): Emit[] { return emits.filter((e) => e.event === event); },
    /** Texts shown to this member, or to everyone. */
    systems(who?: Seat): string[] {
      return w.sent('system').filter((e) => e.to === 'all' || e.to === who?.id)
        .map((e) => (e.data as { text: string }).text);
    },
    clear() { emits.length = 0; },
  };
  return w;
}

/** A started party: one home host, and guests by name; `home: false` names an internet member. */
export function party(o: WorldOptions & { guests?: { name: string; home?: boolean }[] } = {}) {
  const w = world(o);
  const host = w.join('Host');
  const guests = (o.guests ?? [{ name: 'Guest' }]).map((g) => w.join(g.name, g.home ?? true));
  for (const s of [host, ...guests]) w.report(s);
  w.room.start(host.id);
  for (const s of [host, ...guests]) w.report(s);
  w.advance(1000);
  for (const s of [host, ...guests]) w.report(s);
  w.clear();
  return { w, host, guests, guest: guests[0] };
}
