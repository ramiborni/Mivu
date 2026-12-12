// Records docs/media/studio-demo.gif from a running Gitea demo. See docs/media/README.md.
// usage: bun docs/media/record-demo.ts [--studio-port 4396] [--edge-port 9398] [--out docs/media/studio-demo.gif] [--frames <dir>]
import { cpSync, mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir, userInfo, homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { decode } from "fast-png";
// @ts-ignore gifenc ships no types
import { GIFEncoder, quantize, applyPalette } from "gifenc";

const { values: opt } = parseArgs({
  args: Bun.argv.slice(2),
  options: { "studio-port": { type: "string" }, "edge-port": { type: "string" }, out: { type: "string" }, frames: { type: "string" } },
});
const root = resolve(import.meta.dir, "..", "..");
const demoProject = join(root, ".demo/gitea/project");
const STUDIO_PORT = Number(opt["studio-port"] ?? 4396), EDGE_PORT = Number(opt["edge-port"] ?? 9398);
const OUT = resolve(opt.out ?? join(root, "docs/media/studio-demo.gif"));
const W = 1280, H = 800;
const QUESTION = "Is acme/legacy-portal still in use?";

const env: Record<string, string> = {};
for (const line of (await Bun.file(join(root, ".demo/gitea/env.sh")).text()).split("\n")) {
  const m = line.match(/^export (\w+)='?([^']*)'?$/);
  if (m) env[m[1]] = m[2];
}
// Text that must never appear on screen: every credential, the local username, and local paths.
const forbidden = [...Object.values(env).filter((v) => v.length > 6), userInfo().username, homedir(), root, tmpdir(), "\\Users\\", "/Users/", "/home/"];

