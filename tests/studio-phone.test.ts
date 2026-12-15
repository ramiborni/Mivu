// Studio at phone widths in a real headless Chrome/Edge: no sideways scrolling and 44px tap targets,
// with the drawer closed and open. Skipped without a browser unless MIVU_BROWSER_REQUIRE=1.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { proposeAction } from "../src/pending-actions";
import { Database } from "bun:sqlite";
import { automations, openOperations } from "../src/operations";
import { openSkillStore } from "../src/skill-store";
import { recordLearning } from "../src/skill-learning";
import { destinationAction } from "../src/destinations";
import { correctRun } from "../src/corrections";
import { addFact } from "../src/memory";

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
    await seedInbox(root);
    const studio = Bun.spawn(["bun", "src/cli.ts", "studio", "--root", root, "--port", "0"],
      { cwd: repo, stdout: "pipe", stderr: "ignore", env: { ...process.env, MIVU_PHONE_DEV: inboxToken, MIVU_PHONE_DEV_HOST: "unused", MIVU_PHONE_LEAD: leadToken, MIVU_PHONE_LEAD_HOST: "unused" } });
    children.push(studio);
    const reader = studio.stdout.getReader();
    let out = "";
    while (!out.includes("\n")) { const c = await reader.read(); if (c.done) throw new Error("Studio exited"); out += new TextDecoder().decode(c.value); }
    base = JSON.parse(out.split("\n")[0]).url.replace(/\/$/, "");
    // Bun bundles Studio on the first request; warm it up before the browser's timing starts.
    await fetch(base).then((r) => r.text());

    // Port 0 lets the browser pick a free port; it writes it to DevToolsActivePort in the profile.
    const chrome = Bun.spawn([browser!, "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check", "--hide-scrollbars",
      ...(process.platform === "linux" ? ["--no-sandbox", "--disable-dev-shm-usage"] : []), // Ubuntu 24.04 runners block the user-namespace sandbox
      "--remote-debugging-port=0", "--user-data-dir=" + profile, "about:blank"], { stdout: "ignore", stderr: "pipe" });
    children.push(chrome);
    let stderr = "";
    (async () => { for await (const c of chrome.stderr as ReadableStream<Uint8Array>) stderr = (stderr + new TextDecoder().decode(c)).slice(-2000); })().catch(() => {});
    let targets: any[] = [];
    for (let i = 0; i < 300 && !targets.length && chrome.exitCode === null; i++) {
      await Bun.sleep(100);
      const port = (await Bun.file(join(profile, "DevToolsActivePort")).text().catch(() => "")).split("\n")[0].trim();
      if (!port) continue;
      targets = ((await fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json()).catch(() => [])) as any[]).filter((t) => t.type === "page");
    }
    if (!targets.length) throw new Error(`the browser did not open a debugging target (exit ${chrome.exitCode}): ${stderr.trim().slice(-600)}`);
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
    test(`${width}×${height} pending actions inbox: no sideways scroll, 44px targets, blocked approval explained`, async () => {
      await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 2, mobile: true });
      await send("Page.navigate", { url: base });
      await until(`document.readyState === "complete" && !!document.querySelector(".menu-button")`, "Studio");
      const inbox = JSON.stringify([{ workspace: "acme", token: inboxToken, actor: "dev-a", role: "contributor" }]);
      await ev(`sessionStorage.clear(); sessionStorage.setItem("mivu.studio.connections", ${JSON.stringify(inbox)}); location.reload(); true`);
      await Bun.sleep(300);
      await until(`document.readyState === "complete" && !!document.querySelector(".menu-button")`, "Studio after reload");
      await ev(`document.querySelector(".menu-button").click(); true`);
      await until(`[...document.querySelectorAll(".nav-item")].some((b) => b.textContent.includes("Pending actions") && b.querySelector(".badge")?.textContent === "2")`, "the inbox badge");
      await ev(`[...document.querySelectorAll(".nav-item")].find((b) => b.textContent.includes("Pending actions")).click(); true`);
      await until(`document.querySelectorAll(".action-card").length === 2`, "the inbox");
      await Bun.sleep(400);
      const page = await ev(`(() => {
        const cards = [...document.querySelectorAll(".action-card")];
        const high = cards.find((c) => c.querySelector(".risk-high"));
        const medium = cards.find((c) => c.querySelector(".risk-medium"));
        const approve = (c) => [...c.querySelectorAll("button")].find((b) => b.textContent.includes("Approve"));
        return { method: high.querySelector(".method").textContent, body: medium.querySelector(".json").textContent.includes('"text": "Stale."'),
          expiry: !!medium.querySelector(".expiry"), highBlocked: approve(high).disabled, reason: high.querySelector(".blocked-reason")?.textContent,
          mediumOpen: !approve(medium).disabled };
      })()`);
      expect(page).toEqual({ method: "DELETE", body: true, expiry: true, highBlocked: true, mediumOpen: true,
        reason: "A workspace reviewer other than the requester must approve this action." });
      const m = await ev(measure);
      expect({ overflow: m.scrollWidth > m.innerWidth, small: m.small }).toEqual({ overflow: false, small: [] });
    }, 30_000);

  /** Connects as a member, opens a screen through the drawer, and waits for it. */
  const open = async (width: number, height: number, who: "dev-a" | "lead", screen: string, ready: string) => {
    await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 2, mobile: true });
    await send("Page.navigate", { url: base });
    await until(`document.readyState === "complete" && !!document.querySelector(".menu-button")`, "Studio");
    const connection = JSON.stringify([who === "lead" ? { workspace: "acme", token: leadToken, actor: "lead", role: "reviewer" }
      : { workspace: "acme", token: inboxToken, actor: "dev-a", role: "contributor" }]);
    await ev(`sessionStorage.clear(); sessionStorage.setItem("mivu.studio.connections", ${JSON.stringify(connection)}); location.reload(); true`);
    await Bun.sleep(300);
    await until(`document.readyState === "complete" && !!document.querySelector(".menu-button")`, "Studio after reload");
    await ev(`document.querySelector(".menu-button").click(); true`);
    await until(`[...document.querySelectorAll(".nav-item")].some((b) => b.textContent.includes(${JSON.stringify(screen)}))`, "the drawer");
    await until(`!!document.querySelector(".history-item:not(.current)") || ${JSON.stringify(screen)} !== "Runs"`, "the run history");
    if (screen === "Runs") await ev(`document.querySelector(".history-list button.history-item").click(); true`);
    else await ev(`[...document.querySelectorAll(".nav-item")].find((b) => b.textContent.includes(${JSON.stringify(screen)})).click(); true`);
    await until(ready, screen);
    await Bun.sleep(400);
  };
  const fits = async () => {
    const m = await ev(measure);
    expect({ overflow: m.scrollWidth > m.innerWidth, small: m.small }).toEqual({ overflow: false, small: [] });
  };

  for (const [width, height] of [[390, 844], [320, 640]]) {
    test(`${width}×${height} skill proposal: drafting report, highlights to resolve, approval blocked with the reason`, async () => {
      await open(width, height, "lead", "Skills", `!!document.querySelector(".table-row")`);
      await ev(`document.querySelector(".table-row").click(); true`);
      await until(`!!document.querySelector("[aria-label='Drafting report']") && !!document.querySelector(".highlight")`, "the proposal");
      await Bun.sleep(300);
      const page = await ev(`(() => ({
        rounds: document.querySelectorAll(".round").length,
        approve: [...document.querySelectorAll("button")].find((b) => b.textContent.includes("Approve skill")).disabled,
        reason: document.querySelector(".blocked-note")?.textContent.startsWith("Resolve each highlighted value"),
        keep: !![...document.querySelectorAll(".highlight button")].find((b) => b.textContent === "Keep"),
        columns: [...document.querySelectorAll(".round-cols")[0].children].map((e) => e.textContent),
        grewOver20: [...document.querySelectorAll(".round")].filter((r) => r.querySelector(".round-head").textContent.includes("passes"))
          .some((r) => Number(/([+-]\\d+)%\\)/.exec(r.textContent)?.[1] ?? 0) > 20),
      }))()`);
      expect(page).toEqual({ rounds: 2, approve: true, reason: true, keep: true, columns: ["before", "after"], grewOver20: false });
      await fits();
      await ev(`[...document.querySelectorAll("[aria-label='Source corrections'] button")].find((b) => b.textContent === "Make a fact").click(); true`);
      await until(`!!document.querySelector("[aria-label='Source corrections'] .fact-form textarea")`, "the correction-to-fact form");
      await fits();
      const shots = process.env.MIVU_STUDIO_SCREENSHOTS;
      if (shots && width === 390) {
        await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 1000, deviceScaleFactor: 1, mobile: false });
        await Bun.sleep(500);
        const { data } = await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true });
        writeFileSync(join(shots, "studio-proposal-drafting-report.png"), Buffer.from(data, "base64"));
      }
    }, 30_000);

    test(`${width}×${height} automations: paused schedule with Resume, Run now, refused writes, destinations with the add form`, async () => {
      await open(width, height, "lead", "Automations", `document.querySelectorAll(".schedule").length === 2 && !!document.querySelector(".dest-form")`);
      const page = await ev(`(() => ({
        paused: document.querySelector(".paused")?.textContent.includes("waiting for a decision"),
        resume: !![...document.querySelectorAll(".paused button")].find((b) => b.textContent === "Resume" && !b.disabled),
        runNow: [...document.querySelectorAll(".run-now button")].map((b) => b.disabled).sort(),
        runReason: [...document.querySelectorAll(".run-now .blocked-reason")].map((p) => p.textContent),
        destination: document.querySelector(".destination .mono")?.textContent,
      }))()`);
      expect(page).toEqual({ paused: true, resume: true, runNow: [false, true],
        runReason: ["Only an active schedule can run; this one is a draft or paused."], destination: "ops" });
      await fits();
    }, 30_000);

    test(`${width}×${height} run with the Correct this form open`, async () => {
      await open(width, height, "dev-a", "Runs", `[...document.querySelectorAll("button")].some((b) => b.textContent.includes("Correct this"))`);
      await ev(`document.querySelector(".run-facts summary").click(); true`);
      expect(await ev(`[...document.querySelectorAll(".run-facts li")].map((li) => li.className + ":" + li.textContent)`))
        .toEqual([":userdev-a reviews the mobile repo.", "gone:userText erasederased"]);
      await ev(`[...document.querySelectorAll("button")].find((b) => b.textContent.includes("Correct this")).click(); true`);
      await until(`!!document.querySelector(".correct-form textarea")`, "the correction form");
      await fits();
    }, 30_000);

    test(`${width}×${height} memory: proposed fact in the inbox with a copied value, the Memory page with history open`, async () => {
      await open(width, height, "dev-a", "Pending actions", `!!document.querySelector("[aria-label='Facts to confirm'] .fact.proposed")`);
      const inbox = await ev(`(() => {
        const fact = document.querySelector("[aria-label='Facts to confirm'] .fact.proposed");
        const confirm = [...fact.querySelectorAll("button")].find((b) => b.textContent.includes("Confirm"));
        return { value: fact.querySelector(".highlight-value")?.textContent, confirm: confirm.disabled, reason: fact.querySelector(".blocked-reason")?.textContent };
      })()`);
      expect(inbox).toEqual({ value: "alice@example.com", confirm: true, reason: "Keep or remove each highlighted value before confirming." });
      await fits();
      await open(width, height, "dev-a", "Memory", `document.querySelectorAll(".memory .fact").length === 3 && !!document.querySelector(".add-fact textarea")`);
      expect(await ev(`[...document.querySelectorAll(".nav-item")].find((b) => b.textContent.includes("Memory")).querySelector(".badge")?.textContent`)).toBe("1");
      await ev(`[...document.querySelectorAll(".memory .fact button")].find((b) => b.textContent === "History").click(); true`);
      await until(`!!document.querySelector(".fact-history li")`, "the fact history");
      await fits();
      const shots = process.env.MIVU_STUDIO_SCREENSHOTS;
      if (shots && width === 390) {
        const { data } = await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true });
        writeFileSync(join(shots, "studio-memory-phone.png"), Buffer.from(data, "base64"));
      }
    }, 30_000);

    test(`${width}×${height} skills: threshold progress and the reviewer's threshold form`, async () => {
      await open(width, height, "lead", "Skills", `!!document.querySelector(".threshold input")`);
      expect(await ev(`document.querySelector(".threshold strong")?.textContent`)).toBe("3");
      await fits();
    }, 30_000);

    test(`${width}×${height} pending action with the reject form open`, async () => {
      await open(width, height, "dev-a", "Pending actions", `document.querySelectorAll(".action-card").length === 2`);
      await ev(`[...document.querySelector(".action-card .risk-medium").closest(".action-card").querySelectorAll("button")].find((b) => b.textContent.includes("Reject")).click(); true`);
      await until(`!!document.querySelector(".reject-form input[type=checkbox]")`, "the reject form");
      expect(await ev(`document.querySelector(".reject-form input[type=checkbox]").disabled`)).toBe(true);
      await fits();
    }, 30_000);
  }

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

