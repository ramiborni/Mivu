import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { project, runJson, withEnv } from "./runtime-harness";
import { skillsLine, startScriptedModel, type Reply, type Turn } from "./scripted-model";
import { runWorkspaceAgent } from "../src/workspace-agent";
import { decidePendingAction } from "../src/pending-actions";
import { correctRun, listCorrections } from "../src/corrections";
import { openSkillStore } from "../src/skill-store";
import { draftFromCorrection, failingCases, listDrafts, suggestVariations } from "../src/skill-drafting";
import { replayLearned } from "../src/skill-learning";
import { startRuntimeServer } from "../src/server";
import type { ContractApproval } from "../src/binding-registry";

const sha = "e".repeat(64);
const issueBody = { type: "object", required: ["title"], properties: { title: { type: "string" }, labels: { type: "array", items: { type: "string" } } } };
const base = { baseUrlEnv: "TEST_SD_HOST_URL", bearerTokenEnv: "TEST_SD_HOST_TOKEN" };
const bindings = {
  getIssue: { method: "GET", path: "/repos/{repo}/issues/{id}", ...base, query: [] },
  issueCreate: { method: "POST", path: "/repos/{repo}/issues", ...base, query: [], body: issueBody, risk: "medium", reviewerRequired: false },
} as const;
const approval = (name: keyof typeof bindings, write: boolean): ContractApproval => ({
  source: { path: "openapi.json", sha256: sha }, binding: bindings[name] as never, inputs: [],
  auth: { fingerprint: sha, schemes: ["Token"], mappedBearer: null },
  ...(write ? { write: { suggestedRisk: "medium" as const, riskSource: "method" as const, risk: "medium" as const, reviewerRequired: false } } : {}),
});
const contributor = { id: "dev-a", role: "contributor" as const, hostTokenEnv: "TEST_SD_HOST_TOKEN" };
const peer = { id: "dev-c", role: "contributor" as const, hostTokenEnv: "TEST_SD_HOST_TOKEN" };
const reviewer = { id: "lead-a", role: "reviewer" as const, hostTokenEnv: "TEST_SD_HOST_TOKEN" };

type Script = { variations?: string[]; draft?: (turn: Turn) => string; agent: (turn: Turn) => Reply; judge?: (turn: Turn) => boolean };
const kind = (turn: Turn) => turn.system.startsWith("You suggest") ? "suggest" : turn.system.startsWith("You write a Mivu") ? "draft"
  : turn.system.startsWith("You grade") ? "judge" : "agent";

function route(script: Script) {
  return (turn: Turn): Reply => {
    const k = kind(turn);
    if (k === "suggest") return { answer: JSON.stringify({ variations: script.variations ?? [] }) };
    if (k === "draft") return { answer: script.draft ? script.draft(turn) : "Draft." };
    if (k === "judge") return { answer: JSON.stringify({ pass: script.judge?.(turn) ?? true, reason: "Checked." }) };
    return script.agent(turn);
  };
}

