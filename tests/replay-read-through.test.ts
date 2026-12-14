import { expect, test } from "bun:test";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withEnv } from "./runtime-harness";
import { skillsLine, startScriptedModel, type Reply, type Turn } from "./scripted-model";
import { runWorkspaceAgent } from "../src/workspace-agent";
import { correctRun } from "../src/corrections";
import { openSkillStore } from "../src/skill-store";
import { draftFromCorrection, failingCases } from "../src/skill-drafting";
import { learningOf, replayLearned } from "../src/skill-learning";

/**
 * Read-through replay (#65): a replayed run that asks for a read the case has not recorded performs it against the host
 * as the case's original requester, saves the response into the case, and never executes a write.
 */

const base = { baseUrlEnv: "TEST_RT_HOST_URL", bearerTokenEnv: "TEST_RT_SERVICE_TOKEN" };
const issueBody = { type: "object", required: ["title"], properties: { title: { type: "string" } } };
const sha = "e".repeat(64);
const requester = { id: "dev-a", role: "contributor" as const, hostTokenEnv: "TEST_RT_DEV_HOST" };
const reviewer = { id: "lead-a", role: "reviewer" as const, hostTokenEnv: "TEST_RT_LEAD_HOST" };

type Host = { url: string; requests: { method: string; path: string; token: string | null }[]; refuse: Set<string>; stop: () => void };

const kind = (turn: Turn) => turn.system.startsWith("You suggest") ? "suggest" : turn.system.startsWith("You write a Mivu") ? "draft"
  : turn.system.startsWith("You grade") ? "judge" : "agent";

/** Reads issue 7; a skill mentioning issue 8 makes it read issue 8 too, and one mentioning "file" makes it propose an issue. */
const agent = (turn: Turn): Reply => {
  const wantsEight = turn.system.includes("Also read issue 8");
  if (!turn.toolResults.length) return { calls: [{ name: "getIssue", args: { repo: "mivu", id: "7" } }] };
  if (wantsEight && turn.toolResults.length === 1) return { calls: [{ name: "getIssue", args: { repo: "mivu", id: "8" } }] };
  if (turn.system.includes("Then file a follow-up") && !turn.toolResults.some((item) => item?.pending !== undefined || item === null)) {
    return { calls: [{ name: "issueCreate", args: { repo: "mivu", body: { title: "Follow-up" } } }], text: skillsLine(turn.system, "Also read") };
  }
  const titles = turn.toolResults.map((item) => item?.title).filter(Boolean).join(" and ");
  return { answer: "Read " + (titles || "nothing") + ".\n" + skillsLine(turn.system, "Also read") };
};

function route(draft: string) {
  return (turn: Turn): Reply => {
    const k = kind(turn);
    if (k === "suggest") return { answer: JSON.stringify({ variations: [] }) };
    if (k === "draft") return { answer: draft };
    if (k === "judge") return { answer: JSON.stringify({ pass: turn.question.includes("Read issue seven and issue eight"), reason: "Checked." }) };
    return agent(turn);
  };
}

function startHost(): Host {
  const requests: Host["requests"] = [];
  const refuse = new Set<string>();
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    const path = new URL(request.url).pathname;
    requests.push({ method: request.method, path, token: request.headers.get("authorization") });
    if (refuse.has(path)) return new Response("{}", { status: 403 });
    const id = path.split("/").at(-1);
    return Response.json({ number: Number(id), title: id === "8" ? "issue eight" : "issue seven" });
  } });
  return { url: server.url.origin, requests, refuse, stop: () => server.stop(true) };
}

async function withProject(draft: string, run: (root: string, host: Host, vars: Record<string, string>) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "mivu-readthrough-"));
  const host = startHost();
  const model = startScriptedModel(route(draft));
  try {
    await mkdir(join(root, ".mivu"));
    await Bun.write(join(root, ".mivu", "skill-policy.json"), JSON.stringify({ schemaVersion: 1, workspaces: { "team-a": [
      { id: "dev-a", role: "contributor", tokenEnv: "TEST_RT_DEV", hostTokenEnv: "TEST_RT_DEV_HOST" },
      { id: "lead-a", role: "reviewer", tokenEnv: "TEST_RT_LEAD", hostTokenEnv: "TEST_RT_LEAD_HOST" },
    ] } }));
    const write = { method: "POST", path: "/repos/{repo}/issues", ...base, query: [], body: issueBody, risk: "medium", reviewerRequired: false };
    await Bun.write(join(root, ".mivu", "bindings.json"), JSON.stringify({
      schemaVersion: 1, tools: { getIssue: { method: "GET", path: "/repos/{repo}/issues/{id}", ...base, query: [] } },
      writes: { issueCreate: write },
      contractSync: { revision: "r1", approvals: { issueCreate: { source: { path: "openapi.json", sha256: sha }, binding: write, inputs: [],
        auth: { fingerprint: sha, schemes: ["Token"], mappedBearer: null },
        write: { suggestedRisk: "medium", riskSource: "method", risk: "medium", reviewerRequired: false } } } },
    }));
    const vars = { TEST_RT_DEV: "rt-dev", TEST_RT_LEAD: "rt-lead", TEST_RT_DEV_HOST: "dev-host", TEST_RT_LEAD_HOST: "lead-host",
      TEST_RT_SERVICE_TOKEN: "service", TEST_RT_HOST_URL: host.url, MIVU_MODEL: "rt-scripted",
      MIVU_MODEL_API_KEY: "unused", MIVU_MODEL_BASE_URL: model.url };
    await withEnv(vars, () => run(root, host, vars));
  } finally {
    model.stop();
    host.stop();
    await rm(root, { recursive: true, force: true });
  }
}

