import { expect, test } from "bun:test";
import { orderAgent, startScriptedModel } from "./scripted-model";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const cliRoot = join(import.meta.dir, "..");
const tokens = { contributor: "phase1-test-author", reviewer: "phase1-test-reviewer", other: "phase1-test-other" };
const draft = "Describe orders in processing as awaiting dispatch.";

async function withProject(run: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "mivu-skills-"));
  try {
    await mkdir(join(root, ".mivu"));
    await Bun.write(join(root, ".mivu", "skill-policy.json"), JSON.stringify({
      schemaVersion: 1,
      workspaces: {
        "demo-a": [
          { id: "operator-a", role: "contributor", tokenEnv: "TEST_SKILL_AUTHOR" },
          { id: "manager-a", role: "reviewer", tokenEnv: "TEST_SKILL_REVIEWER" },
        ],
        "demo-b": [{ id: "manager-b", role: "reviewer", tokenEnv: "TEST_SKILL_OTHER" }],
      },
    }));
    await Bun.write(join(root, "draft.md"), draft);
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function cli(root: string, action: string, token: string, workspace = "demo-a", ...args: string[]) {
  return cliWithEnv(root, action, token, workspace, {}, ...args);
}

async function cliWithEnv(root: string, action: string, token: string, workspace: string, env: Record<string, string>, ...args: string[]) {
  const child = Bun.spawn([
    process.execPath, "run", "--silent", "mivu", "skill", action, "--root", root, "--workspace", workspace, ...args,
  ], {
    cwd: cliRoot,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...Bun.env, MIVU_SKILLS_TOKEN: token, TEST_SKILL_AUTHOR: tokens.contributor,
      TEST_SKILL_REVIEWER: tokens.reviewer, TEST_SKILL_OTHER: tokens.other, ...env,
    },
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
}

async function propose(root: string, token = tokens.contributor, workspace = "demo-a", correction = "Use awaiting dispatch.") {
  const call = await cli(root, "propose", token, workspace,
    "--skill", "order-status", "--draft", join(root, "draft.md"), "--correction", correction);
  expect(call.exitCode).toBe(0);
  return JSON.parse(call.stdout);
}

test("persists the draft and records a reviewer decision across CLI processes", async () => {
  await withProject(async (root) => {
    const proposal = await propose(root);
    expect(proposal).toMatchObject({
      workspace: "demo-a", skill: "order-status", status: "pending", proposedBy: "operator-a",
      draft, correction: "Use awaiting dispatch.", baseRevision: 0, revision: null,
    });
    const pending = await cli(root, "show", tokens.reviewer, "demo-a", proposal.id);
    expect(JSON.parse(pending.stdout)).toEqual(proposal);
    const approval = await cli(root, "approve", tokens.reviewer, "demo-a", proposal.id, "--note", "Wording confirmed.");
    expect(approval.exitCode).toBe(0);
    expect(JSON.parse(approval.stdout)).toMatchObject({
      id: proposal.id, status: "approved", revision: 1, decidedBy: "manager-a", decisionNote: "Wording confirmed.",
    });
    const after = await cli(root, "list", tokens.contributor);
    expect(JSON.parse(after.stdout)).toEqual([JSON.parse(approval.stdout)]);
  });
}, 30_000);

test("keeps a proposal inside its workspace and makes review role-specific", async () => {
  await withProject(async (root) => {
    const proposal = await propose(root);
    const other = await propose(root, tokens.other, "demo-b", "Use in progress.");
    const deny = await cli(root, "list", tokens.other);
    expect(JSON.parse(deny.stderr).error).toBe("skill_access_denied");
    expect(deny.stdout).toBe("");

    const hidden = await cli(root, "show", tokens.other, "demo-b", proposal.id);
    expect(hidden.exitCode).toBe(1);
    expect(JSON.parse(hidden.stderr).error).toBe("skill_proposal_not_found");
    const inaccessible = await cli(root, "approve", tokens.other, "demo-b", proposal.id);
    expect(JSON.parse(inaccessible.stderr).error).toBe("skill_proposal_not_found");
    const ownList = await cli(root, "list", tokens.other, "demo-b");
    expect(JSON.parse(ownList.stdout)).toEqual([other]);

    const authorDecision = await cli(root, "approve", tokens.contributor, "demo-a", proposal.id);
    expect(authorDecision.exitCode).toBe(1);
    expect(JSON.parse(authorDecision.stderr).error).toBe("skill_review_denied");
    expect(JSON.parse((await cli(root, "show", tokens.reviewer, "demo-a", proposal.id)).stdout).status).toBe("pending");

    const first = JSON.parse((await cli(root, "approve", tokens.reviewer, "demo-a", proposal.id)).stdout);
    const second = JSON.parse((await cli(root, "approve", tokens.other, "demo-b", other.id)).stdout);
    expect(first).toMatchObject({ workspace: "demo-a", revision: 1 });
    expect(second).toMatchObject({ workspace: "demo-b", revision: 1 });
  });
}, 30_000);

test("preserves the original rejection when a decision is retried", async () => {
  await withProject(async (root) => {
    const proposal = await propose(root);
    const rejected = await cli(root, "reject", tokens.reviewer, "demo-a", proposal.id, "--note", "Clarify the wording.");
    expect(rejected.exitCode).toBe(0);
    expect(JSON.parse(rejected.stdout)).toMatchObject({ status: "rejected", revision: null, decidedBy: "manager-a" });
    const retry = await cli(root, "reject", tokens.reviewer, "demo-a", proposal.id, "--note", "A different note.");
    expect(retry.stdout).toBe(rejected.stdout);
    const opposite = await cli(root, "approve", tokens.reviewer, "demo-a", proposal.id);
    expect(opposite.exitCode).toBe(1);
    expect(JSON.parse(opposite.stderr).error).toBe("skill_already_decided");
  });
}, 30_000);

test("allows one winner when approval attempts compete for the same revision", async () => {
  await withProject(async (root) => {
    const first = await propose(root);
    const second = await propose(root, tokens.contributor, "demo-a", "Use ready to ship.");
    const results = await Promise.all([first, second].map(({ id }) => cli(root, "approve", tokens.reviewer, "demo-a", id)));
    expect(results.map(({ exitCode }) => exitCode).sort()).toEqual([0, 1]);
    const winner = JSON.parse(results.find((r) => r.exitCode === 0)!.stdout);
    expect(winner).toMatchObject({ baseRevision: 0, revision: 1, status: "approved" });
    expect(JSON.parse(results.find((r) => r.exitCode === 1)!.stderr).error).toBe("stale_skill_proposal");

    const followup = await propose(root);
    expect(followup.baseRevision).toBe(1);
    const approved = await cli(root, "approve", tokens.reviewer, "demo-a", followup.id);
    expect(JSON.parse(approved.stdout)).toMatchObject({ baseRevision: 1, revision: 2 });
  });
}, 30_000);

test("requires draft and correction and leaves skill credentials out of storage", async () => {
  await withProject(async (root) => {
    const denied = await cli(root, "list", "unknown");
    expect(denied.exitCode).toBe(1);
    expect(await Bun.file(join(root, ".mivu", "mivu.sqlite")).exists()).toBe(false);
    const invalid = await cli(root, "propose", tokens.contributor, "demo-a", "--skill", "order-status");
    expect(invalid.exitCode).toBe(1);
    expect(JSON.parse(invalid.stderr).error).toBe("invalid_skill_draft");
    expect(await Bun.file(join(root, ".mivu", "mivu.sqlite")).exists()).toBe(false);
    const item = await propose(root);
    const result = await cli(root, "approve", tokens.reviewer, "demo-a", item.id);
    expect(result.exitCode).toBe(0);
    const stored = (await Promise.all(["mivu.sqlite", "mivu.sqlite-wal"].map((name) => Bun.file(join(root, ".mivu", name)))
      .map(async (file) => await file.exists() ? await file.text() : ""))).join("");
    expect(stored).toContain("manager-a");
    for (const token of Object.values(tokens)) {
      expect(stored).not.toContain(token);
      expect(result.stdout).not.toContain(token);
    }
  });
}, 30_000);

const replayFixture = join(cliRoot, "examples", "orders", "order-status-replay.json");

async function withReplayModel(run: (
  env: Record<string, string>, requests: any[], liveRequests: () => number,
) => Promise<void>) {
  const requests: any[] = [];
  let liveCount = 0;
  const canary = Bun.serve({
    hostname: "127.0.0.1", port: 0, fetch() {
      liveCount++;
      return Response.json({ status: "unexpected-live-call" });
    },
  });
  const model = startScriptedModel((turn) => {
    requests.push(turn.payload);
    return orderAgent(turn);
  });
  try {
    await run({
      MIVU_MODEL_BASE_URL: model.url, MIVU_MODEL: "scripted-replay",
      MIVU_ORDERS_BASE_URL: canary.url.origin, MIVU_ORDERS_TOKEN: "live-token-marker",
    }, requests, () => liveCount);
  } finally {
    model.stop();
    canary.stop(true);
  }
}

async function registerReplayTool(root: string) {
  const fixture = Bun.file(join(cliRoot, "examples", "orders", ".mivu", "bindings.json"));
  await Bun.write(join(root, ".mivu", "bindings.json"), fixture);
}

test("saves a held-out improvement without dispatching live tools", async () => {
  await withProject(async (root) => {
    await registerReplayTool(root);
    const proposal = await propose(root);
    await withReplayModel(async (env, requests, liveRequests) => {
      const evaluated = await cliWithEnv(root, "replay", tokens.reviewer, "demo-a", env, proposal.id, "--cases", replayFixture);
      expect(evaluated.exitCode).toBe(0);
      const report = JSON.parse(evaluated.stdout);
      expect(report).toMatchObject({
        proposalId: proposal.id, baseRevision: 0, candidateRevision: null, workspace: "demo-a",
        verdict: "passed", model: "scripted-replay", host: "replay-fixtures", baseline: { skills: [] },
        summary: { caseCount: 4, baselinePassed: 2, candidatePassed: 4,
          improved: ["processing-208", "processing-317"], regressed: [] },
      });
      expect(report.cases[0]).toMatchObject({
        id: "processing-208",
        baseline: { status: "completed", answer: "Order ord-208 is processing.", failures: ["answer lacks: awaiting dispatch"],
          steps: [{ tool: "getOrderStatus", args: { workspaceId: "demo-a", orderId: "ord-208" }, status: "completed" }] },
        candidate: { status: "completed", answer: "Order ord-208 is awaiting dispatch.", failures: [] },
      });
      expect(report.cases[3]).toMatchObject({ id: "denied-control", baselinePassed: true, candidatePassed: true,
        candidate: { steps: [{ status: "failed", error: "host_denied", httpStatus: 403 }] } });
      expect(liveRequests()).toBe(0);
      expect(requests).toHaveLength(16);
      for (let i = 0; i < requests.length; i += 4) {
        expect(requests[i].model).toBe(requests[i + 2].model);
        expect(requests[i].tools).toEqual(requests[i + 2].tools);
        expect(requests[i].messages[1]).toEqual(requests[i + 2].messages[1]);
        expect(requests[i + 1].messages[3].content).toEqual(requests[i + 3].messages[3].content);
        expect(requests[i].messages[0].content).not.toContain("awaiting dispatch");
        expect(requests[i + 2].messages[0].content).toContain("awaiting dispatch");
      }
      expect(JSON.stringify(requests)).not.toContain("live-token-marker");

      const show = await cli(root, "show", tokens.reviewer, "demo-a", proposal.id);
      expect(JSON.parse(show.stdout)).toMatchObject({ status: "pending", replays: [report] });
      const foreign = await cli(root, "show", tokens.other, "demo-b", proposal.id);
      expect(JSON.parse(foreign.stderr).error).toBe("skill_proposal_not_found");
    });
  });
}, 30_000);

test("records a regression when the draft changes an unrelated status", async () => {
  await withProject(async (root) => {
    await registerReplayTool(root);
    await Bun.write(join(root, "draft.md"), "Label every order awaiting dispatch.");
    const proposal = await propose(root);
    await withReplayModel(async (env) => {
      const result = await cliWithEnv(root, "replay", tokens.reviewer, "demo-a", env, proposal.id, "--cases", replayFixture);
      expect(result.exitCode).toBe(0);
      const report = JSON.parse(result.stdout);
      expect(report).toMatchObject({ verdict: "regressed", summary: { candidatePassed: 3, regressed: ["shipped-control"] } });
      expect(report.cases[2]).toMatchObject({
        id: "shipped-control", baselinePassed: true,
        candidate: { answer: "Order ord-419 is awaiting dispatch.", failures: ["answer lacks: shipped", "answer includes: awaiting dispatch"] },
      });
      const show = await cli(root, "show", tokens.reviewer, "demo-a", proposal.id);
      expect(JSON.parse(show.stdout).replays).toEqual([report]);
    });
  });
}, 30_000);