async function withProject(reply: (turn: Turn) => Reply | Response, run: (root: string, model: ReturnType<typeof startScriptedModel>, env: Record<string, string | undefined>) => Promise<void>, extra: Record<string, string> = {}) {
  const root = await mkdtemp(join(tmpdir(), "mivu-drafting-"));
  const host = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ id: 7, updated: "2026-10-01" }) });
  const model = startScriptedModel(reply);
  try {
    await mkdir(join(root, ".mivu"));
    await Bun.write(join(root, ".mivu", "skill-policy.json"), JSON.stringify({ schemaVersion: 1, workspaces: { "team-a": [
      { id: "dev-a", role: "contributor", tokenEnv: "TEST_SD_DEV", hostTokenEnv: "TEST_SD_HOST_TOKEN" },
      { id: "dev-c", role: "contributor", tokenEnv: "TEST_SD_PEER", hostTokenEnv: "TEST_SD_HOST_TOKEN" },
      { id: "lead-a", role: "reviewer", tokenEnv: "TEST_SD_LEAD", hostTokenEnv: "TEST_SD_HOST_TOKEN" },
    ] } }));
    await Bun.write(join(root, ".mivu", "bindings.json"), JSON.stringify({
      schemaVersion: 1, tools: { getIssue: bindings.getIssue }, writes: { issueCreate: bindings.issueCreate },
      contractSync: { revision: "r1", approvals: { getIssue: approval("getIssue", false), issueCreate: approval("issueCreate", true) } },
    }));
    const vars = { TEST_SD_DEV: "sd-dev", TEST_SD_PEER: "sd-peer", TEST_SD_LEAD: "sd-lead", TEST_SD_HOST_TOKEN: "host",
      TEST_SD_HOST_URL: host.url.origin, MIVU_MODEL: "drafting-scripted", MIVU_MODEL_API_KEY: "unused", MIVU_MODEL_BASE_URL: model.url, ...extra };
    await withEnv(vars, () => run(root, model, { ...process.env, ...vars }));
  } finally {
    model.stop();
    host.stop(true);
    await rm(root, { recursive: true, force: true });
  }
}

function promoteSkill(root: string, skill: string, draft: string) {
  const store = openSkillStore(root, "team-a");
  try {
    const proposal = store.propose(skill, draft, "Seed.", "lead-a");
    store.decide(proposal.id, "approved", "lead-a", null);
    store.saveReplay({ id: crypto.randomUUID(), workspace: "team-a", proposalId: proposal.id, baseRevision: 0, candidateRevision: 1,
      draftSha256: createHash("sha256").update(draft).digest("hex"), verdict: "passed" } as never);
    return store.deploy(proposal.id, "lead-a");
  } finally { store.close(); }
}

/** Proposes a stale issue; labels it only when a skill says so. */
const labeller = (turn: Turn): Reply => ({ calls: [{ name: "issueCreate", args: { repo: "mivu",
  body: turn.system.includes("Label stale issues") ? { title: "Stale", labels: ["stale"] } : { title: "Stale" } } }],
  text: skillsLine(turn.system, "Label stale issues") });

/** Reads issue 7, then calls it stale only when a skill says so; it applies the issue skill it is given, and reports it. */
const reader = (turn: Turn): Reply => turn.toolResults.length ? { answer: (turn.system.includes("40 days") ? "Issue 7 is stale." : "Issue 7 is open.") + "\n" + skillsLine(turn.system, "") }
  : { calls: [{ name: "getIssue", args: { repo: "mivu", id: "7" } }] };

async function rejectWithBody(root: string, draft: boolean) {
  const run: any = await runWorkspaceAgent(root, "team-a", contributor, "File the stale issue");
  await decidePendingAction(root, "team-a", reviewer, run.actionId, "rejected",
    { note: "It needs the stale label.", suggestedBody: { title: "Stale", labels: ["stale"] }, ...(draft ? { draft: true } : {}) });
  return listCorrections(root, "team-a")[0];
}

test("a rejection with a corrected body drafts a new skill whose fix case expects that body, and lands as a proposal", async () => {
  await withProject(route({ agent: labeller, draft: () => "Label stale issues with the `stale` label." }), async (root, model) => {
    const correction = await rejectWithBody(root, true);
    const before = model.requests.length;
    const record = await draftFromCorrection(root, "team-a", reviewer, correction.id);
    expect(record).toMatchObject({ correctionId: correction.id, status: "proposed", revises: null, skill: expect.stringMatching(/^correction-/) });
    const [round] = record.rounds;
    expect(round.cases.fix).toMatchObject({ id: "fix", question: "File the stale issue", baselinePassed: false, candidatePassed: true });
    expect(round.size).toEqual({ before: 0, after: 42, change: 42, growth: null });
    expect(round.cost).toEqual({ inputTokens: 100 * (model.requests.length - before), outputTokens: 20 * (model.requests.length - before), usd: null });
    const store = openSkillStore(root, "team-a");
    try {
      expect(store.show(record.proposalId!)).toMatchObject({ skill: record.skill, draft: round.draft, status: "pending", proposedBy: "lead-a" });
    } finally { store.close(); }
    expect(listDrafts(root, "team-a", { proposalId: record.proposalId! })).toEqual([record]);
  });
}, 30_000);

