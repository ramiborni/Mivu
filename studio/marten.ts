// A small easter egg: click the Mivu mark ten times within a few seconds and the marten pounces onto the pointer
// and becomes the cursor; click its empty spot to send it home. Mouse only, nothing stored, a reload resets it.
// The state and maths below are plain functions (tested in tests/studio-marten.test.ts); `martenPoke` drives the DOM.

export const WINDOW_MS = 4000;
export const POKES = 10;
export const POUNCE_PX = 90;
/** The nose inside the 34px sprite, relative to its centre, when facing right. */
export const NOSE: readonly [number, number] = [15.3, -7.8];

type Mode = "logo" | "armed" | "flying" | "cursor";
type Flight = { dir: "out" | "home"; t0: number; from: [number, number]; tx?: number; ty?: number; dur?: number; face?: number };
export type Place = { x: number; y: number; rot: number; sx: number; sy: number; opacity: number };
export type Frame = {
  logo: { sx: number; sy: number; hidden: boolean };
  sprite: Place | null;
  ghosts: (Place | null)[];
  cursor: boolean;
  empty: boolean;
  active: boolean;
};

export function createMarten(reduce: boolean) {
  return {
    reduce, mode: "logo" as Mode, pokes: [] as number[], squishAt: -1, armedAt: 0, flight: null as Flight | null,
    mx: -100, my: -100, px: undefined as number | undefined, py: undefined as number | undefined, inside: true, overText: false,
    last: 0, vx: 0, vy: 0, face: 1, faceS: 1, lean: 0, land: -1, hist: [] as number[][], pendingHome: null as [number, number] | null,
  };
}
export type Marten = ReturnType<typeof createMarten>;

const clamp = (v: number, a: number, b: number) => Math.max(a, Math.min(b, v));
const lerp = (a: number, b: number, k: number) => a + (b - a) * k;
const easeIO = (s: number) => (s < 0.5 ? 4 * s * s * s : 1 - Math.pow(-2 * s + 2, 3) / 2);

export function recentPokes(pokes: number[], t: number) {
  return pokes.filter((p) => t - p < WINDOW_MS).length;
}

/** Where the sprite's centre goes so that its nose sits exactly on the pointer. */
export function spriteCentre(x: number, y: number, face: number): [number, number] {
  return [round(x - NOSE[0] * face), round(y - NOSE[1])];
}
const round = (v: number) => Math.round(v * 1000) / 1000;

/** A click on the mark (or on its empty ring while the marten is the cursor). */
export function poke(s: Marten, t: number) {
  if (s.mode === "cursor") { startFlight(s, "home", t); return; }
  if (s.mode !== "logo") return;
  s.pokes = s.pokes.filter((p) => t - p < WINDOW_MS);
  s.pokes.push(t);
  s.squishAt = t;
  if (s.pokes.length >= POKES) {
    s.pokes = [];
    if (s.reduce) finish(s, "out", t);
    else { s.mode = "armed"; s.armedAt = t; }
  }
}

export function pointer(s: Marten, x: number, y: number, overText: boolean, inside: boolean) {
  s.mx = x; s.my = y; s.overText = overText; s.inside = inside;
}

function startFlight(s: Marten, dir: "out" | "home", t: number, home?: [number, number]) {
  if (s.reduce) { finish(s, dir, t); return; }
  const from = dir === "out" ? home! : spriteCentre(s.mx, s.my, s.faceS);
  s.flight = { dir, t0: t, from };
  s.mode = "flying";
}

function finish(s: Marten, dir: "out" | "home", t: number) {
  s.flight = null; s.hist = [];
  if (dir === "out") { s.mode = "cursor"; s.land = t; s.face = 1; s.faceS = s.faceS || 1; s.px = undefined; s.py = undefined; }
  else { s.mode = "logo"; s.squishAt = s.reduce ? -1 : t; }
}

