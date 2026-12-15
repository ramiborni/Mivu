// Studio's 0.3 and 0.4 controls in a real (happy-dom) DOM against a stubbed /api: each control sends the Studio action the
// server implements (see studio-actions.test.ts) and shows the result, or the server's reason when it is blocked.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

let act: typeof import("react").act;
let root: import("react-dom/client").Root;
let container: HTMLElement;
let sent: any[] = [];
let handle: (body: any) => { status?: number; data: unknown } | undefined;
const realFetch = globalThis.fetch;

beforeAll(async () => {
  GlobalRegistrator.register({ width: 1280, height: 900 });
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  act = (await import("react")).act;
});
afterAll(async () => {
  delete (globalThis as any).IS_REACT_ACT_ENVIRONMENT;
  await GlobalRegistrator.unregister();
});

const now = new Date().toISOString();
const run = { id: "run-1", workspace: "acme", actor: "dev-a", question: "Is issue 7 stale?", status: "completed", answer: "Issue 7 is open.",
  startedAt: now, finishedAt: now, steps: [], skills: [{ skill: "issue-status", proposalId: "p-0", revision: 1 }], blocked: { correct: null as string | null } };
const round = { draft: "Idle 40 days means stale.", passed: true, violations: [], size: { before: 80, after: 84, change: 4, growth: 0.05 },
  cases: { fix: { id: "fix", question: "Is issue 7 stale?", baselinePassed: false, candidatePassed: true, failures: [], answer: "Issue 7 is stale.", judged: { pass: true } },
    variations: [{ id: "v1", question: "Has issue 7 gone stale?", baselinePassed: false, candidatePassed: false, failures: ["judged: still says open"], answer: null },
      { id: "v2", question: "Is issue 7 idle?", baselinePassed: false, candidatePassed: false, failures: ["inconclusive: No verdict: model_error."], answer: null, judged: {}, inconclusive: true }],
    heldOut: [{ id: "h-1", baselinePassed: true, candidatePassed: true, regressed: false, failures: { before: [], after: [] } },
      { id: "h-2", baselinePassed: false, candidatePassed: false, regressed: false, failures: { before: ["answer lacks: retired"], after: ["answer includes: open"] } }] },
  cost: { inputTokens: 1200, outputTokens: 300, usd: null } };
const draftRecord = { id: "d-1", correctionId: "c-1", status: "proposed", proposalId: "p-1", skill: "issue-status",
  revises: { skill: "issue-status", proposalId: "p-0", revision: 1 }, createdBy: "dev-a", createdAt: now, model: "scripted", rounds: [round] };
const proposal = { id: "p-1", skill: "issue-status", draft: "Say whether the issue is stale. Idle 40 days means stale. Name alice@example.com.",
  correction: "Issues idle for 40 days are stale.", proposedBy: "dev-a", proposedAt: now, baseRevision: 1, revision: null, status: "pending",
  decidedBy: null, decidedAt: null, replays: [], drafts: [draftRecord], baseDraft: "Say whether the issue is stale. Issues idle for 30 days are stale.",
  learning: { proposalId: "p-1", correctionId: "c-1", highlights: [{ id: "h1", value: "alice@example.com", source: "getIssue (step 1) result.assignee", decision: null, decidedBy: null }] },
  blocked: { approve: "Resolve each highlighted value with keep or remove before approval: h1 \"alice@example.com\".", promote: "Only an approved proposal can be promoted.", highlight: null } };
const action = { id: "a-1", workspace: "acme", runId: "run-2", operation: "commentCreate", method: "POST", path: "/repos/mivu/issues/7/comments",
  body: { text: "Stale." }, risk: "medium", reviewerRequired: false, requestedBy: "dev-a", state: "pending", createdAt: now,
  expiresAt: new Date(Date.now() + 3600_000).toISOString(), decidedBy: null, decidedAt: null, note: null, receipt: null, reconciliation: null,
  trace: [], duplicateOf: [], duplicates: [], blocked: { approve: null, reject: null, reconcile: "Only an uncertain action can be reconciled." } };