const inboxToken = "phone-inbox-token";
const leadToken = "phone-lead-token";

/** A workspace with two pending actions requested by dev-a: a medium-risk comment and a high-risk delete. */
async function seedInbox(root: string) {
  mkdirSync(join(root, ".mivu"), { recursive: true });
  writeFileSync(join(root, ".mivu", "skill-policy.json"), JSON.stringify({ schemaVersion: 1, workspaces: { acme: [
    { id: "dev-a", role: "contributor", tokenEnv: "MIVU_PHONE_DEV", hostTokenEnv: "MIVU_PHONE_DEV_HOST" },
    { id: "lead", role: "reviewer", tokenEnv: "MIVU_PHONE_LEAD", hostTokenEnv: "MIVU_PHONE_LEAD_HOST" }] } }));
  const sha = "d".repeat(64);
  const base = { baseUrlEnv: "MIVU_PHONE_HOST_URL", bearerTokenEnv: "MIVU_PHONE_BINDING" };
  const body = { type: "object", required: ["text"], additionalProperties: false, properties: { text: { type: "string" } } };
  const writes = {
    commentCreate: { method: "POST", path: "/repos/{repo}/issues/{id}/comments", ...base, query: [], body, risk: "medium", reviewerRequired: false },
    repoDelete: { method: "DELETE", path: "/repos/{repo}", ...base, query: [], risk: "high", reviewerRequired: false },
  };
  const approval = (name: keyof typeof writes, risk: "medium" | "high") => ({ source: { path: "openapi.json", sha256: sha }, binding: writes[name],
    inputs: [], auth: { fingerprint: sha, schemes: ["Token"], mappedBearer: null },
    write: { suggestedRisk: risk, riskSource: "method", risk, reviewerRequired: false } });
  writeFileSync(join(root, ".mivu", "bindings.json"), JSON.stringify({ schemaVersion: 1, tools: {}, writes,
    contractSync: { revision: "r1", approvals: { commentCreate: approval("commentCreate", "medium"), repoDelete: approval("repoDelete", "high") } } }));
  const actor = { id: "dev-a", role: "contributor" as const, hostTokenEnv: "MIVU_PHONE_DEV_HOST" };
  await proposeAction(root, "acme", actor, "run-phone-1", "commentCreate", { repo: "mivu", id: "7", body: { text: "Stale." } });
  await proposeAction(root, "acme", actor, "run-phone-2", "repoDelete", { repo: "mivu" });
  await seedLearning(root);
}