/** Advances the marten to time `t`; `home` is the centre of the mark it lives in. */
export function step(s: Marten, t: number, home: [number, number]): Frame {
  const dt = Math.max(1, t - s.last); s.last = t;
  const frame: Frame = { logo: { sx: 1, sy: 1, hidden: false }, sprite: null, ghosts: [null, null, null], cursor: false, empty: false, active: false };

  if (s.mode === "armed" && Math.hypot(s.mx - home[0], s.my - home[1]) > POUNCE_PX) startFlight(s, "out", t, home);

  if (!s.reduce && (s.mode === "logo" || s.mode === "armed" || s.flight?.dir === "out")) {
    const charge = recentPokes(s.pokes, t) / POKES;
    const sq = s.squishAt >= 0 && t - s.squishAt < 220 ? Math.sin((Math.PI * (t - s.squishAt)) / 220) : 0;
    let cx = 1 + 0.06 * charge + 0.12 * sq, cy = 1 - 0.14 * charge - 0.16 * sq;
    if (s.mode === "armed") { const k = clamp((t - s.armedAt) / 250, 0, 1); cx = lerp(1, 1.1, k) + 0.015 * Math.sin(t / 28); cy = lerp(1, 0.8, k); }
    if (s.flight) { const c = clamp((t - s.flight.t0) / 130, 0, 1); cx = lerp(1.06, 1.16, c); cy = lerp(0.86, 0.72, c); }
    frame.logo.sx = cx; frame.logo.sy = cy;
  }

  if (s.mode === "flying" && s.flight) {
    const f = s.flight, e = t - f.t0, crouch = f.dir === "out" ? 130 : 60;
    frame.empty = f.dir === "out" ? e >= crouch : true;
    frame.logo.hidden = frame.empty;
    if (e >= crouch) {
      const target = f.dir === "out" ? spriteCentre(s.mx, s.my, 1) : home;
      f.tx = f.tx === undefined ? target[0] : lerp(f.tx, target[0], 0.25);
      f.ty = f.ty === undefined ? target[1] : lerp(f.ty, target[1], 0.25);
      const dist = Math.hypot(f.tx - f.from[0], f.ty - f.from[1]);
      f.dur = f.dur || clamp(380 + dist * 0.55, 480, 820);
      const u = clamp((e - crouch) / f.dur, 0, 1), p = easeIO(u);
      const h = clamp(dist * 0.42, 70, 230);
      const cx = (f.from[0] + f.tx) / 2, cy = Math.min(f.from[1], f.ty) - h;
      const bx = (q: number) => (1 - q) * (1 - q) * f.from[0] + 2 * (1 - q) * q * cx + q * q * f.tx!;
      const by = (q: number) => (1 - q) * (1 - q) * f.from[1] + 2 * (1 - q) * q * cy + q * q * f.ty!;
      const x = bx(p), y = by(p);
      const dx = bx(Math.min(1, p + 0.02)) - bx(Math.max(0, p - 0.02)), dy = by(Math.min(1, p + 0.02)) - by(Math.max(0, p - 0.02));
      const face = f.face || (f.face = f.tx >= f.from[0] ? 1 : -1);
      let ang = face > 0 ? Math.atan2(dy, dx) : Math.atan2(-dy, -dx);
      ang = clamp((ang * 180) / Math.PI, -70, 70) * Math.sin(Math.PI * Math.min(1, u * 1.15));
      const air = Math.sin(Math.PI * u), size = lerp(30 / 34, 1, u);
      frame.sprite = { x, y, rot: ang, sx: face * size * (1 + 0.16 * air), sy: size * (1 - 0.08 * air), opacity: 1 };
      s.hist.unshift([x, y, ang, face * size, size]); s.hist.length = Math.min(s.hist.length, 12);
      frame.ghosts = frame.ghosts.map((_, i) => {
        const g = s.hist[(i + 1) * 3];
        return g ? { x: g[0], y: g[1], rot: g[2], sx: g[3], sy: g[4], opacity: (0.22 - i * 0.06) * air } : null;
      });
      if (u >= 1) {
        s.face = face; s.faceS = face;
        finish(s, f.dir, t);
        if ((s.mode as Mode) === "logo") { frame.empty = false; frame.logo.hidden = false; frame.sprite = null; frame.ghosts = [null, null, null]; }
      }
    }
  }

  if (s.mode === "cursor") {
    const vx = ((s.mx - (s.px ?? s.mx)) / dt) * 16, vy = ((s.my - (s.py ?? s.my)) / dt) * 16;
    s.px = s.mx; s.py = s.my;
    s.vx = lerp(s.vx, vx, 0.18); s.vy = lerp(s.vy, vy, 0.18);
    if (Math.abs(s.vx) > 2.5) s.face = Math.sign(s.vx);
    s.faceS = s.reduce ? s.face : lerp(s.faceS, s.face, 0.22);
    s.lean = s.reduce ? 0 : lerp(s.lean, clamp(s.vx * 1.1, -16, 16) + clamp(s.vy * 0.5, -8, 8) * s.face, 0.16);
    let sx = 1, sy = 1;
    if (s.land >= 0 && !s.reduce) { const k = (t - s.land) / 1000; const w = Math.exp(-7 * k) * Math.cos(16 * k); sx = 1 + 0.22 * w; sy = 1 - 0.22 * w; }
    const [x, y] = spriteCentre(s.mx, s.my, s.faceS);
    frame.sprite = { x, y, rot: s.lean, sx: s.faceS * sx, sy, opacity: s.inside && !s.overText ? 1 : 0 };
    frame.cursor = true; frame.empty = true; frame.logo.hidden = true;
  }

  frame.active = s.mode !== "logo" || (!s.reduce && recentPokes(s.pokes, t) > 0) || (!s.reduce && s.squishAt >= 0 && t - s.squishAt < 220);
  return frame;
}