// Studio runs against a copy of the demo project in a temp folder, with HOME and USERPROFILE pointing at an
// empty temp folder, so neither the OS username nor a real local path is anywhere Studio could show it.
// Both folders are themselves on the forbidden list (tmpdir() above).
const children: ReturnType<typeof Bun.spawn>[] = [];
const profile = mkdtempSync(join(tmpdir(), "mivu-record-"));
const neutral = mkdtempSync(join(tmpdir(), "mivu-record-home-"));
const project = join(neutral, "project");
cpSync(demoProject, project, { recursive: true });
try {
  const studioProc = Bun.spawn(["bun", "src/cli.ts", "studio", "--root", project, "--port", String(STUDIO_PORT)],
    { cwd: root, env: { ...process.env, ...env, HOME: neutral, USERPROFILE: neutral }, stdout: "ignore", stderr: "inherit" });
  children.push(studioProc);
  const base = `http://127.0.0.1:${STUDIO_PORT}`;
  for (let i = 0; !(await fetch(base).then((r) => r.ok).catch(() => false)); i++) { if (i > 100) throw new Error("Studio did not start"); await Bun.sleep(200); }

  const connect = async (workspace: string, token: string) => {
    const r = await fetch(base + "/api", { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + token }, body: JSON.stringify({ workspace, action: "overview" }) });
    const o: any = await r.json();
    if (!r.ok) throw new Error("overview failed for " + workspace);
    return { workspace, token, actor: o.actor.id, role: o.actor.role, proposals: o.proposals as any[] };
  };
  const carol = await connect("acme", env.MIVU_ACME_CAROL);
  const bob = await connect("globex", env.MIVU_GLOBEX_BOB);
  if (!carol.proposals.some((p) => p.status === "pending")) throw new Error("No pending acme proposal: propose and replay repo-status first (docs/media/README.md).");
  const connections = [carol, bob].map(({ proposals, ...c }) => c);

  const exe = ["C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
    "/usr/bin/google-chrome", "/usr/bin/chromium", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find((p) => Bun.file(p).size > 0);
  if (!exe) throw new Error("No Edge or Chrome found");
  children.push(Bun.spawn([exe, "--headless=new", "--disable-gpu", "--hide-scrollbars", `--remote-debugging-port=${EDGE_PORT}`, `--window-size=${W},${H}`,
    "--user-data-dir=" + profile, "about:blank"], { stdout: "ignore", stderr: "ignore" }));
  let targets: any[] = [];
  for (let i = 0; i < 50 && !targets.length; i++) {
    await Bun.sleep(200);
    targets = (await fetch(`http://127.0.0.1:${EDGE_PORT}/json`).then((r) => r.json()).catch(() => []) as any[]).filter((t) => t.type === "page");
  }
  const ws = new WebSocket(targets[0].webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener("open", r, { once: true }));
  let seq = 0;
  const waiting = new Map<number, (v: any) => void>();
  ws.addEventListener("message", (e) => { const m = JSON.parse(String(e.data)); waiting.get(m.id)?.(m.result); });
  const send = (method: string, params: object = {}) => new Promise<any>((r) => { const i = ++seq; waiting.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
  const ev = async (expression: string) => (await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }))?.result?.value;
  const until = async (expr: string, what: string, seconds = 120) => {
    for (let i = 0; i < seconds * 5; i++) { if (await ev(expr)) return; await Bun.sleep(200); }
    throw new Error("timed out waiting for " + what);
  };
  const click = (selector: string, text = "") => ev(`(() => { const el = [...document.querySelectorAll(${JSON.stringify(selector)})].find(b => b.textContent.includes(${JSON.stringify(text)}) && !b.disabled); el?.click(); return !!el; })()`);

  await send("Emulation.setDeviceMetricsOverride", { width: W, height: H, deviceScaleFactor: 1, mobile: false });
  await send("Page.navigate", { url: base });
  await until(`document.readyState === "complete"`, "page");
  await ev(`sessionStorage.setItem("mivu.studio.connections", ${JSON.stringify(JSON.stringify(connections))}); location.reload(); true`);
  await Bun.sleep(500);
  await until(`!!document.querySelector("#question") && !document.body.innerText.includes("Loading the workspace")`, "workspace");

  const caption = (text: string) => ev(`(() => {
    let c = document.getElementById("rec-caption");
    if (!c) { c = document.createElement("div"); c.id = "rec-caption"; c.style.cssText = "position:fixed;left:50%;bottom:18px;transform:translateX(-50%);z-index:99;padding:9px 16px;border-radius:8px;background:#f5f5f4;color:#111;font:600 15px/1.3 system-ui,sans-serif;box-shadow:0 4px 18px rgba(0,0,0,.45);white-space:nowrap"; document.body.appendChild(c); }
    c.textContent = ${JSON.stringify(text)}; return true; })()`);
  const typeQuestion = async (text: string) => {
    for (let i = 1; i <= text.length; i++) {
      await ev(`(() => { const t = document.querySelector("#question"); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(t, ${JSON.stringify(text.slice(0, i))}); t.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`);
      await Bun.sleep(25);
    }
  };

  // Anything that paints pixels the text check cannot read: images, canvases, videos, inline SVG images,
  // and CSS background images loaded from a URL. Studio uses none of these, so any one fails the recording.
  const pixelSources = `(() => {
    const found = [...document.querySelectorAll("img, canvas, video, picture, iframe, object, embed, svg image")].map((el) => el.tagName.toLowerCase());
    for (const el of document.querySelectorAll("*")) for (const pseudo of [null, "::before", "::after"]) {
      const bg = getComputedStyle(el, pseudo).backgroundImage;
      if (bg && bg.includes("url(")) found.push("background-image on " + el.tagName.toLowerCase() + (pseudo ?? ""));
    }
    return found;
  })()`;

  // Capture loop. `speed` > 1 compresses model waits so the GIF never shows a spinner for long.
  type Frame = { png: Uint8Array; t: number; speed: number };
  const frames: Frame[] = [];
  let speed = 1, recording = true, leak: string | null = null;
  const capture = (async () => {
    while (recording) {
      const t = performance.now(), s = speed;
      // The page viewport only: a headless target has no browser chrome, and captureBeyondViewport stays off.
      const { data } = await send("Page.captureScreenshot", { format: "png", fromSurface: true, captureBeyondViewport: false });
      const text: string = await ev(`document.body.innerText`) ?? "";
      for (const f of forbidden) if (f && text.includes(f)) leak = f.length > 8 ? f.slice(0, 3) + "…" : "(username)";
      const pixels: string[] = await ev(pixelSources) ?? ["(could not inspect the page)"];
      if (pixels.length) leak = "an element that draws pixels the text check cannot read (" + pixels.slice(0, 3).join(", ") + ")";
      frames.push({ png: Buffer.from(data, "base64"), t, speed: s });
      await Bun.sleep(s > 1 ? 400 : 60);
    }
  })();
  const hold = (seconds: number) => Bun.sleep(seconds * 1000);
  const ask = async (question: string) => {
    await typeQuestion(question);
    await hold(0.3);
    const runs = await ev(`document.querySelectorAll(".history-list button").length`);
    await click("button.send");
    speed = 12;
    await until(`!!document.querySelector(".step")`, "first tool call");
    speed = 1;
    await hold(0.6);
    speed = 12;
    await until(`document.querySelectorAll(".history-list button").length > ${runs} && !!document.querySelector(".answer, .failure")`, "answer");
    speed = 1;
  };

  await caption("1 · acme asks a question. Its agent calls Gitea with the user's own token");
  await hold(1.2);
  await ask(QUESTION);
  await caption("Default wording: the repository is \"archived\"");
  await hold(3.2);

  await caption("2 · A reviewer opens the proposed skill beside its replay on held-out cases");
  await click("button.nav-item", "Skills");
  await until(`!!document.querySelector(".table-row")`, "proposal row");
  await hold(0.8);
  await ev(`document.querySelector(".table-row").click(); true`);
  await until(`[...document.querySelectorAll("button")].some(b => b.textContent.includes("Approve skill") && !b.disabled)`, "Approve enabled");
  await hold(3.5);
  await caption("3 · Approve, then promote. Every revision can be rolled back");
  await click("button", "Approve skill");
  await until(`[...document.querySelectorAll("button")].some(b => b.textContent.includes("Promote skill") && !b.disabled)`, "Promote enabled");
  await hold(1);
  await click("button", "Promote skill");
  await until(`[...document.querySelectorAll("button")].some(b => b.textContent.includes("Roll back"))`, "promoted");
  await hold(1.8);

  await caption("4 · Same question, now answered with acme's learned wording");
  await click("button.new-run");
  await until(`!!document.querySelector("#question")`, "composer");
  await hold(0.5);
  await ask(QUESTION);
  await hold(3.2);

  await caption("5 · globex has no skills and keeps its own wording");
  await click("button.workspace-main", "globex");
  await until(`!!document.querySelector("#question") && document.querySelector(".crumb-ws")?.textContent === "globex"`, "globex");
  await hold(0.6);
  await ask("Is globex/old-site still in use?");
  await hold(3.2);

  recording = false;
  await capture;
  ws.close();
  if (leak) throw new Error("A credential, username, local path or unreadable image appeared on screen: " + leak + ". No GIF written.");

  // Timeline: drop identical frames by extending the previous delay.
  const rgba = frames.map((f) => { const img = decode(f.png); if (img.channels !== 4 && img.channels !== 3) throw new Error("unexpected PNG"); return toRgba(img.data as Uint8Array, img.channels); });
  const delays = frames.map((f, i) => i + 1 < frames.length ? (frames[i + 1].t - f.t) / f.speed : 1000);
  const keep: { rgba: Uint8Array; delay: number }[] = [];
  for (let i = 0; i < rgba.length; i++) {
    const last = keep.at(-1);
    if (last && Buffer.compare(Buffer.from(last.rgba), Buffer.from(rgba[i])) === 0) last.delay += delays[i];
    else keep.push({ rgba: rgba[i], delay: delays[i] });
  }
  if (opt.frames) {
    mkdirSync(opt.frames, { recursive: true });
    frames.forEach((f, i) => Bun.write(join(opt.frames!, String(i).padStart(4, "0") + ".png"), f.png));
  }

  // One palette for the whole GIF; index 255 marks pixels unchanged since the previous frame.
  const sample: number[] = [];
  for (const k of keep.filter((_, i) => i % Math.max(1, Math.floor(keep.length / 24)) === 0)) for (let p = 0; p < k.rgba.length; p += 4 * 7) sample.push(k.rgba[p], k.rgba[p + 1], k.rgba[p + 2], 255);
  const palette: number[][] = quantize(new Uint8Array(sample), 255, { format: "rgb565" });
  while (palette.length < 256) palette.push([0, 0, 0]);
  const gif = GIFEncoder();
  let shown: Uint8Array | null = null;
  for (const [i, k] of keep.entries()) {
    const index: Uint8Array = applyPalette(k.rgba, palette.slice(0, 255), "rgb565");
    const out = new Uint8Array(index);
    if (shown) for (let p = 0; p < out.length; p++) { if (out[p] === shown[p]) out[p] = 255; else shown[p] = out[p]; }
    else shown = new Uint8Array(index);
    gif.writeFrame(out, W, H, { palette: i === 0 ? palette : undefined, delay: Math.max(20, Math.round(k.delay / 10) * 10), transparent: i > 0, transparentIndex: 255, repeat: 0, dispose: 1 });
  }
  gif.finish();
  await Bun.write(OUT, gif.bytes());
  const seconds = keep.reduce((s, k) => s + Math.max(20, Math.round(k.delay / 10) * 10), 0) / 1000;
  console.log(`${OUT}: ${keep.length} frames, ${seconds.toFixed(1)} s, ${(Bun.file(OUT).size / 1e6).toFixed(2)} MB`);
} finally {
  for (const c of children.reverse()) { try { c.kill(); } catch {} await Promise.race([c.exited, Bun.sleep(3000)]); }
  for (const dir of [profile, neutral]) try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }); } catch {}
}

function toRgba(data: Uint8Array, channels: number) {
  if (channels === 4) return data;
  const out = new Uint8Array((data.length / 3) * 4);
  for (let i = 0, j = 0; i < data.length; i += 3, j += 4) { out[j] = data[i]; out[j + 1] = data[i + 1]; out[j + 2] = data[i + 2]; out[j + 3] = 255; }
  return out;
}
