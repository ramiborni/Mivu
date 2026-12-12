// Studio at phone widths in a real headless Chrome/Edge: no sideways scrolling and 44px tap targets,
// with the drawer closed and open. Skipped without a browser unless MIVU_BROWSER_REQUIRE=1.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const repo = resolve(import.meta.dir, "..");
const candidates = [process.env.MIVU_BROWSER,
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"];
const browser = candidates.find((p) => p && Bun.file(p).size > 0);
const required = process.env.MIVU_BROWSER_REQUIRE === "1";

if (!browser && required) test("a headless browser is available (MIVU_BROWSER_REQUIRE=1)", () => { throw new Error("No Chrome or Edge found; set MIVU_BROWSER"); });

// Measures the page: horizontal overflow, and every visible control under 44px tall.
// Links inside running text (p, li text) are exempt, as WCAG 2.5.8 allows for inline targets.
const measure = `(() => {
  const small = [];
  for (const el of document.querySelectorAll("button, a[href], input:not([type=hidden]), select, textarea, [role=button]")) {
    const r = el.getBoundingClientRect(), s = getComputedStyle(el);
    if (!r.width || !r.height || s.visibility === "hidden" || el.closest("[hidden], [inert]")) continue;
    if (r.right <= 0 || r.left >= innerWidth || r.bottom <= 0 || r.top >= innerHeight + 2000) continue;
    if (el.tagName === "A" && el.closest("p, .prose, .answer")) continue;
    if (r.height < 43.5) small.push((el.getAttribute("aria-label") || el.textContent || el.className || el.tagName).trim().slice(0, 40) + " " + Math.round(r.height) + "px");
  }
  return { scrollWidth: document.documentElement.scrollWidth, innerWidth, small };
})()`;

describe.skipIf(!browser)("Studio at phone widths in a headless browser", () => {
  const children: ReturnType<typeof Bun.spawn>[] = [];
  const dirs: string[] = [];
  let base = "";
  let ws: WebSocket;
  let seq = 0;
  const waiting = new Map<number, (m: any) => void>();
  const send = (method: string, params: object = {}) => new Promise<any>((done, fail) => {
    const id = ++seq;
    waiting.set(id, (m) => m.error ? fail(new Error(method + ": " + m.error.message)) : done(m.result));
    ws.send(JSON.stringify({ id, method, params }));
  });
  const ev = async (expression: string) => (await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })).result.value;
  const until = async (expression: string, what: string) => {
    for (let i = 0; i < 100; i++) { if (await ev(expression)) return; await Bun.sleep(100); }
    throw new Error("timed out waiting for " + what);
  };

  beforeAll(async () => {
    const root = mkdtempSync(join(tmpdir(), "mivu-phone-"));
    const profile = mkdtempSync(join(tmpdir(), "mivu-phone-browser-"));
    dirs.push(root, profile);
    const studio = Bun.spawn(["bun", "src/cli.ts", "studio", "--root", root, "--port", "0"], { cwd: repo, stdout: "pipe", stderr: "ignore" });
    children.push(studio);
    const reader = studio.stdout.getReader();
    let out = "";
    while (!out.includes("\n")) { const c = await reader.read(); if (c.done) throw new Error("Studio exited"); out += new TextDecoder().decode(c.value); }
    base = JSON.parse(out.split("\n")[0]).url.replace(/\/$/, "");
    // Bun bundles Studio on the first request; warm it up before the browser's timing starts.
    await fetch(base).then((r) => r.text());

    const port = 9500 + Math.floor(Math.random() * 400);
    children.push(Bun.spawn([browser!, "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check", "--hide-scrollbars",
      ...(process.platform === "linux" ? ["--no-sandbox"] : []), // Ubuntu 24.04 runners block the user-namespace sandbox
      `--remote-debugging-port=${port}`, "--user-data-dir=" + profile, "about:blank"], { stdout: "ignore", stderr: "ignore" }));
    let targets: any[] = [];
    for (let i = 0; i < 100 && !targets.length; i++) {
      await Bun.sleep(100);
      targets = ((await fetch(`http://127.0.0.1:${port}/json`).then((r) => r.json()).catch(() => [])) as any[]).filter((t) => t.type === "page");
    }
    if (!targets.length) throw new Error("the browser did not open a debugging target");
    ws = new WebSocket(targets[0].webSocketDebuggerUrl);
    await new Promise((r) => ws.addEventListener("open", r, { once: true }));
    ws.addEventListener("message", (e) => { const m = JSON.parse(String(e.data)); waiting.get(m.id)?.(m); });
  }, 60_000);

  afterAll(async () => {
    try { ws?.close(); } catch {}
    for (const c of children.reverse()) { c.kill(); await Promise.race([c.exited, Bun.sleep(3000)]); }
    for (const d of dirs) try { rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); } catch {}
  });

  // A connection whose token Studio refuses: shows the connected layout (topbar buttons, error banner, workspace list).
  const connected = JSON.stringify([{ workspace: "acme", token: "not-a-real-token", actor: "carol", role: "reviewer" }]);

  for (const [width, height] of [[390, 844], [320, 640]])
    for (const state of ["no workspace", "a workspace"] as const)
      test(`${width}×${height} with ${state}: no sideways scroll and 44px targets, drawer closed and open`, async () => {
        await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 2, mobile: true });
        await send("Page.navigate", { url: base });
        await until(`document.readyState === "complete" && !!document.querySelector(".menu-button")`, "Studio");
        await ev(`sessionStorage.clear(); ${state === "a workspace" ? `sessionStorage.setItem("mivu.studio.connections", ${JSON.stringify(connected)});` : ""} location.reload(); true`);
        await Bun.sleep(300);
        await until(`document.readyState === "complete" && !!document.querySelector(".menu-button")`, "Studio after reload");
        if (state === "a workspace") await until(`!!document.querySelector(".banner")`, "the refused-token banner");

        const closed = await ev(measure);
        expect({ drawer: "closed", overflow: closed.scrollWidth > closed.innerWidth, small: closed.small }).toEqual({ drawer: "closed", overflow: false, small: [] });

        await ev(`document.querySelector(".menu-button").click(); true`);
        await until(`!!document.querySelector(".app.menu-open")`, "the drawer");
        await Bun.sleep(400); // let the slide-in transition settle
        const open = await ev(measure);
        expect({ drawer: "open", overflow: open.scrollWidth > open.innerWidth, small: open.small }).toEqual({ drawer: "open", overflow: false, small: [] });
      }, 30_000);
});
