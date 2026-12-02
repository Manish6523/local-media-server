// What the play button shows between a press and the room's answer to it.

/** Presses not yet answered, oldest first, and the rev the room was at before the first of them. */
export interface Presses {
  readonly list: readonly boolean[];
  readonly rev: number;
}

export const NO_PRESSES: Presses = { list: [], rev: 0 };

type Heard = { rev: number; intent: boolean } | null;

/** `playing` is what was pressed, `rev` the timeline the page holds. */
export function press(p: Presses, playing: boolean, rev: number): Presses {
  return { list: [...p.list, playing], rev: p.list.length ? p.rev : rev };
}

/**
 * Each new rev answers at most the oldest press, and only one asking for what that rev does: so the answer to a first press
 * never confirms a later one with the same intent, and a rev that answers nothing pressed (the room starting after a wait) is passed over.
 */
export function answered(p: Presses, t: Heard): Presses {
  if (!t) return NO_PRESSES;
  if (!p.list.length || t.rev <= p.rev) return p;
  const list = p.list[0] === t.intent ? p.list.slice(1) : p.list;
  return { list, rev: t.rev };
}

export function shown(p: Presses, t: Heard): boolean {
  return p.list.length ? p.list[p.list.length - 1] : (t?.intent ?? false);
}