const schedule = { id: "s-1", owner: "dev-a", question: "Label stale issues", everyMinutes: 60, status: "paused", nextDueAt: null, nextRunAt: null,
  pausedReason: "20 of this schedule's actions are waiting for a decision (limit 20).", pausedAt: now, writes: ["commentCreate"], writesApprovedBy: "lead-a",
  writesApprovedAt: now, destination: null, proposedDestination: null,
  blocked: { resume: null as string | null, run: "Only an active schedule can run; this one is a draft or paused." as string | null } };
const job = { id: "j-1", automationId: "s-1", dueAt: Date.now(), state: "actions_proposed", runId: null, notification: null, decidedBy: null, decidedAt: null,
  receipt: null, actionIds: ["a-1"], refusals: [{ operation: "issueDelete", reason: "write_not_allowed" }, { operation: "commentCreate", reason: "skipped_duplicate" }] };
const destination = { name: "ops", url: "https://example.com/hook", events: ["action.waiting"], allowPrivate: false, createdBy: "lead-a", createdAt: now, previousSecretExpiresAt: null };

function overview(role: "contributor" | "reviewer", patch: Record<string, unknown> = {}) {
  return { workspace: "acme", actor: { id: role === "reviewer" ? "lead-a" : "dev-a", role }, tools: ["getIssue"], proposals: [proposal],
    active: [{ skill: "issue-status", proposalId: "p-0", revision: 1, draft: "# issue-status\nSay whether the issue is stale." }],
    health: [{ skill: "issue-status", proposalId: "p-0", revision: 1, runs: 4, corrections: 2, towardDraft: { corrections: 2, threshold: 3 } }],
    facts: [], threshold: 3, draftingJobs: [], runs: [run], actions: [action], schedules: [schedule], jobs: [job],
    destinations: role === "reviewer" ? [destination] : [], blocked: { destinations: role === "reviewer" ? null : "A workspace reviewer must make this decision." }, ...patch };
}

async function start(role: "contributor" | "reviewer", routes: (body: any) => { status?: number; data: unknown } | undefined, patch: Record<string, unknown> = {}) {
  sessionStorage.clear();
  sessionStorage.setItem("mivu.studio.connections", JSON.stringify([{ workspace: "acme", token: "t", actor: role === "reviewer" ? "lead-a" : "dev-a", role }]));
  handle = (body) => body.action === "overview" ? { data: overview(role, patch) } : routes(body);
  container = document.createElement("div");
  document.body.appendChild(container);
  const [{ createRoot }, { createElement }, { App }] = await Promise.all([import("react-dom/client"), import("react"), import("../studio/App")]);
  root = createRoot(container);
  await act(async () => root.render(createElement(App)));
  await settle();
}

