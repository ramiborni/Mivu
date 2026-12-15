// Studio's pending-action API, called as each workspace role. Studio uses the same functions as `mivu action`.
import { expect, test } from "bun:test";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withEnv } from "./runtime-harness";
import { skillsLine, startScriptedModel, type Reply, type Turn } from "./scripted-model";
import { startStudio } from "../src/studio";
import { createHash } from "node:crypto";
import { openSkillStore } from "../src/skill-store";
import { openOperations } from "../src/operations";
import type { ContractApproval, RiskLevel } from "../src/binding-registry";

const sha = "c".repeat(64);
const base = { baseUrlEnv: "TEST_SA_HOST_URL", bearerTokenEnv: "TEST_SA_BINDING_TOKEN" };
const textBody = { type: "object", required: ["text"], additionalProperties: false, properties: { text: { type: "string" } } };
const bindings = {
  getIssue: { method: "GET", path: "/repos/{repo}/issues/{id}", ...base, query: [] },
  commentCreate: { method: "POST", path: "/repos/{repo}/issues/{id}/comments", ...base, query: [], body: textBody, risk: "medium", reviewerRequired: false },
  issueDelete: { method: "DELETE", path: "/repos/{repo}/issues/{id}", ...base, query: [], risk: "high", reviewerRequired: false },
} as const;

function approval(name: keyof typeof bindings, risk?: RiskLevel): ContractApproval {
  const write = risk ? { write: { suggestedRisk: risk, riskSource: "method" as const, risk, reviewerRequired: false } } : {};
  return { source: { path: "openapi.json", sha256: sha }, binding: bindings[name] as never, inputs: [], auth: { fingerprint: sha, schemes: ["Token"], mappedBearer: null }, ...write };
}

const tokens = { requester: "sa-dev-a", contributor: "sa-dev-b", reviewer: "sa-lead" };
type Api = (who: keyof typeof tokens, body: Record<string, unknown>) => Promise<{ status: number; data: any }>;

const writeArgs = { commentCreate: { repo: "mivu", id: "7", body: { text: "Stale." } }, issueDelete: { repo: "mivu", id: "7" } } as const;

async function withStudio(write: "commentCreate" | "issueDelete", respond: (request: Request) => Response | Promise<Response>,
  run: (api: Api, propose: () => Promise<string>, sent: () => number, root: string, model: ReturnType<typeof startScriptedModel>) => Promise<void>,
  reply: (turn: Turn) => Reply | Response = () => ({ calls: [{ name: write, args: writeArgs[write] }] })) {
  const root = await mkdtemp(join(tmpdir(), "mivu-studio-actions-"));
  let writes = 0;
  const host = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 30, fetch(request) {
    if (request.method !== "GET") writes++;
    return respond(request);
  } });
  const model = startScriptedModel((turn) => reply(turn));
  let studio: ReturnType<typeof startStudio> | undefined;
  try {
    await mkdir(join(root, ".mivu"));
    await Bun.write(join(root, ".mivu", "skill-policy.json"), JSON.stringify({ schemaVersion: 1, workspaces: { "team-a": [
      { id: "dev-a", role: "contributor", tokenEnv: "TEST_SA_DEV_A", hostTokenEnv: "TEST_SA_DEV_A_HOST" },
      { id: "dev-b", role: "contributor", tokenEnv: "TEST_SA_DEV_B", hostTokenEnv: "TEST_SA_DEV_B_HOST" },
      { id: "lead-a", role: "reviewer", tokenEnv: "TEST_SA_LEAD", hostTokenEnv: "TEST_SA_LEAD_HOST" },
    ] } }));
    const { getIssue, commentCreate, issueDelete } = bindings;
    await Bun.write(join(root, ".mivu", "bindings.json"), JSON.stringify({
      schemaVersion: 1, tools: { getIssue }, writes: { commentCreate, issueDelete },
      contractSync: { revision: "r1", approvals: { getIssue: approval("getIssue"), commentCreate: approval("commentCreate", "medium"), issueDelete: approval("issueDelete", "high") } },
    }));
    await withEnv({
      TEST_SA_DEV_A: tokens.requester, TEST_SA_DEV_B: tokens.contributor, TEST_SA_LEAD: tokens.reviewer,
      TEST_SA_DEV_A_HOST: "dev-a-host", TEST_SA_DEV_B_HOST: "dev-b-host", TEST_SA_LEAD_HOST: "lead-host",
      TEST_SA_BINDING_TOKEN: "binding", MIVU_MODEL: "studio-actions-scripted", MIVU_MODEL_API_KEY: "unused",
      TEST_SA_HOST_URL: host.url.origin, MIVU_MODEL_BASE_URL: model.url,
    }, async () => {
      studio = startStudio(root, 0);
      const api: Api = async (who, body) => {
        const response = await fetch(new URL("/api", studio!.url), { method: "POST",
          headers: { "Content-Type": "application/json", Authorization: "Bearer " + tokens[who] },
          body: JSON.stringify({ workspace: "team-a", ...body }) });
        return { status: response.status, data: await response.json() };
      };
      const propose = async () => {
        const response = await fetch(new URL("/api", studio!.url), { method: "POST",
          headers: { "Content-Type": "application/json", Authorization: "Bearer " + tokens.requester },
          body: JSON.stringify({ workspace: "team-a", action: "run-stream", question: "Do it" }) });
        const lines = (await response.text()).trim().split("\n").map((line) => JSON.parse(line));
        const step = lines.find((line) => line.type === "step")?.step;
        expect(step).toMatchObject({ tool: write, status: "proposed" });
        return step.actionId as string;
      };
      await run(api, propose, () => writes, root, model);
    });
  } finally {
    studio?.stop(true);
    model.stop();
    host.stop(true);
    await rm(root, { recursive: true, force: true });
  }
}

