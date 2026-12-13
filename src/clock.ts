/**
 * The one clock behind every time-based decision: job leases, schedule due times, pending-action expiry and the
 * duplicate window. Production reads the system time; tests install a manual clock and advance it instantly.
 */
export type Clock = { now(): number };

export const systemClock: Clock = { now: () => Date.now() };

let current: Clock = systemClock;

/** The installed clock. Read it at the moment of the decision; never cache its value. */
export const clock: Clock = { now: () => current.now() };

/** Installs `next` until the returned function restores the previous clock. */
export function useClock(next: Clock): () => void {
  const previous = current;
  current = next;
  return () => { current = previous; };
}

export type ManualClock = Clock & { advance(ms: number): void; set(ms: number): void };

/** A clock that only moves when told to. */
export function manualClock(start: number): ManualClock {
  let time = start;
  return { now: () => time, advance: (ms) => { time += ms; }, set: (ms) => { time = ms; } };
}
