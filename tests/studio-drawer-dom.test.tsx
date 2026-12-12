// The phone drawer in a real (happy-dom) DOM. The DOM globals are registered only for this file
// and removed afterwards, so other test files keep running without a `window`.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

let act: typeof import("react").act;
let root: import("react-dom/client").Root;
let container: HTMLElement;

beforeAll(async () => {
  GlobalRegistrator.register({ width: 390, height: 844 });
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  act = (await import("react")).act;
});
afterAll(async () => {
  delete (globalThis as any).IS_REACT_ACT_ENVIRONMENT;
  await GlobalRegistrator.unregister();
});

beforeEach(async () => {
  sessionStorage.clear();
  container = document.createElement("div");
  document.body.appendChild(container);
  const [{ createRoot }, { createElement }, { App }] = await Promise.all([import("react-dom/client"), import("react"), import("../studio/App")]);
  root = createRoot(container);
  await act(async () => root.render(createElement(App)));
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

const menuButton = () => document.querySelector<HTMLButtonElement>("button.menu-button")!;
const drawer = () => document.getElementById("studio-nav")!;
const isOpen = () => menuButton().getAttribute("aria-expanded") === "true" && !!document.querySelector(".app.menu-open");
const openDrawer = async () => { await act(async () => menuButton().click()); expect(isOpen()).toBe(true); };

describe("Studio phone drawer in the DOM", () => {
  test("opening it moves focus into the drawer", async () => {
    await openDrawer();
    expect(drawer().contains(document.activeElement)).toBe(true);
  });

  test("Escape closes it and returns focus to the menu button", async () => {
    await openDrawer();
    await act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(isOpen()).toBe(false);
    expect(document.activeElement === menuButton()).toBe(true);
  });

  test("clicking the scrim closes it and returns focus to the menu button", async () => {
    await openDrawer();
    const scrim = document.querySelector<HTMLElement>(".scrim");
    expect(scrim).not.toBeNull();
    await act(async () => scrim!.click());
    expect(isOpen()).toBe(false);
    expect(document.querySelector(".scrim")).toBeNull();
    expect(document.activeElement === menuButton()).toBe(true);
  });

  test("the menu button closes it again and keeps focus", async () => {
    await openDrawer();
    await act(async () => menuButton().click());
    expect(isOpen()).toBe(false);
    expect(document.activeElement === menuButton()).toBe(true);
  });
});