test("the requester approves their own medium-risk action from Studio, which sends it and shows the receipt", async () => {
  await withStudio("commentCreate", () => Response.json({ id: 99 }, { status: 201 }), async (api, propose, sent) => {
    const id = await propose();
    const listed = await api("requester", { action: "action-list" });
    expect(listed.status).toBe(200);
    expect(listed.data.actions).toHaveLength(1);
    expect(listed.data.actions[0]).toMatchObject({ id, state: "pending", method: "POST", path: "/repos/mivu/issues/7/comments",
      body: { text: "Stale." }, risk: "medium", requestedBy: "dev-a", blocked: { approve: null, reject: null } });
    const other = await api("contributor", { action: "action-list" });
    expect(other.data.actions[0].blocked.approve).toBe("Only the requester or a workspace reviewer may approve this action.");
    expect((await api("contributor", { action: "action-approve", id })).status).toBe(403);
    expect(sent()).toBe(0);
    const approved = await api("requester", { action: "action-approve", id });
    expect(approved).toMatchObject({ status: 200, data: { state: "done", receipt: { status: 201, approvedBy: "dev-a" } } });
    const shown = await api("reviewer", { action: "action-show", id });
    expect(shown.data.trace.map((entry: any) => entry.event)).toEqual(["proposed", "approved", "receipt"]);
    expect(sent()).toBe(1);
  });
}, 30_000);

test("a high-risk action is blocked for the requester and other contributors, and a reviewer approves it", async () => {
  await withStudio("issueDelete", () => new Response(null, { status: 204 }), async (api, propose, sent) => {
    const id = await propose();
    const mine = (await api("requester", { action: "action-list" })).data.actions[0];
    expect(mine).toMatchObject({ risk: "high", blocked: { approve: "A workspace reviewer other than the requester must approve this action.", reject: null } });
    const denied = await api("requester", { action: "action-approve", id });
    expect(denied).toMatchObject({ status: 403, data: { error: "pending_action_review_denied" } });
    expect((await api("contributor", { action: "action-approve", id })).status).toBe(403);
    expect((await api("reviewer", { action: "action-list" })).data.actions[0].blocked.approve).toBeNull();
    expect(await api("reviewer", { action: "action-approve", id })).toMatchObject({ status: 200, data: { state: "done", decidedBy: "lead-a" } });
    expect(sent()).toBe(1);
  });
}, 30_000);

