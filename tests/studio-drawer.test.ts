import { describe, expect, test } from "bun:test";
import { drawer, type DrawerState } from "../studio/drawer";

const closed: DrawerState = { open: false, focus: null };
const open: DrawerState = { open: true, focus: "drawer" };

describe("Studio phone menu drawer", () => {
  test("the menu button opens the drawer and moves focus into it", () => {
    expect(drawer(closed, "toggle")).toEqual({ open: true, focus: "drawer" });
  });
  test("the menu button closes an open drawer and keeps focus on the button", () => {
    expect(drawer(open, "toggle")).toEqual({ open: false, focus: "menu" });
  });
  test("Escape, a click outside and a navigation choice close it and return focus to the menu button", () => {
    for (const event of ["escape", "outside", "navigate"] as const)
      expect(drawer(open, event)).toEqual({ open: false, focus: "menu" });
  });
  test("closing events do nothing while the drawer is closed", () => {
    for (const event of ["escape", "outside", "navigate"] as const)
      expect(drawer(closed, event)).toBe(closed);
  });
  test("growing past the phone breakpoint closes it without stealing focus", () => {
    expect(drawer(open, "wide")).toEqual({ open: false, focus: null });
  });
});