/** Runs the agent as the requester against the live host, then records a run correction asking for issue 8. */
async function correctedRun(root: string, host: Host) {
  const run = await runWorkspaceAgent(root, "team-a", requester, "What is the state of issue 7?");
  expect(run.steps.map((step) => step.tool)).toEqual(["getIssue"]);
  host.requests.length = 0;
  return correctRun(root, "team-a", requester, run.id, "Also mention issue eight.");
}

test("a draft that needs a read the case lacks fetches it as the requester, passes, and saves it into the fix case only", async () => {
  await withProject("Also read issue 8 and mention it.", async (root, host) => {
    const correction = await correctedRun(root, host);
    const heldOut = join(root, "held-out.json");
    await Bun.write(heldOut, JSON.stringify({ schemaVersion: 2, cases: [{ id: "secret-case", question: "HELD-OUT issue 7 check",
      requester: "dev-a", fixtures: [], expect: { notContains: ["error"] } }] }));
    const record = await draftFromCorrection(root, "team-a", reviewer, correction.id, { heldOut });
    expect(record.status).toBe("proposed");
    expect(record.rounds).toHaveLength(1);
    expect(record.rounds[0].cases.fix).toMatchObject({ baselinePassed: false, candidatePassed: true });
    // Read once per case that misses it (the fix case, then the held-out case), with the requester's credential, never the drafter's.
    expect(host.requests.filter((item) => item.path === "/repos/mivu/issues/8")).toEqual([
      { method: "GET", path: "/repos/mivu/issues/8", token: "Bearer dev-host" }, { method: "GET", path: "/repos/mivu/issues/8", token: "Bearer dev-host" }]);
    expect(host.requests.every((item) => item.method === "GET" && item.token === "Bearer dev-host")).toBe(true);
    const fixtures = learningOf(root, "team-a", record.proposalId!)!.fixCase.fixtures as any[];
    expect(fixtures.map((item) => item.args.id)).toEqual(["7", "8"]);
    expect(fixtures[1].result).toEqual({ number: 8, title: "issue eight" });
    // The held-out case got its own read, saved into that case only.
    const held = await Bun.file(heldOut).json();
    expect(held.cases[0].fixtures.map((item: any) => item.args.id)).toEqual(["7", "8"]);
    // The held-out case's reads stay out of the fix case and variations the drafter is shown.
    const prompt = JSON.stringify(record.rounds.map((round) => [round.cases.fix, round.cases.variations]));
    expect(prompt).not.toContain("HELD-OUT");
  });
}, 60_000);

test("a saved read is reused without the host", async () => {
  await withProject("Also read issue 8 and mention it.", async (root, host) => {
    const correction = await correctedRun(root, host);
    const record = await draftFromCorrection(root, "team-a", reviewer, correction.id);
    expect(record.status).toBe("proposed");
    host.stop();
    const store = openSkillStore(root, "team-a");
    try {
      const report: any = await replayLearned(root, "team-a", store, record.proposalId!);
      expect(report.cases[0]).toMatchObject({ id: "fix", candidatePassed: true });
      expect(report.summary.errors).toEqual([]);
    } finally { store.close(); }
  });
}, 60_000);

test("a refused read errors the case with a clear reason, and is not counted as a failed draft", async () => {
  await withProject("Also read issue 8 and mention it.", async (root, host) => {
    const correction = await correctedRun(root, host);
    host.refuse.add("/repos/mivu/issues/8");
    const record = await draftFromCorrection(root, "team-a", reviewer, correction.id);
    expect(record).toMatchObject({ status: "no_pass", proposalId: null, stopped: { error: "replay_read_refused" } });
    expect(record.stopped!.message).toContain("dev-a");
    expect(record.rounds).toHaveLength(1);
    expect(record.rounds[0].cases.fix).toMatchObject({ candidatePassed: false, error: { error: "replay_read_refused" }, failures: [] });
    expect(failingCases(record.rounds[0])).toEqual([]);
  });
}, 60_000);

test("an unreachable host errors the case with a clear reason", async () => {
  await withProject("Also read issue 8 and mention it.", async (root, host) => {
    const correction = await correctedRun(root, host);
    host.stop();
    const record = await draftFromCorrection(root, "team-a", reviewer, correction.id);
    expect(record).toMatchObject({ status: "no_pass", stopped: { error: "replay_host_unreachable" } });
    expect(record.rounds[0].cases.fix).toMatchObject({ error: { error: "replay_host_unreachable" }, failures: [] });
  });
}, 60_000);

test("a write is never executed during read-through replay, only checked as a proposal", async () => {
  await withProject("Also read issue 8 and mention it. Then file a follow-up.", async (root, host) => {
    const correction = await correctedRun(root, host);
    const record = await draftFromCorrection(root, "team-a", reviewer, correction.id);
    const steps = record.rounds[0].cases.fix!.steps;
    expect(steps.map((step) => [step.tool, step.status])).toEqual([["getIssue", "completed"], ["getIssue", "completed"], ["issueCreate", "proposed"]]);
    expect(host.requests.some((item) => item.method !== "GET")).toBe(false);
    expect(host.requests.filter((item) => item.path === "/repos/mivu/issues/8").length).toBeGreaterThan(0);
  });
}, 60_000);