test("a rejection without the draft flag never calls the model; a rejection with no body expects no write", async () => {
  await withProject(route({ agent: labeller, draft: () => "Never propose this issue." }), async (root, model) => {
    const plain = await rejectWithBody(root, false);
    const before = model.requests.length;
    await expect(draftFromCorrection(root, "team-a", reviewer, plain.id)).rejects.toMatchObject({ code: "draft_not_requested" });
    await expect(suggestVariations(root, "team-a", reviewer, plain.id)).rejects.toMatchObject({ code: "draft_not_requested" });
    expect(model.requests.length).toBe(before);

    const run: any = await runWorkspaceAgent(root, "team-a", contributor, "File it again");
    await decidePendingAction(root, "team-a", reviewer, run.actionId, "rejected", { note: "Do not file this.", draft: true });
    const record = await draftFromCorrection(root, "team-a", reviewer, listCorrections(root, "team-a")[0].id);
    // The scripted agent ignores the draft and proposes anyway: the fix case (write: false) fails, so nothing is proposed.
    expect(record).toMatchObject({ status: "no_pass", proposalId: null });
    expect(record.rounds[0].cases.fix).toMatchObject({ candidatePassed: false, failures: ["unexpected proposed write: issueCreate"] });
    expect(failingCases(record.rounds[0]).map(({ id }) => id)).toEqual(["fix"]);
  });
}, 30_000);

test("a run correction revises the skill the run used, replays accepted variations and held-out cases, and hides held-out cases from the drafter", async () => {
  const seed = "Say whether the issue is stale. Issues idle for 30 days are stale.";
  await withProject(route({
    agent: reader, variations: ["Has issue 7 gone stale?", "Is issue 7 inactive?"],
    draft: () => "## other-skill\nSay whether the issue is stale. Idle 40 days means stale.",
    judge: (turn) => turn.question.includes("Answer:\nIssue 7 is stale."),
  }), async (root, model, env) => {
    promoteSkill(root, "issue-status", seed);
    const run = await runWorkspaceAgent(root, "team-a", contributor, "Is issue 7 stale?");
    const correction = correctRun(root, "team-a", contributor, run.id, "Issue 7 has had no activity for 40 days, so it is stale.");
    await expect(draftFromCorrection(root, "team-a", peer, correction.id)).rejects.toMatchObject({ code: "draft_denied" });
    const heldOut = join(root, "held-out.json");
    await Bun.write(heldOut, JSON.stringify({ schemaVersion: 2, cases: [{ id: "secret-case", question: "HELD-OUT question about issue 9",
      requester: "dev-a", fixtures: [], expect: { notContains: ["error"] } }] }));
    await expect(draftFromCorrection(root, "team-a", contributor, correction.id, { accept: ["v9"] })).rejects.toMatchObject({ code: "invalid_request" });
    const record = await draftFromCorrection(root, "team-a", contributor, correction.id, { accept: ["v1"], heldOut });
    expect(record.skill).toBe("issue-status");
    expect(record.revises).toMatchObject({ skill: "issue-status", revision: 1 });
    expect(record.variations.suggested.map(({ id }) => id)).toEqual(["v1", "v2"]);
    expect(record.variations.accepted).toEqual(["v1"]);
    const [round] = record.rounds;
    expect(round.cases.fix).toMatchObject({ baselinePassed: false, candidatePassed: true, judged: { label: "judged", passed: true } });
    expect(round.cases.variations.map(({ id, question }) => [id, question])).toEqual([["v1", "Has issue 7 gone stale?"]]);
    expect(round.cases.heldOut).toEqual([{ id: "secret-case", baselinePassed: true, candidatePassed: true, regressed: false,
      failures: { before: [], after: [] } }]);
    expect(round.size.before).toBe(seed.length);
    expect(record.status).toBe("proposed");
    const drafting = model.requests.filter((request) => request.messages[0].content.startsWith("You write a Mivu"));
    expect(drafting).toHaveLength(1);
    expect(drafting[0].messages[1].content).toContain(seed);
    expect(drafting[0].messages[1].content).not.toContain("HELD-OUT");
    expect(drafting[0].messages[1].content).not.toContain("secret-case");
    // The CLI shows the drafting record on the proposal.
    const shown = await runJson([process.execPath, "run", "--silent", "mivu", "skill", "show", record.proposalId!, "--root", root,
      "--workspace", "team-a"], { ...env, MIVU_SKILLS_TOKEN: "sd-dev" }, project);
    expect(shown).toMatchObject({ skill: "issue-status", drafting: { id: record.id, correctionId: correction.id } });
  });
}, 60_000);

