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
import { draftFromCorrection, draftFromCorrections, failingCases, listDrafts, suggestVariations } from "../src/skill-drafting";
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

type Script = { redact?: (turn: Turn) => string; variations?: string[]; draft?: (turn: Turn) => string; agent: (turn: Turn) => Reply; judge?: (turn: Turn) => boolean };
const kind = (turn: Turn) => turn.system.startsWith("You suggest") ? "suggest" : turn.system.startsWith("You write a Mivu") ? "draft"
  : turn.system.startsWith("You grade") ? "judge" : turn.system.startsWith("You remove") ? "redact" : "agent";

function route(script: Script) {
  return (turn: Turn): Reply => {
    const k = kind(turn);
    if (k === "suggest") return { answer: JSON.stringify({ variations: script.variations ?? [] }) };
    if (k === "draft") return { answer: script.draft ? script.draft(turn) : "Draft." };
    if (k === "redact") {
      if (script.redact) return { answer: script.redact(turn) };
      const [, value, draft] = turn.question.match(/^Value to remove:\n(.*)\n\nSkill:\n([\s\S]*)$/)!;
      return { answer: draft.split(value).join("") };
    }
    if (k === "judge") return { answer: JSON.stringify({ pass: script.judge?.(turn) ?? true, reason: "Checked." }) };
    return script.agent(turn);
  };
}

