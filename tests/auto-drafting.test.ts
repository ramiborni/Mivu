import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withEnv } from "./runtime-harness";
import { skillsLine, startScriptedModel, type Reply, type Turn } from "./scripted-model";
import { startWebhookReceiver } from "./webhook-receiver";
import { runWorkspaceAgent } from "../src/workspace-agent";
import { correctRun, setDraftThreshold, skillHealth } from "../src/corrections";
import { listDraftingJobs, runDraftingJob } from "../src/auto-drafting";
import { automationAction } from "../src/automation";
import { destinationAction } from "../src/destinations";
import { listDrafts } from "../src/skill-drafting";
import { openSkillStore } from "../src/skill-store";
import { startScheduler } from "../src/scheduler";
import type { ContractApproval } from "../src/binding-registry";

const sha = "b".repeat(64);
const getIssue = { method: "GET", path: "/repos/{repo}/issues/{id}", baseUrlEnv: "TEST_AD_HOST_URL", bearerTokenEnv: "TEST_AD_HOST_TOKEN", query: [] };
const approval: ContractApproval = { source: { path: "openapi.json", sha256: sha }, binding: getIssue as never, inputs: [],
  auth: { fingerprint: sha, schemes: ["Token"], mappedBearer: null } };
const lena = { id: "lena", role: "contributor" as const, hostTokenEnv: "TEST_AD_HOST_TOKEN" };
const lead = { id: "lead-a", role: "reviewer" as const, hostTokenEnv: "TEST_AD_HOST_TOKEN" };

const kind = (turn: Turn) => turn.system.startsWith("You suggest") ? "suggest" : turn.system.startsWith("You write a Mivu") ? "draft"
  : turn.system.startsWith("You grade") ? "judge" : "agent";
/** Reads issue 7, applies the issue skill it is given, and calls the issue stale only when the prompt says 40 days. */
const reply = (turn: Turn): Reply => {
  const k = kind(turn);
  if (k === "suggest") return { answer: JSON.stringify({ variations: [] }) };
  if (k === "draft") return { answer: "Say whether the issue is stale. Idle 40 days means stale." };
  if (k === "judge") return { answer: JSON.stringify({ pass: turn.question.includes("Answer:\nIssue 7 is stale."), reason: "Checked." }) };
  return turn.toolResults.length
    ? { answer: (turn.system.includes("40 days") ? "Issue 7 is stale." : "Issue 7 is open.") + "\n" + skillsLine(turn.system, "") }
    : { calls: [{ name: "getIssue", args: { repo: "mivu", id: "7" } }] };
};

async function withProject(run: (root: string, model: ReturnType<typeof startScriptedModel>) => Promise<void>, extra: Record<string, string> = {}) {
  const root = await mkdtemp(join(tmpdir(), "mivu-auto-drafting-"));
  const host = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ id: 7, updated: "2026-10-01" }) });
  const model = startScriptedModel(reply);
  try {
    await mkdir(join(root, ".mivu"));
    await Bun.write(join(root, ".mivu", "skill-policy.json"), JSON.stringify({ schemaVersion: 1, workspaces: { "team-a": [
      { id: "lena", role: "contributor", tokenEnv: "TEST_AD_LENA", hostTokenEnv: "TEST_AD_HOST_TOKEN" },
      { id: "lead-a", role: "reviewer", tokenEnv: "TEST_AD_LEAD", hostTokenEnv: "TEST_AD_HOST_TOKEN" },
    ] } }));
    await Bun.write(join(root, ".mivu", "bindings.json"), JSON.stringify({ schemaVersion: 1, tools: { getIssue },
      contractSync: { revision: "r1", approvals: { getIssue: approval } } }));
    const vars = { TEST_AD_LENA: "ad-lena", TEST_AD_LEAD: "ad-lead", TEST_AD_HOST_TOKEN: "host", TEST_AD_HOST_URL: host.url.origin,
      MIVU_MODEL: "auto-drafting-scripted", MIVU_MODEL_API_KEY: "unused", MIVU_MODEL_BASE_URL: model.url, ...extra };
    await withEnv(vars, () => run(root, model));
  } finally {
    model.stop();
    host.stop(true);
    await rm(root, { recursive: true, force: true });
  }
}

async function promoteSkill(root: string, skill: string, draft: string) {
  const store = openSkillStore(root, "team-a");
  const proposal = await store.propose(skill, draft, "Seed.", "lead-a");
  await store.decide(proposal.id, "approved", "lead-a", null);
  const approved = await store.show(proposal.id);
  await store.saveReplay({ id: crypto.randomUUID(), workspace: "team-a", proposalId: proposal.id, baseRevision: approved.baseRevision,
    candidateRevision: approved.revision, draftSha256: createHash("sha256").update(draft).digest("hex"), verdict: "passed" } as never);
  return await store.deploy(proposal.id, "lead-a");
  
}

const seed = "Say whether the issue is stale. Look at the date of its last update before you answer.";
async function correct(root: string, text: string) {
  return await correctRun(root, "team-a", lena, (await runWorkspaceAgent(root, "team-a", lena, "Is issue 7 stale?")).id, text);
}
const toward = async (root: string) => (await skillHealth(root, "team-a"))[0].towardDraft;