// ---- DOM ----

const TEXT = "input, textarea, [contenteditable]:not([contenteditable='false'])";
let state: Marten | null = null;
let slot: HTMLElement | null = null;
let sprite: HTMLElement | null = null;
let ghosts: HTMLElement[] = [];
let raf = 0;

const makeSprite = () => {
  const el = document.createElement("span");
  el.className = "marten-sprite";
  el.setAttribute("aria-hidden", "true");
  el.style.opacity = "0";
  document.body.append(el);
  return el;
};
const place = (el: HTMLElement, p: Place | null) => {
  if (!p) { el.style.opacity = "0"; return; }
  el.style.transform = `translate(${p.x - 17}px, ${p.y - 17}px) rotate(${p.rot}deg) scale(${p.sx}, ${p.sy})`;
  el.style.opacity = String(p.opacity);
};
const homeCentre = (): [number, number] => {
  if (!slot?.isConnected) slot = document.querySelector<HTMLElement>(".mark") ?? slot;
  const r = slot?.getBoundingClientRect();
  return r ? [r.left + r.width / 2, r.top + r.height / 2] : [0, 0];
};
const onMove = (e: PointerEvent) => {
  if (!state || e.pointerType !== "mouse") return;
  pointer(state, e.clientX, e.clientY, !!(e.target as Element | null)?.closest?.(TEXT), true);
  wake();
};
const onLeave = () => { if (state) { state.inside = false; wake(); } };

function render() {
  raf = 0;
  if (!state) return;
  const f = step(state, performance.now(), homeCentre());
  if (slot) {
    slot.style.transform = f.logo.sx === 1 && f.logo.sy === 1 ? "" : `scale(${f.logo.sx}, ${f.logo.sy})`;
    slot.classList.toggle("mark-empty", f.empty);
  }
  if (f.sprite || f.ghosts.some(Boolean)) {
    sprite ??= makeSprite();
    if (!ghosts.length) ghosts = [makeSprite(), makeSprite(), makeSprite()].map((g) => (g.classList.add("ghost"), g));
  }
  if (sprite) place(sprite, f.sprite);
  ghosts.forEach((g, i) => place(g, f.ghosts[i]));
  document.body.classList.toggle("marten", f.cursor);
  if (f.active) raf = requestAnimationFrame(render);
  else if (state.mode === "logo") {
    [sprite, ...ghosts].forEach((el) => el?.remove()); sprite = null; ghosts = [];
    removeEventListener("pointermove", onMove); document.documentElement.removeEventListener("pointerleave", onLeave);
  }
}
function wake() { if (!raf) raf = requestAnimationFrame(render); }

/** pointerdown on a Mivu mark. Mouse only and wide screens only; touch, pen and keyboard never start it. */
export function martenPoke(event: { pointerType: string; button: number; currentTarget: EventTarget | null }) {
  if (event.pointerType !== "mouse" || event.button !== 0) return;
  if (!state && matchMedia("(max-width: 760px)").matches) return;
  if (!state) state = createMarten(matchMedia("(prefers-reduced-motion: reduce)").matches);
  if (state.mode === "logo") slot = event.currentTarget as HTMLElement;
  else if (event.currentTarget !== slot) return;
  addEventListener("pointermove", onMove);
  document.documentElement.addEventListener("pointerleave", onLeave);
  poke(state, performance.now());
  wake();
}
