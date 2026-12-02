// The device's delay setting, kept in the browser.
import { DELAY_MAX, DELAY_MIN, DELAY_STEP } from './protocol';

export const DELAY_KEY = 'vidlock_party_delay';

/** Within the range, on a step. Anything that is not a number is 0. */
export function clampDelay(ms: number): number {
  if (!Number.isFinite(ms)) return 0;
  const stepped = Math.round(ms / DELAY_STEP) * DELAY_STEP;
  return Math.max(DELAY_MIN, Math.min(DELAY_MAX, stepped)) || 0;
}

/** Storage may be missing or forbidden: then 0. */
export function readDelay(storage: Pick<Storage, 'getItem'> | null): number {
  try {
    const raw = storage?.getItem(DELAY_KEY);
    return raw === null || raw === undefined || raw.trim() === '' ? 0 : clampDelay(Number(raw));
  } catch {
    return 0;
  }
}

/** What is kept, which is also used when it cannot be kept. */
export function writeDelay(storage: Pick<Storage, 'setItem'> | null, ms: number): number {
  const value = clampDelay(ms);
  try {
    storage?.setItem(DELAY_KEY, String(value));
  } catch { /* used for this page only */ }
  return value;
}
