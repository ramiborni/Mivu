import { expect, test } from "bun:test";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withEnv } from "./runtime-harness";
import { startScriptedModel, type Reply, type Turn } from "./scripted-model";
import { runWorkspaceAgent } from "../src/workspace-agent";
import { listPendingActions } from "../src/pending-actions";
import { grade, readExpectation } from "../src/expectations";
import { replaySkill } from "../src/skill-replay";
import type { ContractApproval } from "../src/binding-registry";
import type { LoopOutcome } from "../src/agent-loop";

const sha = "a".repeat(64);
const issueBody = {
  type: "object", required: ["title"], additionalProperties: false,
  properties: { title: { type: "string" }, labels: { type: "array", items: { type: "string" } } },
};
const base = { baseUrlEnv: "TEST_WA_HOST_URL", bearerTokenEnv: "TEST_WA_HOST_TOKEN" };
const getIssue = { method: "GET", path: "/repos/{repo}/issues/{id}", ...base, query: [], description: "Reads one issue." };
const issueCreate = { method: "POST", path: "/repos/{repo}/issues", ...base, query: [], description: "Creates an issue.", body: issueBody, risk: "medium", reviewerRequired: false };

function approval(binding: unknown, write: boolean): ContractApproval {
  return {
    source: { path: "openapi.json", sha256: sha }, binding: binding as never, inputs: [],
    auth: { fingerprint: sha, schemes: ["Token"], mappedBearer: null },
    ...(write ? { write: { suggestedRisk: "medium" as const, riskSource: "method" as const, risk: "medium" as const, reviewerRequired: false } } : {}),
  };
}

const actor = { id: "dev-a", role: "contributor" as const, hostTokenEnv: "TEST_WA_HOST_TOKEN" };
const proposeIssue = (): Reply => ({ calls: [{ name: "issueCreate", args: { repo: "mivu", body: { title: "Stale", labels: ["triage"] } } }] });

async function withProject(reply: (turn: Turn) => Reply, run: (root: string, hostRequests: string[]) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "mivu-write-assert-"));
  const hostRequests: string[] = [];
  const host = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) { hostRequests.push(request.method + " " + request.url); return Response.json({}); } });
  const model = startScriptedModel(reply);
  try {
    await mkdir(join(root, ".mivu"));
    await Bun.write(join(root, ".mivu", "skill-policy.json"), JSON.stringify({
      schemaVersion: 1, workspaces: { "team-a": [{ id: "dev-a", role: "contributor", tokenEnv: "TEST_WA_DEV", hostTokenEnv: "TEST_WA_HOST_TOKEN" }] },
    }));
    await Bun.write(join(root, ".mivu", "bindings.json"), JSON.stringify({
      schemaVersion: 1, tools: { getIssue }, writes: { issueCreate },
      contractSync: { revision: "r1", approvals: { getIssue: approval(getIssue, false), issueCreate: approval(issueCreate, true) } },
    }));
    await withEnv({
      TEST_WA_DEV: "wa-dev", TEST_WA_HOST_TOKEN: "host-token", TEST_WA_HOST_URL: host.url.origin,
      MIVU_MODEL: "write-scripted", MIVU_MODEL_API_KEY: "unused", MIVU_MODEL_BASE_URL: model.url,
    }, () => run(root, hostRequests));
  } finally {
    model.stop();
    host.stop(true);
    await rm(root, { recursive: true, force: true });
  }
}

const proposed: LoopOutcome = {
  status: "pending_action", actionId: null,
  steps: [{ tool: "issueCreate", args: { repo: "mivu", body: { title: "Stale", labels: ["triage"] } }, status: "proposed", actionId: null }],
};
const answered: LoopOutcome = { status: "completed", answer: "Nothing to do.", steps: [] };