test("only the requester or a reviewer can reject, and a rejected action is never sent", async () => {
  await withStudio("commentCreate", () => Response.json({}), async (api, propose, sent) => {
    const first = await propose();
    expect((await api("contributor", { action: "action-list" })).data.actions[0].blocked.reject).toBe("Only the requester or a workspace reviewer may reject this action.");
    expect(await api("contributor", { action: "action-reject", id: first })).toMatchObject({ status: 403, data: { error: "pending_action_review_denied" } });
    expect(await api("requester", { action: "action-reject", id: first })).toMatchObject({ status: 200, data: { state: "rejected", decidedBy: "dev-a" } });
    const second = await propose();
    expect(await api("reviewer", { action: "action-reject", id: second, note: "Not now" })).toMatchObject({ status: 200, data: { state: "rejected", note: "Not now" } });
    const listed = (await api("requester", { action: "action-list" })).data.actions;
    expect(listed.every((action: any) => action.blocked.approve === "The action is no longer pending.")).toBe(true);
    expect(sent()).toBe(0);
  });
}, 30_000);

test("an uncertain action is reconciled by a reviewer only", async () => {
  let slow = true;
  await withStudio("commentCreate", async (request) => {
    if (request.method === "GET") return Response.json({ id: 7, comments: 1 });
    if (slow) await Bun.sleep(6_000);
    return Response.json({});
  }, async (api, propose, sent) => {
    const id = await propose();
    expect((await api("requester", { action: "action-approve", id })).data).toMatchObject({ state: "uncertain", receipt: { status: null } });
    slow = false;
    const forRequester = (await api("requester", { action: "action-list" })).data.actions[0];
    expect(forRequester.blocked.reconcile).toBe("Only a workspace reviewer may reconcile an action.");
    expect(await api("requester", { action: "action-reconcile", id, outcome: "done" })).toMatchObject({ status: 403, data: { error: "pending_action_review_denied" } });
    expect((await api("reviewer", { action: "action-list" })).data.actions[0].blocked.reconcile).toBeNull();
    expect((await api("reviewer", { action: "action-reconcile", id, outcome: "maybe" })).status).toBe(400);
    const reconciled = await api("reviewer", { action: "action-reconcile", id, outcome: "done", check: "getIssue" });
    expect(reconciled).toMatchObject({ status: 200, data: { state: "done", reconciliation: { outcome: "done", by: "lead-a", check: { operation: "getIssue", response: { id: 7, comments: 1 } } } } });
    expect(reconciled.data.trace.map((entry: any) => entry.event)).toEqual(["proposed", "approved", "receipt", "reconciled"]);
    expect(sent()).toBe(1);
  });
}, 30_000);

test("Studio's action list and detail carry the duplicate flag with the earlier action's state", async () => {
  await withStudio("commentCreate", () => Response.json({ id: 99 }, { status: 201 }), async (api, propose) => {
    const first = await propose();
    expect((await api("requester", { action: "action-approve", id: first })).data.state).toBe("done");
    const second = await propose();
    const listed = await api("reviewer", { action: "action-list" });
    expect(listed.data.actions.find((item: any) => item.id === second)).toMatchObject({ duplicateOf: [first], duplicates: [{ id: first, state: "done" }] });
    const shown = await api("reviewer", { action: "action-show", id: second });
    expect(shown.data).toMatchObject({ duplicateOf: [first], duplicates: [{ id: first, state: "done", at: expect.any(String) }] });
  });
}, 30_000);

// 0.3 learning, automation and destination controls. Each Studio action calls the same core function as the CLI.

/** Routes the scripted model's turns: variation suggestions, drafts, judged verdicts, and the workspace agent. */
function learningModel(agent: (turn: Turn) => Reply, draft: () => Reply | Response) {
  return (turn: Turn): Reply | Response => {
    if (turn.system.startsWith("You suggest")) return { answer: JSON.stringify({ variations: [] }) };
    if (turn.system.startsWith("You write a Mivu")) return draft();
    if (turn.system.startsWith("You grade")) return { answer: JSON.stringify({ pass: turn.question.includes("Answer:\nIssue 7 is stale."), reason: "Checked." }) };
    return agent(turn);
  };
}

/** Reads issue 7 and calls it stale only when a skill mentions 40 days. */
const reader = (turn: Turn): Reply => turn.toolResults.length
  ? { answer: (turn.system.includes("40 days") ? "Issue 7 is stale." : "Issue 7 is open.") + "\n" + skillsLine(turn.system, "") }
  : { calls: [{ name: "getIssue", args: { repo: "mivu", id: "7" } }] };