async function withProject(reply: (turn: Turn) => Reply | Response | Promise<Reply | Response>, run: (root: string, model: ReturnType<typeof startScriptedModel>, env: Record<string, string | undefined>) => Promise<void>, extra: Record<string, string> = {}) {
  const root = await mkdtemp(join(tmpdir(), "mivu-learning-"));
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

async function promoteSkill(root: string, skill: string, draft: string) {
  const store = openSkillStore(root, "team-a");
  const proposal = await store.propose(skill, draft, "Seed.", "lead-a");
  await store.decide(proposal.id, "approved", "lead-a", null);
  await store.saveReplay({ id: crypto.randomUUID(), workspace: "team-a", proposalId: proposal.id, baseRevision: 0, candidateRevision: 1,
    draftSha256: createHash("sha256").update(draft).digest("hex"), verdict: "passed" } as never);
  return await store.deploy(proposal.id, "lead-a");
  
}

/** Proposes a stale issue; labels it only when a skill says so. */
const labeller = (turn: Turn): Reply => ({ calls: [{ name: "issueCreate", args: { repo: "mivu",
  body: turn.system.includes("Label stale issues") ? { title: "Stale", labels: ["stale"] } : { title: "Stale" } } }],
  text: skillsLine(turn.system, "Label stale issues") });

/** Reads issue 7, then calls it stale only when a skill says so. */
const reader = (turn: Turn): Reply => turn.toolResults.length ? { answer: (turn.system.includes("40 days") ? "Issue 7 is stale." : "Issue 7 is open.") + "\n" + skillsLine(turn.system, "40 days") }
  : { calls: [{ name: "getIssue", args: { repo: "mivu", id: "7" } }] };

async function rejectWithBody(root: string, draft: boolean) {
  const run: any = await runWorkspaceAgent(root, "team-a", contributor, "File the stale issue");
  await decidePendingAction(root, "team-a", reviewer, run.actionId, "rejected",
    { note: "It needs the stale label.", suggestedBody: { title: "Stale", labels: ["stale"] }, ...(draft ? { draft: true } : {}) });
  return (await listCorrections(root, "team-a"))[0];
}
import { skillCommand } from "../src/skill-cli";
import { heldOutCases, isHighlightable, traceValues } from "../src/skill-learning";

/** Runs `mivu skill ...` in-process as the member holding `token`. */
const cli = (token: string, ...argv: string[]) => withEnv({ MIVU_SKILLS_TOKEN: token }, () => skillCommand(argv)) as Promise<any>;
const at = (root: string) => ["--root", root, "--workspace", "team-a"];

async function draftStale(root: string, model: ReturnType<typeof startScriptedModel>, heldOut?: string) {
  const run = await runWorkspaceAgent(root, "team-a", contributor, "Is issue 7 stale?");
  const correction = await correctRun(root, "team-a", contributor, run.id, "Issue 7 has had no activity for 40 days, so it is stale.");
  return draftFromCorrection(root, "team-a", reviewer, correction.id, heldOut ? { heldOut } : {});
}

const staleJudge = (turn: Turn) => turn.question.includes("Answer:\nIssue 7 is stale.");

test("the highlight rule skips booleans, small numbers and short single words, and records where each value came from", () => {
  expect([true, null, 7, 365, "open", "closed", "stale", "abc"].filter(isHighlightable)).toEqual([]);
  expect(["2026-10-01", "jane@example.com", "Jane Doe", 48213, "inactive"].filter(isHighlightable)).toHaveLength(5);
  expect(traceValues([
    { tool: "getIssue", args: {}, status: "completed", result: { id: 7, updated: "2026-10-01", owner: { email: "jane@example.com" }, open: true } },
    { tool: "getIssue", args: {}, status: "completed", result: [{ updated: "2026-10-01" }] },
  ] as never)).toEqual([
    { value: "2026-10-01", source: "getIssue (step 1) result.updated" },
    { value: "jane@example.com", source: "getIssue (step 1) result.owner.email" },
  ]);
});

test("a copied customer value blocks approval until resolved; remove edits the draft and requires a fresh fix-case replay", async () => {
  await withProject(route({ agent: reader, draft: () => "Issue 7 updated 2026-10-01 is stale. Idle 40 days means stale.", judge: staleJudge,
    redact: (turn) => turn.question.includes("Value to remove:\n2026-10-01") ? "Issue 7 is stale. Idle 40 days means stale." : "?" }), async (root, model) => {
    const record = await draftStale(root, model);
    const id = record.proposalId!;
    const shown = await cli("sd-lead", "show", id, ...at(root));
    expect(shown.highlights).toEqual([{ id: "h1", value: "2026-10-01", source: "getIssue (step 1) result.updated", decision: null, decidedBy: null }]);
    await expect(cli("sd-lead", "approve", id, ...at(root))).rejects.toMatchObject({ code: "highlights_unresolved" });
    await expect(cli("sd-dev", "highlight", id, "--highlight", "h1", "--decision", "remove", ...at(root))).rejects.toMatchObject({ code: "skill_review_denied" });
    await cli("sd-lead", "highlight", id, "--highlight", "h1", "--decision", "remove", ...at(root));
    const edited = await cli("sd-lead", "show", id, ...at(root));
    // The model rewrote the sentence: no debris such as a dangling "updated" is left.
    expect(edited.draft).toBe("Issue 7 is stale. Idle 40 days means stale.");
    expect(edited.highlights[0]).toMatchObject({ decision: "remove", decidedBy: "lead-a" });
    await expect(cli("sd-lead", "approve", id, ...at(root))).rejects.toMatchObject({ code: "skill_replay_required" });
    const replay = await cli("sd-lead", "replay", id, ...at(root));
    expect(replay.cases.map((row: any) => [row.id, row.candidatePassed])).toEqual([["fix", true]]);
    expect(await cli("sd-lead", "approve", id, ...at(root))).toMatchObject({ status: "approved" });
  });
}, 60_000);

test("keep resolves a highlight without changing the draft; a draft with no copied values needs no resolution", async () => {
  await withProject(route({ agent: reader, draft: () => "Since 2026-10-01, idle 40 days means stale.", judge: staleJudge }), async (root, model) => {
    const id = (await draftStale(root, model)).proposalId!;
    await cli("sd-lead", "highlight", id, "--highlight", "h1", "--decision", "keep", ...at(root));
    expect(await cli("sd-lead", "approve", id, ...at(root))).toMatchObject({ status: "approved", draft: "Since 2026-10-01, idle 40 days means stale." });
  });
}, 60_000);

test("promotion needs the fix case passing and no held-out regressions; the fix case then joins the held-out set; new runs only", async () => {
  let draft = "Idle 40 days means stale.";
  await withProject(route({ agent: reader, draft: () => draft, judge: staleJudge }), async (root, model) => {
    // A held-out case that the stale wording breaks: the answer must not say "stale".
    await mkdir(join(root, ".mivu", "held-out"));
    await Bun.write(join(root, ".mivu", "held-out", "team-a.json"), JSON.stringify({ schemaVersion: 2, cases: [{ id: "keep-open", question: "Is issue 7 open?",
      fixtures: [{ tool: "getIssue", args: { repo: "mivu", id: "7" }, result: { id: 7 } }], expect: { notContains: ["stale"] } }] }));
    const bad = (await draftStale(root, model)).proposalId!;
    await cli("sd-lead", "approve", bad, ...at(root));
    await expect(cli("sd-lead", "promote", bad, ...at(root))).rejects.toMatchObject({ code: "skill_replay_required" });
    await cli("sd-lead", "replay", bad, ...at(root));
    await expect(cli("sd-lead", "promote", bad, ...at(root))).rejects.toMatchObject({ code: "skill_promotion_refused",
      message: expect.stringContaining("held-out case keep-open regresses") });

    // Without the held-out file the gate passes; the promoted fix case joins the held-out set.
    await rm(join(root, ".mivu", "held-out"), { recursive: true });
    const good = (await draftStale(root, model)).proposalId!;
    await cli("sd-lead", "approve", good, ...at(root));
    await cli("sd-lead", "replay", good, ...at(root));
    expect(await cli("sd-lead", "promote", good, ...at(root))).toMatchObject({ proposalId: good });
    const retained = (await heldOutCases(root, "team-a"))!.cases as any[];
    expect(retained.map((item) => item.id)).toEqual(["fix-" + good.replace(/-/g, "").slice(0, 12)]);
    expect(retained[0]).toMatchObject({ question: "Is issue 7 stale?", expect: { judge: expect.any(String) } });

    // A later proposal replays the retained fix case; one that undoes the fix is refused, naming it.
    draft = "Issues are never stale.";
    const undo = await draftStale(root, model);
    expect(undo.rounds[0].cases.heldOut.map(({ id }) => id)).toEqual([retained[0].id]);
  });
}, 90_000);

test("a skill promoted during a run applies only to runs that start after promotion", async () => {
  let promoteNow: (() => Promise<void>) | null = null;
  const agent = route({ agent: reader });
  // The promotion happens between the run's model turns: after the run started, before it finishes.
  await withProject(async (turn) => { const pending = promoteNow; promoteNow = null; await pending?.(); return agent(turn); }, async (root) => {
    promoteNow = async () => { await promoteSkill(root, "issue-status", "Idle 40 days means stale."); };
    const during = await runWorkspaceAgent(root, "team-a", contributor, "Is issue 7 stale?");
    expect(during).toMatchObject({ answer: "Issue 7 is open.", skills: [] });
    const after = await runWorkspaceAgent(root, "team-a", contributor, "Is issue 7 stale?");
    expect(after).toMatchObject({ answer: "Issue 7 is stale.", skills: [{ skill: "issue-status", revision: 1 }] });
  });
}, 30_000);

test("a remove whose rewrite still holds the value is refused and leaves the draft and the highlight unchanged", async () => {
  const draft = 'Greet formally: "Dear Jane," (2026-10-01). Idle 40 days means stale.';
  await withProject(route({ agent: reader, draft: () => draft, judge: staleJudge, redact: () => draft + " Again 2026-10-01." }), async (root, model) => {
    const id = (await draftStale(root, model)).proposalId!;
    const before = model.requests.length;
    await expect(cli("sd-lead", "highlight", id, "--highlight", "h1", "--decision", "remove", ...at(root))).rejects.toMatchObject({ code: "highlight_still_present" });
    expect(model.requests.length).toBe(before + 1);
    const shown = await cli("sd-lead", "show", id, ...at(root));
    expect(shown).toMatchObject({ draft, highlights: [{ id: "h1", decision: null }] });
  });
}, 60_000);

test("runtime route resolves a highlight", async () => {
  await withProject(route({ agent: reader, draft: () => "Since 2026-10-01, idle 40 days means stale.", judge: staleJudge }), async (root, model) => {
    const id = (await draftStale(root, model)).proposalId!;
    const server = startRuntimeServer(root);
    try {
      const call = async (body: unknown, token = "sd-lead", hid = "h1") => {
        const response = await fetch(new URL("/v1/workspaces/team-a/skills/" + id + "/highlights/" + hid, server.url), {
          method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" }, body: JSON.stringify(body) });
        return { status: response.status, body: await response.json() };
      };
      expect((await call({ decision: "maybe" })).status).toBe(400);
      expect((await call({ decision: "keep" }, "sd-dev")).status).toBe(403);
      expect((await call({ decision: "keep" }, "sd-lead", "h9")).status).toBe(404);
      expect(await call({ decision: "remove" })).toMatchObject({ status: 200, body: { highlights: [{ id: "h1", decision: "remove" }] } });
      expect((await call({ decision: "keep" })).status).toBe(409);
      const caps = await (await fetch(new URL("/v1/capabilities", server.url))).json();
      expect(caps.skillHighlights).toBe(true);
    } finally { server.stop(true); }
  });
}, 30_000);

/** Applies the issue skill it is offered (reporting it); calls an issue stale only when the prompt says 40 days, and
 * "inactive" questions only when the prompt also mentions inactivity. */
const patterned = (turn: Turn): Reply => {
  if (!turn.toolResults.length) return { calls: [{ name: "getIssue", args: { repo: "mivu", id: "7" } }] };
  const stale = turn.system.includes("40 days") && (!turn.question.includes("inactive") || turn.system.includes("inactive"));
  return { answer: (stale ? "Issue 7 is stale." : "Issue 7 is open.") + "\n" + skillsLine(turn.system, "") };
};

test("one draft from several corrections must pass every fix case, and promotion keeps all of them as held-out cases (#83)", async () => {
  const drafts = ["Idle 40 days means stale.", "Idle 40 days means stale; inactive means the same."];
  let round = 0;
  await withProject(route({ agent: patterned, draft: () => drafts[Math.min(round++, 1)], judge: staleJudge }), async (root, model) => {
    const seed = await promoteSkill(root, "issue-status", "Say whether the issue is stale. Look at the date of its last update.");
    const correct = async (question: string, text: string) =>
      await correctRun(root, "team-a", contributor, (await runWorkspaceAgent(root, "team-a", contributor, question)).id, text);
    const a = await correct("Is issue 7 stale?", "40 days idle is stale.");
    const b = await correct("Has issue 7 gone stale?", "It has been idle 40 days.");
    const c = await correct("Is issue 7 inactive?", "Inactive for 40 days counts as stale.");
    expect([a, b, c].map((item) => item.skill?.proposalId)).toEqual([seed.proposalId, seed.proposalId, seed.proposalId]);

    const before = model.requests.length;
    const record = await draftFromCorrections(root, "team-a", reviewer, [a.id, b.id, c.id]);
    const calls = model.requests.slice(before).map((request) => request.messages[0].content as string);
    expect(calls.some((system) => system.startsWith("You suggest"))).toBe(false);
    const prompts = model.requests.slice(before).filter((request) => request.messages[0].content.startsWith("You write a Mivu"))
      .map((request) => request.messages[1].content as string);
    for (const text of ["40 days idle is stale.", "It has been idle 40 days.", "Inactive for 40 days counts as stale."]) expect(prompts[0]).toContain(text);

    // Round 1 passes two fix cases but not the "inactive" one, which goes back to the drafter; round 2 passes all three.
    expect(record).toMatchObject({ correctionId: a.id, correctionIds: [a.id, b.id, c.id], status: "proposed", variations: { suggested: [], accepted: [] } });
    expect(record.rounds.map((item) => item.passed)).toEqual([false, true]);
    expect(record.rounds[0].cases.fixes!.map((item) => [item.id, item.candidatePassed])).toEqual([["fix-2", true], ["fix-3", false]]);
    expect(prompts[1]).toContain("Is issue 7 inactive?");
    expect((await listDrafts(root, "team-a", { correctionId: c.id })).map(({ id }) => id)).toEqual([record.id]);

    // The gate replays all three; promotion keeps all three as held-out cases.
    await cli("sd-lead", "approve", record.proposalId!, ...at(root));
    const replay = await cli("sd-lead", "replay", record.proposalId!, ...at(root));
    expect(replay.cases.map((row: any) => row.id)).toEqual(["fix", "fix-2", "fix-3"]);
    await cli("sd-lead", "promote", record.proposalId!, ...at(root));
    const base = "fix-" + record.proposalId!.replace(/-/g, "").slice(0, 12);
    expect(((await heldOutCases(root, "team-a"))!.cases as any[]).map((item) => [item.id, item.question])).toEqual([
      [base, "Is issue 7 stale?"], [base + "-2", "Has issue 7 gone stale?"], [base + "-3", "Is issue 7 inactive?"]]);

    // Corrections on different revisions cannot share a draft; neither can variations.
    const later = await correct("Is issue 7 stale now?", "Still stale.");
    await expect(draftFromCorrections(root, "team-a", reviewer, [a.id, later.id])).rejects.toMatchObject({ code: "invalid_request" });
    await expect(draftFromCorrections(root, "team-a", reviewer, [later.id, later.id])).rejects.toMatchObject({ code: "invalid_request" });
  });
}, 120_000);
