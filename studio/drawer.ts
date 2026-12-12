/** Phone menu drawer: whether it is open and where focus should go after an event. */
export type DrawerState = { open: boolean; focus: "drawer" | "menu" | null };
export type DrawerEvent = "toggle" | "escape" | "outside" | "navigate" | "wide";

export const drawerClosed: DrawerState = { open: false, focus: null };

export function drawer(state: DrawerState, event: DrawerEvent): DrawerState {
  if (event === "toggle") return state.open ? { open: false, focus: "menu" } : { open: true, focus: "drawer" };
  if (!state.open) return state;
  if (event === "wide") return drawerClosed;
  return { open: false, focus: "menu" };
}
