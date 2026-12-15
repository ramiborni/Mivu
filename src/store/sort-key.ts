import { randomBytes } from "node:crypto";

let last = 0;
let counter = 0;

/**
 * A key that orders records by when this process stored them, used where two records can share a timestamp (tests pin
 * the clock; a busy server stores several in one millisecond). SQLite's hidden rowid used to break those ties, and the
 * other databases have nothing like it. Later in this process always sorts later; across processes, ties within one
 * millisecond fall in an arbitrary but fixed order. It reads the real clock, never the injected one.
 */
export function nextSortKey() {
  const now = Math.max(Date.now(), last);
  counter = now === last ? counter + 1 : 0;
  last = now;
  return now.toString().padStart(15, "0") + counter.toString().padStart(6, "0") + randomBytes(3).toString("hex");
}
