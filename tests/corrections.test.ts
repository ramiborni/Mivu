import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { project, runJson, withEnv } from "./runtime-harness";
import { startScriptedModel, type Reply, type Turn } from "./scripted-model";
import { runWorkspaceAgent } from "../src/workspace-agent";
import { decidePendingAction, showPendingAction } from "../src/pending-actions";
import { correctionToFact, correctRun, correctionsTowardDraft, listCorrections, showCorrection, skillHealth } from "../src/corrections";
import { draftFromCorrection } from "../src/skill-drafting";
import { openSkillStore } from "../src/skill-store";
import { startRuntimeServer } from "../src/server";
import type { ContractApproval } from "../src/binding-registry";

const sha = "d".repeat(64);
const issueBody = {
  type: "object", required: ["title"], additionalProperties: false,
  properties: { title: { type: "string", maxLength: 50 }, labels: { type: "array", items: { type: "string" } } },
};
const base = { baseUrlEnv: "TEST_CO_HOST_URL", bearerTokenEnv: "TEST_CO_HOST_TOKEN" };
const bindings = {
  getIssue: { method: "GET", path: "/repos/{repo}/issues/{id}", ...base, query: [] },
  issueCreate: { method: "POST", path: "/repos/{repo}/issues", ...base, query: [], body: issueBody, risk: "medium", reviewerRequired: false },
  repoDelete: { method: "DELETE", path: "/repos/{repo}", ...base, query: [], risk: "high", reviewerRequired: false },
} as const;

function approval(name: keyof typeof bindings, risk: "medium" | "high" | null): ContractApproval {
  return {
    source: { path: "openapi.json", sha256: sha }, binding: bindings[name] as never,
    inputs: [], auth: { fingerprint: sha, schemes: ["Token"], mappedBearer: null },
    ...(risk ? { write: { suggestedRisk: risk, riskSource: "method" as const, risk, reviewerRequired: false } } : {}),
  };
}

const env = {
  TEST_CO_DEV: "co-dev", TEST_CO_LEAD: "co-lead", TEST_CO_PEER: "co-peer",
  TEST_CO_HOST_TOKEN: "host-token", MIVU_MODEL: "corrections-scripted", MIVU_MODEL_API_KEY: "unused",
};
const contributor = { id: "dev-a", role: "contributor" as const, hostTokenEnv: "TEST_CO_HOST_TOKEN" };
const peer = { id: "dev-c", role: "contributor" as const, hostTokenEnv: "TEST_CO_HOST_TOKEN" };
const reviewer = { id: "lead-a", role: "reviewer" as const, hostTokenEnv: "TEST_CO_HOST_TOKEN" };

type Context = { root: string; env: Record<string, string | undefined>; model: ReturnType<typeof startScriptedModel> };

async function withProject(reply: (turn: Turn) => Reply, run: (context: Context) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "mivu-corrections-"));
  const host = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({}) });
  const model = startScriptedModel(reply);
  try {
    await mkdir(join(root, ".mivu"));
    await Bun.write(join(root, ".mivu", "skill-policy.json"), JSON.stringify({ schemaVersion: 1, workspaces: { "team-a": [
      { id: "dev-a", role: "contributor", tokenEnv: "TEST_CO_DEV", hostTokenEnv: "TEST_CO_HOST_TOKEN" },
      { id: "dev-c", role: "contributor", tokenEnv: "TEST_CO_PEER", hostTokenEnv: "TEST_CO_HOST_TOKEN" },
      { id: "lead-a", role: "reviewer", tokenEnv: "TEST_CO_LEAD", hostTokenEnv: "TEST_CO_HOST_TOKEN" },
    ] } }));
    await Bun.write(join(root, ".mivu", "runtime-policy.json"), JSON.stringify({ schemaVersion: 1, workspaces: { "team-a": { tools: ["getIssue"] } } }));
    const { getIssue, issueCreate, repoDelete } = bindings;
    await Bun.write(join(root, ".mivu", "bindings.json"), JSON.stringify({
      schemaVersion: 1, tools: { getIssue }, writes: { issueCreate, repoDelete },
      contractSync: { revision: "r1", approvals: {
        getIssue: approval("getIssue", null), issueCreate: approval("issueCreate", "medium"), repoDelete: approval("repoDelete", "high"),
      } },
    }));
    const vars = { ...env, TEST_CO_HOST_URL: host.url.origin, MIVU_MODEL_BASE_URL: model.url };
    await withEnv(vars, () => run({ root, env: { ...process.env, ...vars }, model }));
  } finally {
    model.stop();
    host.stop(true);
    await rm(root, { recursive: true, force: true });
  }
}