/**
 * A finished run, a skill proposal drafted from its correction (two rounds, a revision of an active skill, one copied
 * value to resolve), a paused schedule whose last job had refused writes, an active read-only schedule, and one destination.
 */
async function seedLearning(root: string) {
  const lead = { id: "lead", role: "reviewer" as const };
  const known = addFact({ root, workspace: "acme", actor: { id: "dev-a", role: "contributor" } }, { scope: "user", text: "dev-a reviews the mobile repo." });
  const ops = openOperations(root, "acme");
  let scheduleId: string;
  try {
    const at = new Date().toISOString();
    ops.saveRun("run-phone-3", { id: "run-phone-3", workspace: "acme", actor: "dev-a", question: "Which issues in mivu have been idle for more than a month?",
      status: "completed", answer: "Issue 7 is open and was last updated by alice@example.com.", startedAt: at, finishedAt: at, steps: [],
      skills: [{ skill: "issue-status", proposalId: "seed", revision: 1 }],
      memory: { facts: [{ id: known.id, scope: "user", text: known.text }, { id: "fact-erased", scope: "user", removed: true }],
        leftOut: { user: 0, workspace: 0 } } });
  } finally { ops.close(); }
  const schedules = automations(root, "acme");
  scheduleId = (await schedules.propose("dev-a", "Label issues idle for 40 days as stale", 1440, ["commentCreate"])).id;
  await schedules.activate(scheduleId, "lead");
  await schedules.pause(scheduleId, "20 of this schedule's actions are waiting for a decision (limit 20).");
  await schedules.activate((await schedules.propose("dev-a", "Summarise issues opened today", 60, [])).id, "lead");
  const correction = correctRun(root, "acme", { id: "dev-a", role: "contributor" }, "run-phone-3", "Issues idle for 40 days are stale, not 30.");
  // A confirmed workspace fact and a fact the agent proposed about dev-a, with a copied value to keep or remove.
  addFact({ root, workspace: "acme", actor: lead }, { scope: "workspace", text: "The mivu repository counts staleness from the last comment." });
  addFact({ root, workspace: "acme", actor: { id: "dev-a", role: "contributor" } }, { scope: "user", text: "dev-a's lead is alice@example.com.",
    source: { kind: "model", runId: "run-phone-3" }, highlights: [{ value: "alice@example.com", source: "getIssue" }] });
  await destinationAction(root, "acme", lead, "add", { name: "ops", url: "https://hooks.example.com/mivu", events: ["notification.approved", "action.waiting"] });

  // A passing draft stays within the 20% growth limit, so the report never shows a passing round that grew more.
  const seed = "# issue-status\nSay whether an issue is stale. Issues idle for 30 days are stale. Name the person who last updated it.";
  const draft = "# issue-status\nSay whether an issue is stale. Issues idle for 40 days are stale. Name the assignee, alice@example.com.";
  const store = openSkillStore(root, "acme");
  let baseId: string, proposalId: string;
  try {
    baseId = store.propose("issue-status", seed, "Seed.", "lead").id;
    store.decide(baseId, "approved", "lead", null);
    proposalId = store.propose("issue-status", draft, "Issues idle for 40 days are stale, not 30.", "dev-a").id;
  } finally { store.close(); }
  recordLearning(root, "acme", { proposalId, correctionId: correction.id, draft, fixCase: { id: "fix", question: "Is issue 7 stale?", fixtures: [], expect: { judge: "40 days" } },
    steps: [{ tool: "getIssue", args: {}, status: "completed", result: { assignee: "alice@example.com" } }] as never });
  const fix = (before: boolean, after: boolean) => ({ id: "fix", question: "Which issues in mivu have been idle for more than a month?", baselinePassed: before, candidatePassed: after,
    failures: after ? [] : ["judged: still uses 30 days"], judged: { pass: after, reason: "Checked." }, answer: null, steps: [] });
  const variation = (after: boolean) => ({ id: "v1", question: "Is issue 7 stale yet?", baselinePassed: false, candidatePassed: after, failures: after ? [] : ["judged: no"], answer: null, steps: [] });
  const heldOut = [{ id: "closed-issue", baselinePassed: true, candidatePassed: true, regressed: false }];
  const round = (after: boolean, size: number) => ({ draft, passed: after, violations: [], size: { before: seed.length, after: size, change: size - seed.length, growth: (size - seed.length) / seed.length },
    cases: { fix: fix(false, after), variations: [variation(after)], heldOut }, cost: { inputTokens: 2140, outputTokens: 310, usd: 0.0041 } });
  const record = { id: "d-phone", workspace: "acme", correctionId: correction.id, status: "proposed", proposalId, skill: "issue-status",
    revises: { skill: "issue-status", proposalId: baseId, revision: 1 }, variations: { suggested: [], accepted: ["v1"] }, createdBy: "dev-a",
    createdAt: new Date().toISOString(), model: "scripted", rounds: [round(false, seed.length + 4), round(true, draft.length)] };
  const db = new Database(join(root, ".mivu", "operations.sqlite"));
  try {
    db.run("CREATE TABLE IF NOT EXISTS skill_drafts (id TEXT PRIMARY KEY, workspace TEXT NOT NULL, correctionId TEXT NOT NULL, proposalId TEXT, record TEXT NOT NULL)");
    db.run("INSERT INTO skill_drafts (id, workspace, correctionId, proposalId, record) VALUES (?, ?, ?, ?, ?)", [record.id, "acme", correction.id, proposalId, JSON.stringify(record)]);
  } finally { db.close(); }
}