beforeEach(() => {
  sent = [];
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    sent.push(body);
    const reply = handle(body) ?? { status: 400, data: { error: "invalid_action" } };
    return new Response(JSON.stringify(reply.data), { status: reply.status ?? 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  globalThis.fetch = realFetch;
});

const settle = () => act(async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0)); });
const buttons = () => [...document.querySelectorAll<HTMLButtonElement>("button")];
const button = (text: string) => {
  const found = buttons().find((b) => b.textContent!.trim().startsWith(text));
  if (!found) throw new Error("no button " + text + " in: " + buttons().map((b) => b.textContent).join(" | "));
  return found;
};
const click = async (text: string) => { await act(async () => button(text).click()); await settle(); };
const nav = (label: string) => click(label);
const type = async (el: HTMLInputElement | HTMLTextAreaElement, value: string) => {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")!.set!;
    setter.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
const submit = async (form: HTMLFormElement) => { await act(async () => form.requestSubmit()); await settle(); };
const last = (action: string) => sent.filter((b) => b.action === action).at(-1);
const text = () => document.body.textContent ?? "";

describe("Correct this", () => {
  test("drafts from the correction and links to the proposal", async () => {
    await start("contributor", (body) => body.action === "run-correct"
      ? { data: { id: "c-1", runId: "run-1", correction: body.correction, author: "dev-a", draft: draftRecord } } : undefined);
    await act(async () => document.querySelector<HTMLButtonElement>(".history-item")!.click());
    await click("Correct this");
    const form = document.querySelector<HTMLFormElement>(".correct-form")!;
    await type(form.querySelector("textarea")!, "Issues idle for 40 days are stale.");
    await submit(form);
    expect(last("run-correct")).toEqual({ workspace: "acme", action: "run-correct", id: "run-1", correction: "Issues idle for 40 days are stale." });
    expect(document.querySelector(".draft-outcome")!.textContent).toContain("Drafted issue-status after 1 round");
    await click("Review proposal");
    expect(last("skill-show")).toMatchObject({ id: "p-1" });
  });

  test("a drafting error says the correction was saved; a refused request keeps the text", async () => {
    let refuse = true;
    await start("contributor", (body) => body.action !== "run-correct" ? undefined : refuse
      ? { status: 400, data: { error: "invalid_correction", message: "Supply a correction of 1 to 2000 characters." } }
      : { data: { id: "c-2", runId: "run-1", correction: body.correction, author: "dev-a", draft: null, draftError: { error: "model_budget_exceeded", message: "The model spending cap is reached." } } });
    await act(async () => document.querySelector<HTMLButtonElement>(".history-item")!.click());
    await click("Correct this");
    const form = document.querySelector<HTMLFormElement>(".correct-form")!;
    await type(form.querySelector("textarea")!, "Wrong label.");
    await submit(form);
    expect(document.querySelector(".correct-form .field-error")!.textContent).toBe("Supply a correction of 1 to 2000 characters.");
    expect(document.querySelector<HTMLTextAreaElement>(".correct-form textarea")!.value).toBe("Wrong label.");
    refuse = false;
    await submit(document.querySelector<HTMLFormElement>(".correct-form")!);
    expect(text()).toContain("Correction saved; drafting stopped");
    expect(text()).toContain("The model spending cap is reached.");
  });

  test("another member's run shows Correct this disabled with the reason", async () => {
    await start("contributor", () => undefined, { runs: [{ ...run, actor: "dev-b", blocked: { correct: "Only the run's requester or a workspace reviewer may correct this run." } }] });
    await act(async () => document.querySelector<HTMLButtonElement>(".history-item")!.click());
    expect(button("Correct this").disabled).toBe(true);
    expect(text()).toContain("Only the run's requester or a workspace reviewer may correct this run.");
  });
});

describe("rejecting a pending action", () => {
  test("sends the reason, the suggested body and Draft a skill, which is off by default and needs a reason", async () => {
    await start("reviewer", (body) => body.action === "action-reject"
      ? { data: { ...action, state: "rejected", correctionId: "c-3", draft: { ...draftRecord, status: "no_pass", proposalId: null } } } : undefined);
    await nav("Pending actions");
    await click("Reject…");
    const form = document.querySelector<HTMLFormElement>(".reject-form")!;
    const draft = form.querySelector<HTMLInputElement>("input[type=checkbox]")!;
    expect(draft.checked).toBe(false);
    expect(draft.disabled).toBe(true);
    const [reason, body] = form.querySelectorAll("textarea");
    await type(reason, "Say why it is stale.");
    await type(body, '{"text":"Stale: no activity for 40 days."}');
    expect(draft.disabled).toBe(false);
    await act(async () => draft.click());
    await submit(form);
    expect(last("action-reject")).toEqual({ workspace: "acme", action: "action-reject", id: "a-1", note: "Say why it is stale.",
      suggestedBody: { text: "Stale: no activity for 40 days." }, draft: true });
    expect(document.querySelector(".draft-outcome")!.textContent).toContain("No passing draft after 1 round");
  });

  test("with Draft a skill and no suggested body, the reason can judge the write's content", async () => {
    await start("reviewer", (body) => body.action === "action-reject" ? { data: { ...action, state: "rejected", correctionId: "c-4", draft: draftRecord } } : undefined);
    await nav("Pending actions");
    await click("Reject…");
    const form = document.querySelector<HTMLFormElement>(".reject-form")!;
    await type(form.querySelector("textarea")!, "Too informal.");
    await act(async () => form.querySelector<HTMLInputElement>("input[type=checkbox]")!.click());
    const judge = form.querySelectorAll<HTMLInputElement>("input[type=checkbox]")[1];
    expect(judge.disabled).toBe(false);
    await act(async () => judge.click());
    await submit(form);
    expect(last("action-reject")).toEqual({ workspace: "acme", action: "action-reject", id: "a-1", note: "Too informal.", draft: true, judge: true });
  });

  test("a plain rejection sends no draft flag, and bad JSON is caught before sending", async () => {
    await start("reviewer", (body) => body.action === "action-reject" ? { data: { ...action, state: "rejected" } } : undefined);
    await nav("Pending actions");
    await click("Reject…");
    const form = document.querySelector<HTMLFormElement>(".reject-form")!;
    await type(form.querySelectorAll("textarea")[1], "{nope");
    await submit(form);
    expect(text()).toContain("The suggested body is not valid JSON.");
    expect(last("action-reject")).toBeUndefined();
    await type(form.querySelectorAll("textarea")[1], "");
    await submit(form);
    expect(last("action-reject")).toEqual({ workspace: "acme", action: "action-reject", id: "a-1" });
  });
});

describe("a skill proposal drafted from a correction", () => {
  test("shows each round with cost, size and per-case results, the diff, and highlights to keep or remove before approval", async () => {
    await start("reviewer", (body) => body.action === "skill-show" ? { data: proposal }
      : body.action === "skill-highlight" ? { data: { ...proposal.learning, highlights: [{ ...proposal.learning.highlights[0], decision: body.decision, decidedBy: "lead-a" }] } } : undefined);
    await nav("Skills");
    await act(async () => document.querySelector<HTMLButtonElement>(".table-row")!.click());
    await settle();
    const report = document.querySelector("[aria-label='Drafting report']")!;
    expect(report.textContent).toContain("Round 1");
    expect(report.textContent).toContain("1,200 in / 300 out tokens");
    expect(report.textContent).toContain("80 → 84 characters (+4, +5%)");
    expect([...report.querySelectorAll(".case-kind")].map((e) => e.textContent)).toEqual(["fix", "variation", "variation", "held-out", "held-out"]);
    // A held-out case shows why it failed, before and after.
    expect(report.textContent).toContain("before: answer lacks: retired");
    expect(report.textContent).toContain("after: answer includes: open");
    expect(report.textContent).toContain("judged");
    expect(report.querySelector("[aria-label='after: inconclusive']")).not.toBeNull();
    expect([...report.querySelectorAll(".chip")].map((e) => e.textContent)).toContain("inconclusive");
    expect(report.querySelector("[aria-label='before: failed']")).not.toBeNull();
    // The tick columns are labelled, and no empty Replay heading sits above the report.
    expect([...report.querySelectorAll(".round-cols .tick-col")].map((e) => e.textContent)).toEqual(["before", "after"]);
    expect(report.previousElementSibling?.textContent).not.toBe("Replay");
    expect(document.querySelector(".diff .removed")!.textContent).toContain("30 days");
    expect(document.querySelector(".diff .added")!.textContent).toContain("40 days");
    expect(button("Approve skill").disabled).toBe(true);
    expect(text()).toContain("Resolve each highlighted value");
    await click("Keep");
    expect(last("skill-highlight")).toEqual({ workspace: "acme", action: "skill-highlight", id: "p-1", highlight: "h1", decision: "keep" });
  });

  test("an approved proposal shows the promotion gate's refusal reason", async () => {
    const approved = { ...proposal, status: "approved", blocked: { ...proposal.blocked, approve: "The proposal is already decided.", promote: "Promotion refused: held-out case h-2 regresses." } };
    await start("reviewer", (body) => body.action === "skill-show" ? { data: approved } : undefined, { proposals: [approved] });
    await nav("Skills");
    await act(async () => document.querySelector<HTMLButtonElement>(".table-row")!.click());
    await settle();
    expect(button("Promote skill").disabled).toBe(true);
    expect(text()).toContain("Promotion refused: held-out case h-2 regresses.");
  });

  test("active skills show their health", async () => {
    await start("contributor", () => undefined);
    await nav("Skills");
    expect(document.querySelector(".health")!.textContent).toBe("4 runs · 2 corrections · 2 of 3 toward a draft");
  });
});

describe("automations and destinations", () => {
  test("a paused schedule shows its allowlist and reason and resumes; jobs list refused and skipped writes", async () => {
    await start("contributor", (body) => body.action === "automation-resume" ? { data: { ...schedule, status: "active" } } : undefined);
    await nav("Automations");
    const card = document.querySelector(".schedule")!;
    expect(card.textContent).toContain("commentCreate");
    expect(card.textContent).toContain("approved by lead-a");
    expect(card.textContent).toContain("20 of this schedule's actions are waiting");
    expect(document.querySelector("[aria-label='Writes not proposed']")!.textContent).toBe("issueDeleterefused: not on the allowlistcommentCreateskipped duplicate");
    await click("Resume");
    expect(last("automation-resume")).toEqual({ workspace: "acme", action: "automation-resume", id: "s-1" });
  });

  test("Run now runs an active schedule for its owner and refreshes; a paused one is disabled with the reason (#59)", async () => {
    const active = { ...schedule, status: "active", pausedReason: null, pausedAt: null, blocked: { resume: "The schedule is not paused.", run: null } };
    await start("contributor", (body) => body.action === "automation-run" ? { data: { ...job, id: "j-2", state: "waiting_approval", actionIds: [], refusals: [] } } : undefined,
      { schedules: [active, { ...schedule, id: "s-2" }] });
    await nav("Automations");
    const [runActive, runPaused] = buttons().filter((b) => b.textContent!.trim() === "Run now");
    expect(runPaused.disabled).toBe(true);
    expect(text()).toContain("Only an active schedule can run; this one is a draft or paused.");
    expect(runActive.disabled).toBe(false);
    await act(async () => runActive.click());
    await settle();
    expect(last("automation-run")).toEqual({ workspace: "acme", action: "automation-run", id: "s-1" });
    expect(sent.filter((b) => b.action === "overview").length).toBeGreaterThan(1);
  });

  test("Run now is disabled with the reason for a member who is not the owner or a reviewer (#59)", async () => {
    const reason = "Only the schedule's owner or a workspace reviewer may run it now.";
    await start("contributor", () => undefined, { schedules: [{ ...schedule, status: "active", blocked: { resume: "The schedule is not paused.", run: reason } }] });
    await nav("Automations");
    expect(button("Run now").disabled).toBe(true);
    expect(button("Run now").title).toBe(reason);
    expect(text()).toContain(reason);
  });

  test("Resume is disabled with the reason for another member, and destinations explain they are for reviewers", async () => {
    await start("contributor", () => undefined, { schedules: [{ ...schedule, blocked: { resume: "Only the schedule's owner or a workspace reviewer may resume it." } }] });
    await nav("Automations");
    expect(button("Resume").disabled).toBe(true);
    expect(text()).toContain("Only the schedule's owner or a workspace reviewer may resume it.");
    expect(document.querySelector("[aria-label='Destinations']")!.textContent).toContain("A workspace reviewer must make this decision.");
    expect(document.querySelector(".dest-form")).toBeNull();
  });

  test("a reviewer adds a destination and sees the secret once, rotates it, and removes after confirming", async () => {
    await start("reviewer", (body) => body.action === "destination-add" ? { data: { ...destination, name: body.name, url: body.url, events: body.events, secret: "whsec_new" } }
      : body.action === "destination-rotate" ? { data: { ...destination, secret: "whsec_rotated", previousSecretExpiresAt: now } }
      : body.action === "destination-remove" ? { data: { name: body.name, removed: true } } : undefined);
    await nav("Automations");
    const form = document.querySelector<HTMLFormElement>(".dest-form")!;
    const [name, url] = form.querySelectorAll("input:not([type=checkbox])") as unknown as HTMLInputElement[];
    await type(name, "alerts");
    await type(url, "https://hooks.example.com/mivu");
    await act(async () => form.querySelectorAll<HTMLInputElement>("input[type=checkbox]")[1].click());
    await submit(form);
    expect(last("destination-add")).toEqual({ workspace: "acme", action: "destination-add", name: "alerts", url: "https://hooks.example.com/mivu", events: ["notification.approved", "action.waiting"] });
    expect(document.querySelector(".secret-value")!.textContent).toBe("whsec_new");
    await click("Done");
    expect(document.querySelector(".secret")).toBeNull();
    await click("Rotate secret");
    expect(last("destination-rotate")).toEqual({ workspace: "acme", action: "destination-rotate", name: "ops" });
    expect(document.querySelector(".secret-value")!.textContent).toBe("whsec_rotated");
    await click("Remove");
    expect(last("destination-remove")).toBeUndefined();
    await click("Remove ops");
    expect(last("destination-remove")).toEqual({ workspace: "acme", action: "destination-remove", name: "ops" });
  });
});

const blocks = { confirm: null, reject: null, highlight: null, edit: null, remove: null };
const fact = (patch: Record<string, unknown> = {}) => ({ id: "fact-1", scope: "user", userId: "dev-a", text: "I prefer short answers.", state: "confirmed",
  source: { kind: "person" }, createdBy: "dev-a", createdAt: now, updatedAt: now, blocked: { ...blocks, confirm: "Only a proposed fact can be confirmed or rejected.", reject: "Only a proposed fact can be confirmed or rejected." }, ...patch });

describe("memory and automatic drafting (0.4)", () => {
  test("the Memory page adds a fact about yourself, edits one, and shows its history", async () => {
    let facts = [fact()];
    await start("contributor", (body) => body.action === "memory-list" ? { data: { facts } }
      : body.action === "memory-add" ? (facts = [fact({ id: "fact-2", text: body.text }), ...facts], { data: facts[0] })
      : body.action === "memory-edit" ? { data: fact({ id: body.id, text: body.text }) }
      : body.action === "memory-history" ? { data: { ...fact(), history: [{ event: "added", actor: "dev-a", at: now, text: "I prefer short answers." }, { event: "confirmed", actor: "dev-a", at: now }] } }
      : undefined);
    await nav("Memory");
    const form = document.querySelector<HTMLFormElement>(".add-fact")!;
    await type(form.querySelector("textarea")!, "I work on the mobile app.");
    await submit(form);
    expect(last("memory-add")).toEqual({ workspace: "acme", action: "memory-add", scope: "user", text: "I work on the mobile app." });
    expect(text()).toContain("Remembered.");
    expect([...document.querySelectorAll("[aria-label='About you'] .fact-text")].map((p) => p.textContent)).toEqual(["I work on the mobile app.", "I prefer short answers."]);
    const item = [...document.querySelectorAll(".memory .fact")].find((li) => li.textContent!.includes("I prefer short answers."))!;
    await act(async () => [...item.querySelectorAll("button")].find((b) => b.textContent === "Edit")!.click());
    await type(item.querySelector("textarea")!, "I prefer short answers with links.");
    await submit(item.querySelector("form")!);
    expect(last("memory-edit")).toEqual({ workspace: "acme", action: "memory-edit", id: "fact-1", text: "I prefer short answers with links." });
    await act(async () => [...document.querySelectorAll<HTMLButtonElement>(".memory .fact button")].filter((b) => b.textContent === "History")[1].click());
    await settle();
    expect([...document.querySelectorAll(".fact-history li")].map((li) => li.textContent!.split(" by ")[0])).toEqual(["added", "confirmed"]);
  });

  test("a proposed fact in the inbox needs each copied value resolved before Confirm", async () => {
    const proposed = fact({ state: "proposed", source: { kind: "model", runId: "run-1" },
      highlights: [{ id: "h1", value: "alice@example.com", source: "getIssue", decision: null, decidedBy: null }],
      blocked: { ...blocks, confirm: "Keep or remove each highlighted value before confirming." } });
    await start("contributor", (body) => body.action === "memory-highlight" ? { data: { ...proposed, highlights: [], blocked: blocks } }
      : body.action === "memory-confirm" ? { data: { ...proposed, state: "confirmed" } } : undefined, { facts: [proposed] });
    expect([...document.querySelectorAll(".nav-item")].find((b) => b.textContent!.includes("Memory"))!.querySelector(".badge")!.textContent).toBe("1");
    await nav("Pending actions");
    const card = document.querySelector("[aria-label='Facts to confirm'] .fact")!;
    expect(card.textContent).toContain("proposed by the agent in run run-1");
    expect(button("Confirm").disabled).toBe(true);
    expect(card.querySelector(".blocked-reason")!.textContent).toBe("Keep or remove each highlighted value before confirming.");
    await act(async () => [...card.querySelectorAll<HTMLButtonElement>(".highlight button")].find((b) => b.textContent === "Keep")!.click());
    await settle();
    expect(last("memory-highlight")).toEqual({ workspace: "acme", action: "memory-highlight", id: "fact-1", highlight: "h1", decision: "keep" });
  });

  test("a run lists the remembered facts it used and marks erased ones", async () => {
    const remembered = { ...run, memory: { facts: [{ id: "fact-1", scope: "user", text: "I prefer short answers.", now: "confirmed" },
      { id: "fact-0", scope: "workspace", text: "Old rule.", now: "removed" }, { id: "fact-9", scope: "user", removed: true, now: "erased" }], leftOut: { user: 0, workspace: 2 } } };
    await start("contributor", () => undefined, { runs: [remembered] });
    await act(async () => document.querySelector<HTMLButtonElement>(".history-list button.history-item")!.click());
    await settle();
    const facts = document.querySelector(".run-facts")!;
    expect(facts.querySelector("summary")!.textContent).toBe("3 remembered facts used");
    expect([...facts.querySelectorAll("li")].map((li) => [li.className, li.textContent])).toEqual([
      ["", "userI prefer short answers."], ["gone", "workspaceOld rule.removed since"], ["gone", "userText erasederased"]]);
    expect(facts.textContent).toContain("2 more confirmed facts were left out by the prompt limits.");
  });

  test("a reviewer sets the drafting threshold; a member sees it without the form", async () => {
    await start("reviewer", (body) => body.action === "threshold-set" ? { data: { threshold: body.threshold, updatedBy: "lead-a" } } : undefined);
    await nav("Skills");
    const form = document.querySelector<HTMLFormElement>(".threshold")!;
    expect(form.querySelector("strong")!.textContent).toBe("3");
    await type(form.querySelector("input")!, "5");
    await submit(form);
    expect(last("threshold-set")).toEqual({ workspace: "acme", action: "threshold-set", threshold: 5 });
    await act(async () => root.unmount());
    container.remove();
    await start("contributor", () => undefined, { threshold: 0 });
    await nav("Skills");
    expect(document.querySelector(".threshold")!.textContent).toContain("Automatic drafting is off.Only a workspace reviewer can change this.");
    expect(document.querySelector(".threshold input")).toBeNull();
  });

  test("an automatic proposal shows its credit and source corrections; one becomes a user fact", async () => {
    const auto = { ...proposal, proposedBy: "mivu (2 corrections)", corrections: [
      { id: "c-1", runId: "run-1", source: "run", correction: "Issues idle for 40 days are stale.", author: "dev-a", createdAt: now, question: "Is issue 7 stale?",
        blocked: { user: null, workspace: "Only a workspace reviewer may turn a correction into a workspace fact." } },
      { id: "c-2", runId: "run-3", source: "rejection", correction: "Count from the last comment.", author: "dev-b", createdAt: now, question: null,
        blocked: { user: "Only the run's requester or a workspace reviewer may turn this correction into a fact.", workspace: "Only a workspace reviewer may turn a correction into a workspace fact." } }] };
    await start("contributor", (body) => body.action === "skill-show" ? { data: auto }
      : body.action === "correction-fact" ? { data: { fact: fact({ state: "proposed" }) } } : undefined, { proposals: [auto] });
    await nav("Skills");
    await act(async () => document.querySelector<HTMLButtonElement>(".table-row")!.click());
    await settle();
    expect(document.querySelector(".detail-title")!.textContent).toContain("Automatic draft");
    expect(text()).toContain("Proposed by mivu (2 corrections)");
    const section = document.querySelector("[aria-label='Source corrections']")!;
    expect(section.querySelector("h3")!.textContent).toBe("Drafted from 2 corrections");
    const [mine, theirs] = [...section.querySelectorAll<HTMLElement>(".fact")];
    expect(theirs.querySelector("button")!.disabled).toBe(true);
    expect(theirs.textContent).toContain("Only the run's requester or a workspace reviewer may turn this correction into a fact.");
    await act(async () => mine.querySelector("button")!.click());
    expect(mine.querySelector<HTMLButtonElement>("[aria-pressed='true']")!.textContent).toBe("The requester");
    expect(mine.querySelector<HTMLButtonElement>("[aria-pressed='false']")!.disabled).toBe(true);
    await submit(mine.querySelector("form")!);
    expect(last("correction-fact")).toEqual({ workspace: "acme", action: "correction-fact", id: "c-1", scope: "user", text: "Issues idle for 40 days are stale." });
  });
});