const issue = () => Response.json({ id: 7, assignee: "alice@example.com" });
const seed = "Say whether the issue is stale. Issues idle for 30 days are stale. Name the assignee.";

function promoteSeed(root: string) {
  const store = openSkillStore(root, "team-a");
  try {
    const proposal = store.propose("issue-status", seed, "Seed.", "lead-a");
    store.decide(proposal.id, "approved", "lead-a", null);
    store.saveReplay({ id: crypto.randomUUID(), workspace: "team-a", proposalId: proposal.id, baseRevision: 0, candidateRevision: 1,
      draftSha256: createHash("sha256").update(seed).digest("hex"), verdict: "passed" } as never);
    store.deploy(proposal.id, "lead-a");
  } finally { store.close(); }
}

test("Correct this drafts a revision of the run's skill; the proposal shows rounds, the base draft, highlights to resolve and the promotion gate", async () => {
  const draft = "Say whether the issue is stale. Idle 40 days means stale. Name alice@example.com.";
  await withStudio("commentCreate", issue, async (api, _propose, _sent, root) => {
    promoteSeed(root);
    const run = await api("requester", { action: "run", question: "Is issue 7 stale?" });
    expect(run.data.answer).toBe("Issue 7 is open.");
    const runs = async (who: keyof typeof tokens) => (await api(who, { action: "overview" })).data.runs;
    expect((await runs("requester"))[0].blocked).toEqual({ correct: null });
    expect((await runs("contributor"))[0].blocked).toEqual({ correct: "Only the run's requester or a workspace reviewer may correct this run." });
    expect(await api("contributor", { action: "run-correct", id: run.data.id, correction: "Stale after 40 days." }))
      .toMatchObject({ status: 403, data: { error: "correction_denied" } });
    expect(await api("requester", { action: "run-correct", id: run.data.id, correction: "  " })).toMatchObject({ status: 400, data: { error: "invalid_correction" } });

    const corrected = await api("requester", { action: "run-correct", id: run.data.id, correction: "Issues idle for 40 days are stale." });
    expect(corrected).toMatchObject({ status: 200, data: { source: "run", author: "dev-a", draft: { status: "proposed", skill: "issue-status" } } });
    const proposalId = corrected.data.draft.proposalId;

    const overview = (await api("reviewer", { action: "overview" })).data;
    expect(overview.health).toEqual([{ skill: "issue-status", proposalId: expect.any(String), revision: 1, runs: 1, corrections: 1,
      towardDraft: { corrections: 0, threshold: 3 } }]);

    const shown = (await api("contributor", { action: "skill-show", id: proposalId })).data;
    expect(shown).toMatchObject({ draft, baseDraft: seed, learning: { highlights: [{ id: "h1", value: "alice@example.com", decision: null }] } });
    expect(shown.drafts[0].rounds[0]).toMatchObject({ passed: true, cases: { fix: { baselinePassed: false, candidatePassed: true } }, cost: { inputTokens: expect.any(Number) } });
    expect(shown.blocked.approve).toBe("A workspace reviewer must make this decision.");
    expect(shown.blocked.highlight).toBe("A workspace reviewer must make this decision.");
    const forReviewer = (await api("reviewer", { action: "skill-show", id: proposalId })).data;
    expect(forReviewer.blocked).toMatchObject({ highlight: null, approve: expect.stringContaining("Resolve each highlighted value") });

    expect(await api("contributor", { action: "skill-highlight", id: proposalId, highlight: "h1", decision: "keep" })).toMatchObject({ status: 403 });
    expect(await api("reviewer", { action: "skill-highlight", id: proposalId, highlight: "h1", decision: "maybe" })).toMatchObject({ status: 400 });
    expect(await api("reviewer", { action: "skill-approve", id: proposalId })).toMatchObject({ status: 409, data: { error: "highlights_unresolved" } });
    const kept = await api("reviewer", { action: "skill-highlight", id: proposalId, highlight: "h1", decision: "keep" });
    expect(kept.data.highlights[0]).toMatchObject({ decision: "keep", decidedBy: "lead-a" });
    expect((await api("reviewer", { action: "skill-show", id: proposalId })).data.blocked.approve).toBeNull();
    expect(await api("reviewer", { action: "skill-approve", id: proposalId })).toMatchObject({ status: 200, data: { status: "approved" } });

    const gate = (await api("reviewer", { action: "skill-show", id: proposalId })).data.blocked.promote;
    expect(gate).toStartWith("Replay the exact draft on its fix case and held-out cases");
    expect(await api("reviewer", { action: "skill-promote", id: proposalId })).toMatchObject({ status: 409, data: { error: "skill_replay_required", message: gate } });
  }, learningModel(reader, () => ({ answer: draft })));
}, 30_000);