test("held-out cases keep their failure reasons before and after, shown by skill show; a case without a requester that needs a new read errors, never regresses", async () => {
  const seed = "Say whether the issue is stale. Issues idle for 30 days are stale.";
  await withProject(route({ agent: reader, draft: () => "## other-skill\nSay whether the issue is stale. Idle 40 days means stale.",
    judge: (turn) => turn.question.includes("Answer:\nIssue 7 is stale.") }), async (root, _model, env) => {
    promoteSkill(root, "issue-status", seed);
    const run = await runWorkspaceAgent(root, "team-a", contributor, "Is issue 7 stale?");
    const correction = correctRun(root, "team-a", contributor, run.id, "Issue 7 has had no activity for 40 days, so it is stale.");
    const heldOut = join(root, "held-out.json");
    await Bun.write(heldOut, JSON.stringify({ schemaVersion: 2, cases: [
      { id: "goes-stale", question: "Is issue 7 stale yet?", requester: "dev-a", fixtures: [], expect: { contains: ["stale"] } },
      { id: "no-requester", question: "Is issue 7 stale now?", fixtures: [], expect: { notContains: ["stale"] } },
    ] }));
    const record = await draftFromCorrection(root, "team-a", contributor, correction.id, { heldOut });
    const [stale, orphan] = record.rounds[0].cases.heldOut;
    expect(stale).toEqual({ id: "goes-stale", baselinePassed: false, candidatePassed: true, regressed: false,
      failures: { before: ["answer lacks: stale"], after: [] } });
    expect(orphan).toMatchObject({ id: "no-requester", regressed: false, error: { error: "replay_requester_missing" } });
    expect(orphan.error!.message).toContain("requester");
    const shown: any = await runJson([process.execPath, "run", "--silent", "mivu", "skill", "show", record.proposalId!, "--root", root,
      "--workspace", "team-a"], { ...env, MIVU_SKILLS_TOKEN: "sd-dev" }, project);
    expect(shown.drafting.rounds[0].cases.heldOut[0].failures).toEqual({ before: ["answer lacks: stale"], after: [] });
  });
}, 60_000);

test("a held-out requester must be a workspace member", async () => {
  await withProject(route({ agent: reader }), async (root) => {
    promoteSkill(root, "issue-status", "Say whether the issue is stale.");
    const run = await runWorkspaceAgent(root, "team-a", contributor, "Is issue 7 stale?");
    const correction = correctRun(root, "team-a", contributor, run.id, "It is stale.");
    const heldOut = join(root, "held-out.json");
    await Bun.write(heldOut, JSON.stringify({ schemaVersion: 2, cases: [
      { id: "stranger", question: "Is issue 7 stale?", requester: "nobody", fixtures: [], expect: { contains: ["stale"] } }] }));
    const error: any = await draftFromCorrection(root, "team-a", contributor, correction.id, { heldOut }).catch((e) => e);
    expect(error).toMatchObject({ code: "invalid_replay_cases" });
    expect(error.message).toContain("nobody");
    expect(error.message).toContain("requester");
  });
}, 30_000);