/** Answers about an issue and reports the offered skills whose instructions mention issues, as the ones it applied. */
const answer = (turn: Turn) => {
  const offered = [...turn.system.matchAll(/^## (\S+)\n(.*)$/gm)].filter((match) => /issue/i.test(match[2])).map((match) => match[1]);
  return { answer: "Issue 7 is open." + (offered.length ? "\nSkills used: " + offered.join(", ") : "") };
};
const proposeIssue = () => ({ calls: [{ name: "issueCreate", args: { repo: "mivu", body: { title: "Stale" } } }] });

/** Promotes a skill through the store's own review steps, with a passing replay report for the exact draft. */
async function promoteSkill(root: string, skill: string, draft: string) {
  const store = openSkillStore(root, "team-a");
  const proposal = await store.propose(skill, draft, "Seed.", "lead-a");
  await store.decide(proposal.id, "approved", "lead-a", null);
  const approved = await store.show(proposal.id);
  await store.saveReplay({ id: crypto.randomUUID(), workspace: "team-a", proposalId: proposal.id, baseRevision: approved.baseRevision,
    candidateRevision: approved.revision, draftSha256: createHash("sha256").update(draft).digest("hex"), verdict: "passed" } as never);
  return await store.deploy(proposal.id, "lead-a");
  
}

test("the requester corrects their run; the record links the run, its question and the skill it used", async () => {
  await withProject(answer, async ({ root }) => {
    await promoteSkill(root, "issue-status", "Say whether the issue is stale.");
    const run = await runWorkspaceAgent(root, "team-a", contributor, "Is issue 7 stale?");
    const correction = await correctRun(root, "team-a", contributor, run.id, "  Issue 7 has had no activity for 40 days, so it is stale.  ");
    expect(correction).toMatchObject({
      workspace: "team-a", source: "run", runId: run.id, actionId: null, author: "dev-a",
      correction: "Issue 7 has had no activity for 40 days, so it is stale.", suggestedBody: null, operation: null,
      draftRequested: true, question: "Is issue 7 stale?", skill: { skill: "issue-status", revision: 1 },
    });
    expect(Number.isNaN(Date.parse(correction.createdAt))).toBe(false);
    expect(await showCorrection(root, "team-a", correction.id)).toEqual(correction);
    expect(await listCorrections(root, "team-a")).toEqual([correction]);
  });
}, 30_000);

test("a reviewer may correct any run; another member is refused; bad input and unknown runs are reported", async () => {
  await withProject(answer, async ({ root }) => {
    const run = await runWorkspaceAgent(root, "team-a", contributor, "Is issue 7 stale?");
    await expect(correctRun(root, "team-a", peer, run.id, "Wrong.")).rejects.toThrow(expect.objectContaining({ code: "correction_denied" }));
    expect(await correctRun(root, "team-a", reviewer, run.id, "Wrong.")).toMatchObject({ author: "lead-a", skill: null });
    await expect(correctRun(root, "team-a", contributor, "missing", "Wrong.")).rejects.toThrow(expect.objectContaining({ code: "run_not_found" }));
    await expect(correctRun(root, "team-a", contributor, run.id, "   ")).rejects.toThrow(expect.objectContaining({ code: "invalid_correction" }));
    await expect(correctRun(root, "team-a", contributor, run.id, "x".repeat(2_001))).rejects.toThrow(expect.objectContaining({ code: "invalid_correction" }));
    await expect(showCorrection(root, "team-a", "missing")).rejects.toThrow(expect.objectContaining({ code: "correction_not_found" }));
    expect(await listCorrections(root, "team-a")).toHaveLength(1);
  });
}, 30_000);

test("rejecting with a reason, a corrected body and the draft flag stores a correction from the rejection", async () => {
  await withProject(proposeIssue, async ({ root }) => {
    const run: any = await runWorkspaceAgent(root, "team-a", contributor, "File the stale issue");
    const rejected = await decidePendingAction(root, "team-a", reviewer, run.actionId, "rejected",
      { note: "Label it stale.", suggestedBody: { title: "Stale", labels: ["stale"] }, draft: true });
    expect(rejected).toMatchObject({ state: "rejected", note: "Label it stale." });
    expect(await listCorrections(root, "team-a")).toEqual([expect.objectContaining({
      source: "rejection", runId: run.id, actionId: run.actionId, operation: "issueCreate", author: "lead-a",
      correction: "Label it stale.", suggestedBody: { title: "Stale", labels: ["stale"] }, draftRequested: true,
      question: "File the stale issue", skill: null,
    })]);
  });
}, 30_000);

test("rejection options are checked before the action is rejected", async () => {
  await withProject(proposeIssue, async ({ root }) => {
    const run: any = await runWorkspaceAgent(root, "team-a", contributor, "File the stale issue");
    await expect(decidePendingAction(root, "team-a", reviewer, run.actionId, "rejected", { suggestedBody: { title: 7 } }))
      .rejects.toMatchObject({ code: "invalid_correction", message: expect.stringContaining("$.title") });
    await expect(decidePendingAction(root, "team-a", reviewer, run.actionId, "rejected", { draft: true }))
      .rejects.toMatchObject({ code: "invalid_correction" });
    await expect(decidePendingAction(root, "team-a", reviewer, run.actionId, "approved", { draft: true } as never))
      .rejects.toMatchObject({ code: "invalid_correction" });
    expect((await showPendingAction(root, "team-a", run.actionId)).state).toBe("pending");
    expect(await listCorrections(root, "team-a")).toEqual([]);
    // A suggested body without a reason is still a correction; drafting is off unless asked.
    await decidePendingAction(root, "team-a", reviewer, run.actionId, "rejected", { suggestedBody: { title: "Stale issue" } });
    expect(await listCorrections(root, "team-a")).toEqual([expect.objectContaining({ correction: null, draftRequested: false })]);
  });
}, 30_000);

test("a plain rejection records no correction, and a body-less operation takes no suggested body", async () => {
  await withProject(() => ({ calls: [{ name: "repoDelete", args: { repo: "mivu" } }] }), async ({ root }) => {
    const first: any = await runWorkspaceAgent(root, "team-a", contributor, "Delete it");
    await expect(decidePendingAction(root, "team-a", reviewer, first.actionId, "rejected", { suggestedBody: {} }))
      .rejects.toMatchObject({ code: "invalid_correction" });
    await decidePendingAction(root, "team-a", contributor, first.actionId, "rejected");
    expect(await listCorrections(root, "team-a")).toEqual([]);
  });
}, 30_000);

test("skill health counts runs that used each active skill and corrections against it", async () => {
  await withProject(answer, async ({ root }) => {
    expect(await skillHealth(root, "team-a")).toEqual([]);
    const plain = await runWorkspaceAgent(root, "team-a", contributor, "Before any skill");
    await correctRun(root, "team-a", contributor, plain.id, "Unrelated.");
    await promoteSkill(root, "issue-status", "Say whether the issue is stale.");
    await promoteSkill(root, "tone", "Be brief.");
    const used = await runWorkspaceAgent(root, "team-a", contributor, "Is issue 7 stale?");
    await runWorkspaceAgent(root, "team-a", contributor, "Is issue 8 stale?");
    await correctRun(root, "team-a", contributor, used.id, "It is stale.");
    expect(await skillHealth(root, "team-a")).toEqual([
      { skill: "issue-status", proposalId: expect.any(String), revision: 1, runs: 2, corrections: 1, towardDraft: { corrections: 1, threshold: 3 } },
      { skill: "tone", proposalId: expect.any(String), revision: 1, runs: 0, corrections: 0, towardDraft: { corrections: 0, threshold: 3 } },
    ]);
  });
}, 30_000);

/** Answers about issue 7 and reports the skills named after "report:" in the question, the way a model would (#58). */
const reporting = (turn: Turn) => {
  const reported = turn.question.match(/report: (.*)$/)?.[1];
  return { answer: "Issue 7 is open." + (reported === undefined ? "" : "\nSkills used: " + reported) };
};

test("a run records the skills the model reports applying, kept only when active (#58)", async () => {
  await withProject(reporting, async ({ root, model }) => {
    await promoteSkill(root, "repo-status", "Call archived repositories **retired**.");
    await promoteSkill(root, "stale-work", "Two weeks idle is stale.");
    // An unrelated skill whose name and bold term appear in the question is not counted when the model doesn't report it.
    const unrelated = await runWorkspaceAgent(root, "team-a", contributor, "Is the retired repo-status repo stale? report: none");
    expect(unrelated).toMatchObject({ answer: "Issue 7 is open.", skills: [] });
    expect(await correctRun(root, "team-a", contributor, unrelated.id, "Ask the owner.")).toMatchObject({ skill: null, skills: [] });
    // A skill the model followed without echoing its words is counted, and the list stays out of the answer.
    const followed = await runWorkspaceAgent(root, "team-a", contributor, "Anything idle? report: stale-work");
    expect(followed).toMatchObject({ answer: "Issue 7 is open.",
      skills: [{ skill: "stale-work", proposalId: expect.any(String), revision: 1 }] });
    expect(await correctRun(root, "team-a", contributor, followed.id, "Thirty days.")).toMatchObject({ skill: { skill: "stale-work" } });
    // Unknown names are dropped; so are skills that are not active.
    expect((await runWorkspaceAgent(root, "team-a", contributor, "Issue 7? report: made-up, repo-status")).skills)
      .toMatchObject([{ skill: "repo-status" }]);
    const store = openSkillStore(root, "team-a");
    await store.propose("draft-only", "Not yet approved.", "Seed.", "lead-a");
    expect((await runWorkspaceAgent(root, "team-a", contributor, "Issue 7? report: draft-only")).skills).toEqual([]);
    // No list at all means no skills used.
    expect((await runWorkspaceAgent(root, "team-a", contributor, "Issue 7, stale-work?")).skills).toEqual([]);
    // The prompt asks for the list only when skills are offered.
    expect(model.requests.at(-1).messages[0].content).toContain("Skills used:");
  });
}, 30_000);

test("a run that ends at a proposed write records the skills reported with the write (#58)", async () => {
  const reply = () => ({ ...proposeIssue(), text: "Skills used: issue-status" });
  await withProject(reply, async ({ root }) => {
    await promoteSkill(root, "issue-status", "File stale issues.");
    const run = await runWorkspaceAgent(root, "team-a", contributor, "File the stale issue");
    expect(run).toMatchObject({ status: "pending_action", skills: [{ skill: "issue-status", revision: 1 }] });
    expect(run).not.toHaveProperty("reportedSkills");
  });
}, 30_000);

test("the CLI corrects runs, rejects with options, lists and shows corrections and reports skill health", async () => {
  await withProject(proposeIssue, async ({ root, env: vars }) => {
    const run: any = await runWorkspaceAgent(root, "team-a", contributor, "File the stale issue");
    const cli = (args: string[], token: string) => runJson([process.execPath, "run", "--silent", "mivu", ...args,
      "--root", root, "--workspace", "team-a"], { ...vars, MIVU_SKILLS_TOKEN: token }, project);
    const corrected = await cli(["run", "correct", run.id, "--correction", "Use the stale label.", "--no-draft"], "co-dev");
    expect(corrected).toMatchObject({ source: "run", runId: run.id, author: "dev-a", draftRequested: true });
    expect(corrected).not.toHaveProperty("draft");
    // "Correct this" drafts by default, synchronously; the drafter here never writes a skill, so all 3 rounds fail.
    const drafted = await cli(["run", "correct", run.id, "--correction", "Label it stale."], "co-dev");
    expect(drafted).toMatchObject({ source: "run", draft: { correctionId: drafted.id, status: "no_pass" } });
    expect(drafted.draft.rounds).toHaveLength(3);
    expect(await cli(["correction", "drafts", drafted.id], "co-dev")).toEqual([drafted.draft]);
    // A drafting failure is reported, and the correction stays recorded.
    const failing = await runJson([process.execPath, "run", "--silent", "mivu", "run", "correct", run.id, "--correction", "Again.",
      "--root", root, "--workspace", "team-a"], { ...vars, MIVU_SKILLS_TOKEN: "co-dev", MIVU_MODEL_MAX_USD: "1" }, project);
    expect(failing).toMatchObject({ draft: null, draftError: { error: "model_cost_unreported" } });
    expect(await cli(["correction", "show", failing.id], "co-dev")).toMatchObject({ id: failing.id, correction: "Again." });
    await expect(cli(["run", "correct", run.id, "--correction", "No."], "co-peer")).rejects.toThrow(/correction_denied/);
    const rejected = await cli(["action", "reject", run.actionId, "--note", "Wrong label.",
      "--suggested-body", JSON.stringify({ title: "Stale", labels: ["stale"] }), "--draft"], "co-lead");
    expect(rejected).toMatchObject({ state: "rejected", correctionId: expect.any(String),
      draft: { status: "no_pass", correctionId: rejected.correctionId } });
    await expect(cli(["action", "reject", run.actionId, "--draft"], "co-lead")).rejects.toThrow(/invalid_command/);
    const listed = await cli(["correction", "list"], "co-dev");
    expect(listed.map((item: any) => item.source)).toEqual(["rejection", "run", "run", "run"]);
    expect(await cli(["correction", "show", corrected.id], "co-dev")).toEqual(corrected);
    expect(await cli(["skill", "health"], "co-dev")).toEqual([]);
  });
}, 60_000);

test("runtime routes correct runs, list corrections and skill health with 0.2 status codes", async () => {
  await withProject(proposeIssue, async ({ root }) => {
    const server = startRuntimeServer(root);
    try {
      const call = async (path: string, init: { body?: unknown; token?: string | null; method?: string } = {}) => {
        const token = init.token === undefined ? "co-dev" : init.token;
        const response = await fetch(new URL(path, server.url), {
          method: init.method ?? (init.body === undefined ? "GET" : "POST"),
          headers: { ...(token ? { Authorization: "Bearer " + token } : {}), "Content-Type": "application/json" },
          body: init.body === undefined ? undefined : JSON.stringify(init.body),
        });
        return { status: response.status, body: await response.json() };
      };
      expect((await call("/v1/capabilities", { token: null })).body).toMatchObject({ corrections: true });
      const run: any = await runWorkspaceAgent(root, "team-a", contributor, "File the stale issue");
      const ws = "/v1/workspaces/team-a";
      const made = await call(ws + "/runs/" + run.id + "/correct", { body: { correction: "Use the stale label.", draft: false } });
      expect(made).toMatchObject({ status: 200, body: { source: "run", runId: run.id, author: "dev-a" } });
      expect(made.body).not.toHaveProperty("draft");
      expect((await call(ws + "/runs/" + run.id + "/correct", { body: { correction: "x", draft: "no" } })).status).toBe(400);
      expect((await call(ws + "/runs/" + run.id + "/correct", { body: { correction: "No." }, token: "co-peer" })).status).toBe(403);
      expect((await call(ws + "/runs/missing/correct", { body: { correction: "No." } })).status).toBe(404);
      expect((await call(ws + "/runs/" + run.id + "/correct", { body: { correction: "" } })).status).toBe(400);
      expect((await call(ws + "/runs/" + run.id + "/correct", { body: { correction: "x", extra: 1 } })).status).toBe(400);
      expect((await call(ws + "/runs/" + run.id + "/correct", { body: { correction: "x" }, token: null })).status).toBe(401);
      const bad = await call(ws + "/actions/" + run.actionId + "/reject", { body: { suggestedBody: { title: 7 } }, token: "co-lead" });
      expect(bad).toEqual({ status: 400, body: { error: "invalid_correction", message: expect.any(String) } });
      expect((await call(ws + "/actions/" + run.actionId + "/reject", { body: { draft: true }, token: "co-lead" })).status).toBe(400);
      expect((await call(ws + "/actions/" + run.actionId + "/approve", { body: { draft: true }, token: "co-lead" })).status).toBe(400);
      const rejected = await call(ws + "/actions/" + run.actionId + "/reject",
        { body: { note: "Wrong label.", suggestedBody: { title: "Stale", labels: ["stale"] }, draft: true }, token: "co-lead" });
      expect(rejected).toMatchObject({ status: 200, body: { state: "rejected", draft: { status: "no_pass" } } });
      const listed = await call(ws + "/corrections");
      expect(listed.body).toEqual([expect.objectContaining({ source: "rejection", draftRequested: true }), made.body]);
      expect(await call(ws + "/corrections/" + made.body.id)).toEqual({ status: 200, body: made.body });
      expect((await call(ws + "/corrections/missing")).status).toBe(404);
      expect((await call(ws + "/corrections", { method: "POST", body: {} })).status).toBe(405);
      expect(await call(ws + "/skills/health")).toEqual({ status: 200, body: [] });
      const drafted = await call(ws + "/runs/" + run.id + "/correct", { body: { correction: "Label it stale." } });
      expect(drafted).toMatchObject({ status: 200, body: { source: "run", draft: { correctionId: drafted.body.id, status: "no_pass" } } });
    } finally { server.stop(true); }
  });
}, 60_000);

test("corrections count toward a draft of the exact revision they were made on, until a draft or a fact uses them (#82)", async () => {
  await withProject(answer, async ({ root, env }) => {
    // A run with no skill never counts.
    await correctRun(root, "team-a", contributor, (await runWorkspaceAgent(root, "team-a", contributor, "Hello")).id, "No skill here.");
    const first = await promoteSkill(root, "issue-status", "Say whether the issue is stale.");
    const toward = async () => (await skillHealth(root, "team-a")).find((item) => item.skill === "issue-status")!.towardDraft;
    const correct = async (text: string) => await correctRun(root, "team-a", contributor, (await runWorkspaceAgent(root, "team-a", contributor, "Is issue 7 stale?")).id, text);
    const a = await correct("Thirty days idle is stale.");
    const b = await correct("Thirty days, not forty.");
    const c = await correct("I am away until March.");
    expect(await toward()).toEqual({ corrections: 3, threshold: 3 });

    // Turned into a fact: no longer counted. Drafted by hand: no longer counted.
    await correctionToFact({ root, workspace: "team-a", actor: reviewer }, c.id, { scope: "user", text: "Dev A is away until March" });
    await draftFromCorrection(root, "team-a", contributor, b.id);
    expect((await correctionsTowardDraft(root, "team-a", first)).map(({ id }) => id)).toEqual([a.id]);

    // A new revision starts the count again: corrections on the old one stay with it.
    await promoteSkill(root, "issue-status", "Say whether the issue is stale. Thirty days idle is stale.");
    expect(await toward()).toEqual({ corrections: 0, threshold: 3 });
    await correct("Count weekends too.");
    expect((await toward()).corrections).toBe(1);

    // Reviewers set the threshold; 0 turns automatic drafting off; members may read it.
    const cli = async (args: string[], token: string) => {
      const child = Bun.spawn([process.execPath, "run", "--silent", "mivu", "skill", "threshold", ...args, "--root", root, "--workspace", "team-a"],
        { cwd: project, env: { ...env, MIVU_SKILLS_TOKEN: token }, stdout: "pipe", stderr: "pipe" });
      const [exit, out, err] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
      return JSON.parse(exit === 0 ? out : err);
    };
    expect(await cli([], "co-dev")).toEqual({ threshold: 3 });
    expect(await cli(["5"], "co-dev")).toMatchObject({ error: "skill_review_denied" });
    expect(await cli(["21"], "co-lead")).toMatchObject({ error: "invalid_threshold" });
    expect(await cli(["0"], "co-lead")).toEqual({ threshold: 0, updatedBy: "lead-a" });
    expect(await toward()).toEqual({ corrections: 1, threshold: 0 });
  });
}, 90_000);