test("rejecting with a reason, a suggested body and Draft a skill drafts at once; the draft is off by default and a drafting error keeps the correction", async () => {
  let drafts = 0;
  let failDraft = false;
  const write = (): Reply => ({ calls: [{ name: "commentCreate", args: writeArgs.commentCreate }] });
  await withStudio("commentCreate", () => Response.json({}), async (api, propose, sent, _root, model) => {
    const plain = await propose();
    const before = model.requests.length;
    const rejected = await api("reviewer", { action: "action-reject", id: plain, note: "Too terse." });
    expect(rejected.data).toMatchObject({ state: "rejected", note: "Too terse." });
    expect(rejected.data.draft).toBeUndefined();
    expect(model.requests.length).toBe(before);

    const noReason = await propose();
    expect(await api("reviewer", { action: "action-reject", id: noReason, draft: true })).toMatchObject({ status: 400, data: { error: "invalid_correction" } });
    expect(await api("reviewer", { action: "action-reject", id: noReason, note: "x", suggestedBody: { text: "y" }, draft: true, judge: true }))
      .toMatchObject({ status: 400, data: { error: "invalid_correction", message: expect.stringContaining("judge flag") } });
    expect(await api("reviewer", { action: "action-reject", id: noReason, note: "x", suggestedBody: { nope: 1 } })).toMatchObject({ status: 400, data: { error: "invalid_correction" } });

    const drafted = await api("reviewer", { action: "action-reject", id: noReason, note: "Say why it is stale.", suggestedBody: { text: "Stale: no activity for 40 days." }, draft: true });
    expect(drafted).toMatchObject({ status: 200, data: { state: "rejected", correctionId: expect.any(String), draft: { status: "no_pass", rounds: expect.any(Array) } } });
    expect(drafts).toBeGreaterThan(0);

    failDraft = true;
    const third = await propose();
    const failed = await api("reviewer", { action: "action-reject", id: third, note: "Wrong again.", draft: true });
    expect(failed).toMatchObject({ status: 200, data: { state: "rejected", correctionId: expect.any(String), draft: null, draftError: { error: expect.any(String) } } });
    expect(sent()).toBe(0);
  }, learningModel(write, () => { drafts++; return failDraft ? new Response("down", { status: 500 }) : { answer: "Comment with the reason." }; }));
}, 30_000);

test("automations show the write allowlist, next run and pause reason; the owner or a reviewer resumes, other members see why not", async () => {
  await withStudio("commentCreate", () => Response.json({}), async (api, _propose, _sent, root) => {
    const store = openOperations(root, "team-a");
    let id: string;
    try {
      id = store.propose("dev-a", "Label stale issues", 60, ["commentCreate"]).id;
      store.activate(id, "lead-a");
      store.pause(id, "20 of this schedule's actions are waiting for a decision (limit 20).");
    } finally { store.close(); }
    const schedule = async (who: keyof typeof tokens) => (await api(who, { action: "overview" })).data.schedules[0];
    expect(await schedule("requester")).toMatchObject({ id, status: "paused", writes: ["commentCreate"], writesApprovedBy: "lead-a",
      pausedReason: "20 of this schedule's actions are waiting for a decision (limit 20).", nextRunAt: null, blocked: { resume: null } });
    expect((await schedule("contributor")).blocked.resume).toBe("Only the schedule's owner or a workspace reviewer may resume it.");
    expect(await api("contributor", { action: "automation-resume", id })).toMatchObject({ status: 403 });
    const resumed = await api("requester", { action: "automation-resume", id });
    expect(resumed).toMatchObject({ status: 200, data: { status: "active", pausedReason: null } });
    expect(await schedule("requester")).toMatchObject({ status: "active", nextRunAt: expect.any(String), blocked: { resume: "The schedule is not paused." } });
    expect(await api("reviewer", { action: "automation-resume", id })).toMatchObject({ status: 409, data: { error: "automation_not_paused" } });
  });
}, 30_000);