test("a draft over 20% growth does not pass and is not replayed", async () => {
  const seed = "x".repeat(100);
  await withProject(route({ agent: reader, draft: () => "y".repeat(121) }), async (root, model) => {
    promoteSkill(root, "issue-status", seed);
    const run = await runWorkspaceAgent(root, "team-a", contributor, "Is issue 7 stale?");
    const correction = correctRun(root, "team-a", contributor, run.id, "It is stale.");
    const before = model.requests.length;
    const record = await draftFromCorrection(root, "team-a", contributor, correction.id);
    expect(record).toMatchObject({ status: "no_pass", proposalId: null });
    expect(record.rounds[0]).toMatchObject({ passed: false, violations: ["draft grows more than 20% over the skill it revises"],
      size: { before: 100, after: 121, change: 21, growth: 0.21 }, cases: { fix: null, variations: [], heldOut: [] } });
    expect(record.rounds).toHaveLength(3);
    expect(model.requests.length - before).toBe(4); // variations and one draft per round; no replay
  });
}, 30_000);

test("drafting stops with the budget error when the spending cap is hit", async () => {
  const priced = (turn: Turn) => {
    const reply = route({ agent: reader, draft: () => "Idle 40 days means stale." })(turn);
    const message = "answer" in reply ? { content: reply.answer }
      : { content: null, tool_calls: reply.calls.map((call, index) => ({ id: "c" + index, type: "function", function: { name: call.name, arguments: JSON.stringify(call.args) } })) };
    return Response.json({ choices: [{ message }], usage: { prompt_tokens: 1, completion_tokens: 1, cost: 0.3 } });
  };
  await withProject(priced, async (root) => {
    const run = await runWorkspaceAgent(root, "team-a", contributor, "Is issue 7 stale?");
    const correction = correctRun(root, "team-a", contributor, run.id, "It is stale.");
    await expect(draftFromCorrection(root, "team-a", contributor, correction.id)).rejects.toMatchObject({ code: "model_budget_exceeded" });
    expect(listDrafts(root, "team-a")).toEqual([]);
  }, { MIVU_MODEL_MAX_USD: "1" });
}, 30_000);

const draftTurns = (model: ReturnType<typeof startScriptedModel>) =>
  model.requests.filter((request) => request.messages[0].content.startsWith("You write a Mivu")).map((request) => request.messages[1].content as string);

test("a draft that passes in round 1 stops after one round", async () => {
  await withProject(route({ agent: labeller, draft: () => "Label stale issues with the `stale` label." }), async (root, model) => {
    const correction = await rejectWithBody(root, true);
    const record = await draftFromCorrection(root, "team-a", reviewer, correction.id);
    expect(record.status).toBe("proposed");
    expect(record.rounds.map(({ passed }) => passed)).toEqual([true]);
    expect(draftTurns(model)).toHaveLength(1);
  });
}, 30_000);