test("a case passes on the expected proposal, exact or partial", () => {
  const partial = readExpectation({ write: { operation: "issueCreate", args: { repo: "mivu" }, body: { labels: ["triage"] } } })!;
  expect(grade(partial, proposed)).toEqual({ passed: true, failures: [] });
  const exact = readExpectation({ write: { operation: "issueCreate", match: "exact", args: { repo: "mivu" }, body: { title: "Stale", labels: ["triage"] } } })!;
  expect(grade(exact, proposed)).toEqual({ passed: true, failures: [] });
  expect(grade(readExpectation({ write: true })!, proposed).passed).toBe(true);
});

test("a case fails on a wrong operation or argument", () => {
  expect(grade(readExpectation({ write: { operation: "issueCreate", args: { repo: "other" } } })!, proposed).failures)
    .toEqual(['proposed write issueCreate does not match args {"repo":"other"}']);
  expect(grade(readExpectation({ write: { operation: "issueCreate", body: { title: "Fresh" } } })!, proposed).failures)
    .toEqual(['proposed write issueCreate does not match body {"title":"Fresh"}']);
  expect(grade(readExpectation({ write: { operation: "issueCreate", match: "exact", body: { title: "Stale" } } })!, proposed).passed).toBe(false);
  expect(grade(readExpectation({ write: { operation: "repoDelete" } })!, proposed).failures).toEqual(["expected write repoDelete, proposed issueCreate"]);
  expect(grade(readExpectation({ write: true })!, answered).failures).toEqual(["expected a proposed write"]);
});

test("a no-write control fails when a write is proposed", () => {
  const none = readExpectation({ write: false })!;
  expect(grade(none, answered).passed).toBe(true);
  expect(grade(none, proposed).failures).toEqual(["unexpected proposed write: issueCreate"]);
  expect(readExpectation({ write: { operation: "x", match: "fuzzy" } })).toBeNull();
  expect(readExpectation({ write: "yes" })).toBeNull();
});

test("an evaluation run captures the proposal without storing it or writing to the host", async () => {
  await withProject(proposeIssue, async (root, hostRequests) => {
    const trace = await runWorkspaceAgent(root, "team-a", actor, "label stale issues",
      { review: { skillEnabled: false, expectedSkills: [], onUsage: () => {} } });
    expect(trace).toMatchObject({ status: "pending_action", actionId: null,
      steps: [{ tool: "issueCreate", status: "proposed", actionId: null, args: { repo: "mivu", body: { title: "Stale" } } }] });
    expect((await listPendingActions(root, "team-a"))).toEqual([]);
    expect(hostRequests).toEqual([]);
    expect(grade(readExpectation({ write: { operation: "issueCreate", body: { title: "Stale" } } })!, trace).passed).toBe(true);
  });
}, 30_000);

test("a replay offers writes as proposals, never stores them, and never reaches the host", async () => {
  await withProject((turn) => turn.payload.tools.some((tool: any) => tool.function.name === "issueCreate") ? proposeIssue() : { answer: "no writes offered" },
    async (root, hostRequests) => {
      const file = join(root, "cases.json");
      await Bun.write(file, JSON.stringify({ schemaVersion: 2, cases: [
        { id: "stale", question: "label stale issues", fixtures: [], expect: { write: { operation: "issueCreate", args: { repo: "mivu" } } } },
        { id: "control", question: "read only please", fixtures: [], expect: { write: false } },
      ] }));
      const report = await replaySkill(root, "team-a", { id: "p1", skill: "triage", baseRevision: 0, revision: null, draft: "Label stale issues." }, file);
      expect(report.cases[0]).toMatchObject({ baselinePassed: true, candidatePassed: true,
        candidate: { status: "pending_action", actionId: null, steps: [{ tool: "issueCreate", status: "proposed" }] } });
      expect(report.cases[1].candidate.failures).toEqual(["unexpected proposed write: issueCreate"]);
      expect((await listPendingActions(root, "team-a"))).toEqual([]);
      expect(hostRequests).toEqual([]);
    });
}, 30_000);
