// The marten easter egg in a real (happy-dom) DOM: ten mouse clicks on the Mivu mark and a move away make it the
// cursor; a click on its empty ring sends it home. Touch never starts it.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

let act: typeof import("react").act;
let container: HTMLElement;

beforeAll(async () => {
  GlobalRegistrator.register({ width: 1280, height: 900 });
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  act = (await import("react")).act;
  const { createRoot } = await import("react-dom/client");
  const { Mark } = await import("../studio/ui");
  container = document.createElement("div");
  document.body.append(container);
  await act(async () => createRoot(container).render(<div className="brand"><Mark />Mivu Studio</div>));
});
afterAll(async () => {
  delete (globalThis as any).IS_REACT_ACT_ENVIRONMENT;
  await GlobalRegistrator.unregister();
});

const mark = () => container.querySelector<HTMLElement>(".mark")!;
const press = (el: Element, pointerType = "mouse") =>
  act(async () => { el.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType, button: 0 })); });
const move = (x: number, y: number) =>
  act(async () => { document.body.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerType: "mouse", clientX: x, clientY: y })); });
const until = async (check: () => boolean) => {
  for (let i = 0; i < 150 && !check(); i++) await new Promise((r) => setTimeout(r, 20));
  return check();
};

test("touch taps never start it", async () => {
  for (let i = 0; i < 10; i++) await press(mark(), "touch");
  await move(600, 500);
  await new Promise((r) => setTimeout(r, 100));
  expect(document.body.classList.contains("marten")).toBe(false);
  expect(document.querySelector(".marten-sprite")).toBeNull();
});

test("ten clicks then a move make the marten the cursor; a click on the ring sends it home", async () => {
  expect(mark().getAttribute("aria-hidden")).toBe("true");
  for (let i = 0; i < 10; i++) await press(mark());
  await move(600, 500);
  expect(await until(() => document.body.classList.contains("marten"))).toBe(true);
  expect(mark().classList.contains("mark-empty")).toBe(true);
  const sprite = document.querySelector(".marten-sprite")!;
  expect(sprite.getAttribute("aria-hidden")).toBe("true");

  await press(mark());
  expect(await until(() => !document.body.classList.contains("marten"))).toBe(true);
  expect(await until(() => !mark().classList.contains("mark-empty"))).toBe(true);
  expect(await until(() => document.querySelector(".marten-sprite") === null)).toBe(true);
}, 15_000);