test("failing drafts are revised with the failing traces until round 3 passes, and held-out cases never reach any round", async () => {
  let n = 0;
  const drafts = ["Be careful with issues.", "Be very careful with issues.", "Label stale issues with the `stale` label."];
  await withProject(route({ agent: labeller, draft: () => drafts[n++] }), async (root, model) => {
    const correction = await rejectWithBody(root, true);
    const heldOut = join(root, "held-out.json");
    await Bun.write(heldOut, JSON.stringify({ schemaVersion: 2, cases: [{ id: "secret-case", question: "HELD-OUT question about issue 9",
      fixtures: [], expect: { notContains: ["error"] } }] }));
    const record = await draftFromCorrection(root, "team-a", reviewer, correction.id, { heldOut });
    expect(record.status).toBe("proposed");
    expect(record.rounds.map(({ draft, passed }) => [draft, passed])).toEqual([[drafts[0], false], [drafts[1], false], [drafts[2], true]]);
    for (const round of record.rounds) expect(round.cases.heldOut.map(({ id }) => id)).toContain("secret-case");
    const store = openSkillStore(root, "team-a");
    try { expect(store.show(record.proposalId!).draft).toBe(drafts[2]); } finally { store.close(); }
    const prompts = draftTurns(model);
    expect(prompts).toHaveLength(3);
    expect(prompts[0]).not.toContain("The previous draft failed");
    expect(prompts[1]).toContain("(revise it):\n" + drafts[0]);
    expect(prompts[2]).toContain("(revise it):\n" + drafts[1]);
    const reason = record.rounds[1].cases.fix!.failures[0];
    expect(reason).toBeTruthy();
    expect(prompts[2]).toContain("The previous draft failed these cases:");
    expect(prompts[2]).toContain(JSON.stringify(reason).slice(1, -1));
    for (const prompt of prompts) {
      expect(prompt).not.toContain("HELD-OUT");
      expect(prompt).not.toContain("secret-case");
    }
  });
}, 60_000);

test("a draft that never passes yields a no-pass record keeping all 3 rounds", async () => {
  await withProject(route({ agent: labeller, draft: () => "Be careful." }), async (root, model) => {
    const correction = await rejectWithBody(root, true);
    const record = await draftFromCorrection(root, "team-a", reviewer, correction.id);
    expect(record).toMatchObject({ status: "no_pass", proposalId: null });
    expect(record.rounds).toHaveLength(3);
    expect(record.rounds.every((round) => !round.passed && round.cases.fix?.candidatePassed === false)).toBe(true);
    expect(draftTurns(model)).toHaveLength(3);
    expect(listDrafts(root, "team-a", { correctionId: correction.id })).toEqual([record]);
  });
}, 60_000);

test("the loop checks the spending cap between rounds and keeps the rounds already run", async () => {
  const priced = (turn: Turn) => {
    const reply = route({ agent: labeller, draft: () => "Be careful." })(turn);
    const message = "answer" in reply ? { content: reply.answer }
      : { content: null, tool_calls: reply.calls.map((call, index) => ({ id: "c" + index, type: "function", function: { name: call.name, arguments: JSON.stringify(call.args) } })) };
    return Response.json({ choices: [{ message }], usage: { prompt_tokens: 1, completion_tokens: 1, cost: 0.3 } });
  };
  await withProject(priced, async (root, model) => {
    const correction = await rejectWithBody(root, true);
    const before = model.requests.length;
    const record = await draftFromCorrection(root, "team-a", reviewer, correction.id);
    expect(record).toMatchObject({ status: "no_pass", proposalId: null, stopped: { error: "model_budget_exceeded" } });
    expect(record.rounds).toHaveLength(1);
    expect(model.requests.length - before).toBe(4); // variations, one draft, baseline and candidate replay
    expect(listDrafts(root, "team-a")).toEqual([record]);
  }, { MIVU_MODEL_MAX_USD: "1.2" });
}, 30_000);

