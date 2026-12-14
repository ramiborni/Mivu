// The marten easter egg's logic, apart from the DOM: the click window, arming, the pounce distance,
// where the sprite sits so its nose is on the pointer, and the reduced-motion path.
import { describe, expect, test } from "bun:test";
import { createMarten, poke, pointer, step, spriteCentre, recentPokes } from "../studio/marten";

const home: [number, number] = [20, 20];
const tenPokes = (s: ReturnType<typeof createMarten>, from = 0, gap = 100) => { for (let i = 0; i < 10; i++) poke(s, from + i * gap); };

describe("click window", () => {
  test("only clicks within the last 4 s count", () => {
    expect(recentPokes([0, 1000, 3500, 4200], 4300)).toBe(3);
    expect(recentPokes([0], 4000)).toBe(0);
  });
  test("ten clicks spread over more than 4 s do not arm", () => {
    const s = createMarten(false);
    tenPokes(s, 0, 500);
    expect(s.mode).toBe("logo");
  });
  test("each click within the window crouches deeper", () => {
    const s = createMarten(false);
    poke(s, 0);
    const one = step(s, 300, home).logo.sy;
    poke(s, 300); poke(s, 310);
    const three = step(s, 610, home).logo.sy;
    expect(one).toBeLessThan(1);
    expect(three).toBeLessThan(one);
  });
});

describe("arming and pouncing", () => {
  test("the 10th click arms; it stays put until the pointer is more than 90px away", () => {
    const s = createMarten(false);
    tenPokes(s);
    expect(s.mode).toBe("armed");
    pointer(s, home[0] + 80, home[1], false, true);
    step(s, 1500, home);
    expect(s.mode).toBe("armed");
    pointer(s, home[0] + 95, home[1], false, true);
    step(s, 1600, home);
    expect(s.mode).toBe("flying");
  });
  test("the pounce lands on the pointer and becomes the cursor", () => {
    const s = createMarten(false);
    tenPokes(s);
    pointer(s, 400, 300, false, true);
    let t = 1000;
    for (; t < 4000 && s.mode !== "cursor"; t += 16) step(s, t, home);
    expect(s.mode).toBe("cursor");
    const f = step(s, t, home);
    expect(f.cursor).toBe(true);
    expect(f.empty).toBe(true);
    expect(f.logo.hidden).toBe(true);
  });
  test("a click while it is the cursor sends it home", () => {
    const s = createMarten(true);
    tenPokes(s);
    poke(s, 2000);
    expect(s.mode).toBe("logo");
    expect(step(s, 2001, home).empty).toBe(false);
  });
});

describe("nose hotspot", () => {
  test("facing right, the sprite centre is offset so the nose (15.3, -7.8) is on the pointer", () => {
    expect(spriteCentre(100, 100, 1)).toEqual([84.7, 107.8]);
  });
  test("facing left, the offset mirrors horizontally", () => {
    expect(spriteCentre(100, 100, -1)).toEqual([115.3, 107.8]);
  });
  test("in cursor mode the sprite tracks the pointer with no lag", () => {
    const s = createMarten(true);
    tenPokes(s);
    pointer(s, 250, 150, false, true);
    const f = step(s, 2000, home);
    expect([f.sprite!.x, f.sprite!.y]).toEqual(spriteCentre(250, 150, 1));
  });
  test("it hides over text fields and outside the window", () => {
    const s = createMarten(true);
    tenPokes(s);
    pointer(s, 250, 150, true, true);
    expect(step(s, 2000, home).sprite!.opacity).toBe(0);
    pointer(s, 250, 150, false, false);
    expect(step(s, 2016, home).sprite!.opacity).toBe(0);
    pointer(s, 250, 150, false, true);
    expect(step(s, 2032, home).sprite!.opacity).toBe(1);
  });
});

describe("reduced motion", () => {
  test("the 10th click swaps straight to the cursor, with no squash, leap or lean", () => {
    const s = createMarten(true);
    poke(s, 0);
    expect(step(s, 100, home).logo).toEqual({ sx: 1, sy: 1, hidden: false });
    tenPokes(s, 5000);
    expect(s.mode).toBe("cursor");
    pointer(s, 100, 100, false, true);
    step(s, 6200, home);
    pointer(s, 100, 400, false, true);
    const f = step(s, 6216, home);
    expect(f.sprite).toMatchObject({ rot: 0, sx: 1, sy: 1 });
    expect(f.ghosts.every((g) => g === null)).toBe(true);
  });
});

describe("the loop", () => {
  test("needs frames only while something moves", () => {
    const s = createMarten(false);
    expect(step(s, 0, home).active).toBe(false);
    poke(s, 10);
    expect(step(s, 20, home).active).toBe(true);
    expect(step(s, 4300, home).active).toBe(false);
  });
});