test("the third correction on a revision queues one draft, run by tick as Mivu, and announced with skill.drafted", async () => {
  const receiver = startWebhookReceiver();
  await withProject(async (root) => {
    const { secret } = await destinationAction(root, "team-a", lead, "add", { name: "ops", url: receiver.url, allowPrivate: true, events: ["skill.drafted"] });
    receiver.setSecrets([secret]);
    await promoteSkill(root, "issue-status", seed);
    const a = await correct(root, "40 days idle is stale.");
    const b = await correct(root, "It has been idle 40 days.");
    expect(await automationAction(root, "team-a", lead, "tick")).not.toHaveProperty("drafting");
    expect(await toward(root)).toEqual({ corrections: 2, threshold: 3 });
    const c = await correct(root, "Forty days without activity is stale.");

    const ticked: any = await automationAction(root, "team-a", lead, "tick");
    expect(ticked.drafting).toMatchObject({ skill: "issue-status", state: "proposed", correctionIds: [a.id, b.id, c.id], error: null });
    const [record] = await listDrafts(root, "team-a", { proposalId: ticked.drafting.skillProposalId });
    expect(record).toMatchObject({ correctionIds: [a.id, b.id, c.id], createdBy: "mivu", status: "proposed" });
    const store = openSkillStore(root, "team-a");
    expect(await store.show(record.proposalId!)).toMatchObject({ status: "pending", proposedBy: "mivu (3 corrections)",
      correction: expect.stringContaining("Drafted from 3 corrections") });
    
    expect(await toward(root)).toEqual({ corrections: 0, threshold: 3 });

    // skill.drafted: what was proposed and how the rounds went, never the trace or tool results.
    const [delivery] = receiver.received;
    expect(delivery.verifiedWith).toBe(secret);
    expect(delivery.payload).toMatchObject({ event: "skill.drafted", workspace: "team-a",
      proposal: { id: record.proposalId, skill: "issue-status", revises: 1 }, correctionIds: [a.id, b.id, c.id],
      rounds: [{ passed: true, cases: [{ id: "fix", passed: true }, { id: "fix-2", passed: true }, { id: "fix-3", passed: true }] }] });
    expect(delivery.body).not.toContain("2026-10-01");
    expect(delivery.body).not.toContain("steps");

    // While the proposal is open, new corrections count but queue nothing.
    for (const text of ["One.", "Two.", "Three."]) await correct(root, text);
    expect((await toward(root)).corrections).toBe(3);
    expect((await automationAction(root, "team-a", lead, "tick") as any).drafting).toBeUndefined();
    expect(await listDraftingJobs(root, "team-a")).toHaveLength(1);
  });
  receiver.stop();
}, 120_000);

test("a failed drafting job is recorded and never retried; its corrections stop counting", async () => {
  await withProject(async (root) => {
    await promoteSkill(root, "issue-status", seed);
    for (const text of ["One.", "Two.", "Three."]) await correct(root, text);
    await withEnv({ MIVU_MODEL_MAX_USD: "0.000001" }, async () => {
      expect(await runDraftingJob(root, "team-a")).toMatchObject({ state: "failed", error: expect.stringMatching(/^model_/), draftId: null });
    });
    expect((await toward(root)).corrections).toBe(0);
    expect(await runDraftingJob(root, "team-a")).toBeNull();
    expect((await listDraftingJobs(root, "team-a")).map((job) => job.state)).toEqual(["failed"]);
  });
}, 120_000);

test("two runtimes claiming at once run one job; threshold 0 queues nothing", async () => {
  await withProject(async (root, model) => {
    await promoteSkill(root, "issue-status", seed);
    await setDraftThreshold({ root, workspace: "team-a", actor: lead }, 0);
    for (const text of ["One.", "Two.", "Three."]) await correct(root, text);
    expect(await runDraftingJob(root, "team-a")).toBeNull();
    await setDraftThreshold({ root, workspace: "team-a", actor: lead }, 2);
    const before = model.requests.length;
    const [first, second] = await Promise.all([runDraftingJob(root, "team-a"), runDraftingJob(root, "team-a")]);
    expect([first, second].filter(Boolean)).toHaveLength(1);
    expect(await listDraftingJobs(root, "team-a")).toHaveLength(1);
    expect((await listDraftingJobs(root, "team-a"))[0].correctionIds).toHaveLength(3);
    expect(model.requests.slice(before).filter((request) => request.messages[0].content.startsWith("You write a Mivu"))).toHaveLength(1);
  });
}, 120_000);

test("the runtime scheduler runs drafting jobs in workspaces without schedules", async () => {
  await withProject(async (root) => {
    await promoteSkill(root, "issue-status", seed);
    for (const text of ["One.", "Two.", "Three."]) await correct(root, text);
    const scheduler = startScheduler(root, 20);
    try {
      for (let i = 0; i < 200 && !(await listDraftingJobs(root, "team-a")).some((job) => job.state === "proposed"); i++) await Bun.sleep(25);
    } finally { await scheduler.stop(); }
    expect((await listDraftingJobs(root, "team-a")).map((job) => job.state)).toEqual(["proposed"]);
  });
}, 120_000);