test("runtime routes suggest variations, draft and list drafts", async () => {
  await withProject(route({ agent: labeller, variations: ["File the stale ticket"], draft: () => "Label stale issues with `stale`." }), async (root) => {
    const correction = await rejectWithBody(root, true);
    const server = startRuntimeServer(root);
    try {
      const call = async (path: string, body?: unknown, token = "sd-lead") => {
        const response = await fetch(new URL("/v1/workspaces/team-a/corrections/" + correction.id + path, server.url), {
          method: body === undefined ? "GET" : "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
          body: body === undefined ? undefined : JSON.stringify(body) });
        return { status: response.status, body: await response.json() };
      };
      expect(await call("/suggest", {})).toEqual({ status: 200, body: { correctionId: correction.id, variations: [{ id: "v1", question: "File the stale ticket" }] } });
      expect((await call("/draft", { accept: "v1" })).status).toBe(400);
      expect((await call("/draft", {}, "sd-peer")).status).toBe(403);
      const drafted = await call("/draft", { accept: ["v1"] });
      expect(drafted).toMatchObject({ status: 200, body: { status: "proposed", variations: { accepted: ["v1"] } } });
      expect(await call("/drafts")).toEqual({ status: 200, body: [drafted.body] });
    } finally { server.stop(true); }
  });
}, 30_000);

test("#71: the drafting baseline gets the same inputs as replay's; when the model answers differently, the record shows both answers", async () => {
  // A model that is not deterministic: without a skill it calls issue 7 stale only on its second answer (the drafting baseline).
  let plainAnswers = 0;
  const flaky = (turn: Turn): Reply => {
    if (!turn.toolResults.length || turn.system.includes("40 days")) return reader(turn);
    plainAnswers += 1;
    return { answer: (plainAnswers === 2 ? "Issue 7 is stale." : "Issue 7 is open.") + "\n" + skillsLine(turn.system, "") };
  };
  const correctionText = "Issue 7 has had no activity for 40 days, so it is stale.";
  const draft = "Say whether the issue is stale. Idle 40 days means stale.";
  await withProject(route({ agent: flaky, draft: () => draft, judge: (turn) => turn.question.includes("Answer:\nIssue 7 is stale.") }), async (root, model) => {
    const run = await runWorkspaceAgent(root, "team-a", contributor, "Is issue 7 stale?");
    const correction = correctRun(root, "team-a", contributor, run.id, correctionText);
    const start = model.requests.length;
    const record = await draftFromCorrection(root, "team-a", contributor, correction.id);
    const middle = model.requests.length;
    const store = openSkillStore(root, "team-a");
    let replay: any;
    try { replay = await replayLearned(root, "team-a", store, record.proposalId!); } finally { store.close(); }
    // The mismatch: drafting says the fix case passed before the draft; replay says it failed.
    expect(record.rounds[0].cases.fix).toMatchObject({ baselinePassed: true, candidatePassed: true });
    expect(replay.cases[0]).toMatchObject({ id: "fix", baselinePassed: false, candidatePassed: true });
    // Not the code: both baselines send the model the same prompt (no skill, no draft, no correction) and the same judge rubric.
    const baselineAgent = (from: number, to: number) => model.requests.slice(from, to)
      .filter((request) => kind({ system: request.messages[0].content } as Turn) === "agent" && !request.messages[0].content.includes(draft))
      .map((request) => JSON.stringify(request.messages.slice(0, 2)));
    const drafted = baselineAgent(start, middle);
    expect(drafted.length).toBeGreaterThan(0);
    expect(new Set([...drafted, ...baselineAgent(middle, model.requests.length)]).size).toBe(1);
    expect(drafted[0]).not.toContain(correctionText);
    const rubrics = (from: number, to: number) => model.requests.slice(from, to).filter((request) => request.messages[0].content.startsWith("You grade"))
      .map((request) => request.messages[1].content.split("\nAnswer:")[0]);
    expect(new Set([...rubrics(start, middle), ...rubrics(middle, model.requests.length)]).size).toBe(1);
    // The model answered differently. The drafting record shows the baseline's answer and verdict, so a reviewer sees why.
    expect(record.rounds[0].cases.fix!.baseline).toMatchObject({ answer: "Issue 7 is stale.", failures: [],
      judged: { label: "judged", passed: true } });
  });
}, 60_000);