test("Run now: the owner or a reviewer runs an active schedule at once, other members see why not, and a paused one is refused (#59)", async () => {
  await withStudio("commentCreate", () => Response.json({}), async (api, _propose, _sent, root) => {
    const store = openOperations(root, "team-a");
    let id: string;
    try {
      id = store.propose("dev-a", "Label stale issues", 60, []).id;
      store.activate(id, "lead-a");
    } finally { store.close(); }
    const schedule = async (who: keyof typeof tokens) => (await api(who, { action: "overview" })).data.schedules[0];
    expect((await schedule("requester")).blocked.run).toBeNull();
    expect((await schedule("reviewer")).blocked.run).toBeNull();
    expect((await schedule("contributor")).blocked.run).toBe("Only the schedule's owner or a workspace reviewer may run it now.");
    expect(await api("contributor", { action: "automation-run", id })).toMatchObject({ status: 403, data: { error: "skill_review_denied" } });
    const before = (await schedule("requester")).nextRunAt;
    expect(await api("requester", { action: "automation-run", id })).toMatchObject({ status: 200, data: { automationId: id } });
    expect(await api("reviewer", { action: "automation-run", id })).toMatchObject({ status: 200, data: { automationId: id } });
    expect((await schedule("requester")).nextRunAt).toBe(before);
    const paused = openOperations(root, "team-a");
    try { paused.pause(id, "Paused for the test."); } finally { paused.close(); }
    expect((await schedule("requester")).blocked.run).toBe("Only an active schedule can run; this one is a draft or paused.");
    expect(await api("requester", { action: "automation-run", id })).toMatchObject({ status: 409, data: { error: "automation_not_active" } });
  }, () => ({ answer: "Nothing is stale." }));
}, 30_000);

test("destinations are reviewer-only: the secret is shown once on add and rotate, never in the list, and removal deletes it", async () => {
  await withStudio("commentCreate", () => Response.json({}), async (api) => {
    const member = (await api("requester", { action: "overview" })).data;
    expect(member).toMatchObject({ destinations: [], blocked: { destinations: "A workspace reviewer must make this decision." } });
    expect(await api("requester", { action: "destination-list" })).toMatchObject({ status: 403 });
    expect(await api("requester", { action: "destination-add", name: "ops", url: "https://example.com/hook" })).toMatchObject({ status: 403 });
    expect(await api("reviewer", { action: "destination-add", name: "ops", url: "http://example.com/hook" })).toMatchObject({ status: 400, data: { error: "invalid_destination" } });

    const added = await api("reviewer", { action: "destination-add", name: "ops", url: "https://example.com/hook", events: ["action.waiting"] });
    expect(added).toMatchObject({ status: 200, data: { name: "ops", events: ["action.waiting"], secret: expect.stringMatching(/^whsec_/) } });
    expect(await api("reviewer", { action: "destination-add", name: "ops", url: "https://example.com/hook" })).toMatchObject({ status: 409, data: { error: "destination_exists" } });
    const overview = (await api("reviewer", { action: "overview" })).data;
    expect(overview.blocked.destinations).toBeNull();
    expect(overview.destinations).toEqual([expect.objectContaining({ name: "ops", url: "https://example.com/hook", previousSecretExpiresAt: null })]);
    expect(JSON.stringify(overview.destinations)).not.toContain("whsec_");

    const rotated = await api("reviewer", { action: "destination-rotate", name: "ops" });
    expect(rotated.data).toMatchObject({ secret: expect.stringMatching(/^whsec_/), previousSecretExpiresAt: expect.any(String) });
    expect(rotated.data.secret).not.toBe(added.data.secret);
    expect(await api("reviewer", { action: "destination-remove", name: "ops" })).toMatchObject({ status: 200, data: { name: "ops", removed: true } });
    expect((await api("reviewer", { action: "destination-list" })).data).toEqual([]);
  });
}, 30_000);
