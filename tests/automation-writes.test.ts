import { expect, test } from "bun:test";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runJson, withEnv, project } from "./runtime-harness";
import { startScriptedModel, type Reply, type Turn } from "./scripted-model";
import { automationAction } from "../src/automation";
import { startRuntimeServer } from "../src/server";
import { decidePendingAction, listPendingActions, proposeAction } from "../src/pending-actions";

const sha = "a".repeat(64);
const issueBody = { type: "object", required: ["title"], additionalProperties: false, properties: { title: { type: "string" } } };
const base = { baseUrlEnv: "TEST_AW_HOST_URL", bearerTokenEnv: "TEST_AW_HOST_TOKEN" };
const bindings = {
  getIssue: { method: "GET", path: "/repos/{repo}/issues/{id}", ...base, query: [], description: "Reads one issue." },
  issueCreate: { method: "POST", path: "/repos/{repo}/issues", ...base, query: [], body: issueBody, risk: "medium", reviewerRequired: false },
  repoDelete: { method: "DELETE", path: "/repos/{repo}", ...base, query: [], risk: "high", reviewerRequired: false },
} as const;
const approval = (name: keyof typeof bindings, risk: "medium" | "high" | null) => ({
  source: { path: "openapi.json", sha256: sha }, binding: bindings[name], inputs: [],
  auth: { fingerprint: sha, schemes: ["Token"], mappedBearer: null },
  ...(risk ? { write: { suggestedRisk: risk, riskSource: "method", risk, reviewerRequired: false } } : {}),
});
const tokens = { owner: "aw-test-owner", reviewer: "aw-test-reviewer" };
const owner = { id: "dev-a", role: "contributor" as const, hostTokenEnv: "TEST_AW_HOST_TOKEN" };
const reviewer = { id: "lead-a", role: "reviewer" as const, hostTokenEnv: "TEST_AW_HOST_TOKEN" };

async function withProject(reply: (turn: Turn) => Reply, run: (root: string, hostRequests: string[], offered: string[][]) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "mivu-autowrite-"));
  const hostRequests: string[] = [];
  const offered: string[][] = [];
  const host = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) { hostRequests.push(request.method + " " + new URL(request.url).pathname); return Response.json({}); } });
  const model = startScriptedModel((turn) => { offered.push(turn.payload.tools.map((tool: any) => tool.function.name)); return reply(turn); });
  try {
    await mkdir(join(root, ".mivu"));
    await Bun.write(join(root, ".mivu", "skill-policy.json"), JSON.stringify({ schemaVersion: 1, workspaces: { "team-a": [
      { id: "dev-a", role: "contributor", tokenEnv: "TEST_AW_OWNER", hostTokenEnv: "TEST_AW_HOST_TOKEN" },
      { id: "lead-a", role: "reviewer", tokenEnv: "TEST_AW_REVIEWER", hostTokenEnv: "TEST_AW_HOST_TOKEN" },
    ] } }));
    const { getIssue, issueCreate, repoDelete } = bindings;
    await Bun.write(join(root, ".mivu", "bindings.json"), JSON.stringify({
      schemaVersion: 1, tools: { getIssue }, writes: { issueCreate, repoDelete },
      contractSync: { revision: "r1", approvals: { getIssue: approval("getIssue", null), issueCreate: approval("issueCreate", "medium"), repoDelete: approval("repoDelete", "high") } },
    }));
    await withEnv({ TEST_AW_OWNER: tokens.owner, TEST_AW_REVIEWER: tokens.reviewer, TEST_AW_HOST_TOKEN: "host-token",
      MIVU_MODEL: "aw-scripted", MIVU_MODEL_API_KEY: "unused", TEST_AW_HOST_URL: host.url.origin, MIVU_MODEL_BASE_URL: model.url },
    () => run(root, hostRequests, offered));
  } finally { model.stop(); host.stop(true); await rm(root, { recursive: true, force: true }); }
}

const once = (calls: { name: string; args: Record<string, unknown> }[]) => (turn: Turn): Reply =>
  turn.toolResults.length ? { answer: "Done." } : { calls };
const proposeIssue = once([{ name: "issueCreate", args: { repo: "mivu", body: { title: "Stale" } } }]);
const proposeDelete = once([{ name: "repoDelete", args: { repo: "mivu" } }]);
const act = (actor: typeof owner | typeof reviewer, action: any, input?: string, writes?: string[]) =>
  automationAction(root!, "team-a", actor, action, input, writes === undefined ? {} : { writes });
let root: string | undefined;

async function activeSchedule(dir: string, writes: string[]) {
  root = dir;
  const draft: any = await act(owner, "propose", "Label stale issues every 60 minutes", writes);
  expect(draft).toMatchObject({ status: "draft", writes, writesApprovedBy: null });
  return act(reviewer, "activate", draft.id) as Promise<any>;
}

test("activation approves the write allowlist, and changing it needs review again", async () => {
  await withProject(proposeIssue, async (dir) => {
    const active = await activeSchedule(dir, ["issueCreate"]);
    expect(active).toMatchObject({ status: "active", writes: ["issueCreate"], writesApprovedBy: "lead-a" });
    const changed: any = await act(owner, "allow", active.id, ["issueCreate", "repoDelete"]);
    expect(changed).toMatchObject({ status: "draft", nextDueAt: null, writes: ["issueCreate", "repoDelete"], writesApprovedBy: null });
    expect(await act(reviewer, "tick")).toEqual({ status: "idle" });
    await expect(act(owner, "propose", "Do it every 5 minutes", ["notAWrite"])).rejects.toMatchObject({ code: "invalid_schedule" });
  });
}, 30_000);

test("an allowed write becomes a pending action requested by the owner and linked to schedule, job and run", async () => {
  await withProject(proposeIssue, async (dir, hostRequests) => {
    const active = await activeSchedule(dir, ["issueCreate"]);
    const job: any = await act(reviewer, "tick");
    // The job still carries its answer as a notification for a reviewer to approve (#55).
    expect(job).toMatchObject({ state: "waiting_approval", notification: "Done.", automationId: active.id, refusals: [] });
    expect(job.actionIds).toHaveLength(1);
    const [action] = (await listPendingActions(dir, "team-a"));
    expect(action).toMatchObject({ id: job.actionIds[0], requestedBy: "dev-a", runId: job.runId, state: "pending",
      origin: { automationId: active.id, jobId: job.id } });
    expect(hostRequests).toEqual([]);
    expect(await decidePendingAction(dir, "team-a", reviewer, action.id, "approved")).toMatchObject({ state: "done" });
    expect(hostRequests).toEqual(["POST /repos/mivu/issues"]);
  });
}, 30_000);

test("a write outside the allowlist is refused, recorded on the job, creates nothing, and the run goes on", async () => {
  await withProject(proposeDelete, async (dir, hostRequests) => {
    await activeSchedule(dir, ["issueCreate"]);
    const job: any = await act(reviewer, "tick");
    expect(job).toMatchObject({ state: "waiting_approval", actionIds: [], refusals: [{ operation: "repoDelete", reason: "write_not_allowed" }] });
    expect((await listPendingActions(dir, "team-a"))).toEqual([]);
    expect(hostRequests).toEqual([]);
  });
}, 30_000);

test("an empty allowlist keeps the schedule read-only: no write tools are offered", async () => {
  await withProject(() => ({ answer: "Nothing stale." }), async (dir, _hostRequests, offered) => {
    await activeSchedule(dir, []);
    expect(await act(reviewer, "tick")).toMatchObject({ state: "waiting_approval", notification: "Nothing stale.", actionIds: [], refusals: [] });
    expect(offered.flat()).toEqual(["getIssue"]);
  });
}, 30_000);

test("the CLI sets and shows the allowlist and the action links", async () => {
  await withProject(proposeIssue, async (dir) => {
    const cli = (token: string, ...args: string[]) => runJson([process.execPath, "run", "--silent", "mivu", "automation", ...args,
      "--root", dir, "--workspace", "team-a"], { ...Bun.env, MIVU_SKILLS_TOKEN: token }, project);
    const draft = await cli(tokens.owner, "propose", "Label stale issues every 60 minutes", "--writes", "issueCreate");
    expect(draft).toMatchObject({ writes: ["issueCreate"] });
    expect(await cli(tokens.owner, "allow", draft.id, "--writes", "")).toMatchObject({ writes: [] });
    expect(await cli(tokens.owner, "allow", draft.id, "--writes", "issueCreate")).toMatchObject({ writes: ["issueCreate"] });
    expect(await cli(tokens.reviewer, "activate", draft.id)).toMatchObject({ writesApprovedBy: "lead-a" });
    expect((await cli(tokens.owner, "list"))[0]).toMatchObject({ status: "active", pausedReason: null });
    const job = await cli(tokens.reviewer, "tick");
    expect(job.actionIds).toHaveLength(1);
    const actions = await runJson([process.execPath, "run", "--silent", "mivu", "action", "list", "--root", dir, "--workspace", "team-a"],
      { ...Bun.env, MIVU_SKILLS_TOKEN: tokens.owner }, project);
    expect(actions[0]).toMatchObject({ id: job.actionIds[0], origin: { automationId: draft.id, jobId: job.id } });
  });
}, 60_000);

test("the runtime API sets the allowlist, refuses unknown writes, and shows the action links", async () => {
  await withProject(proposeIssue, async (dir) => {
    const server = startRuntimeServer(dir, 0);
    try {
      const post = async (token: string, body: object) => {
        const response = await fetch(new URL("/v1/workspaces/team-a/automation", server.url), { method: "POST",
          headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" }, body: JSON.stringify(body) });
        return { status: response.status, body: await response.json() as any };
      };
      expect((await (await fetch(new URL("/v1/capabilities", server.url), { headers: { Authorization: "Bearer " + tokens.owner } })).json() as any)
        .automationWrites).toBe(true);
      expect((await (await fetch(new URL("/v1/capabilities", server.url), { headers: { Authorization: "Bearer " + tokens.owner } })).json() as any)
        .automationLimits).toBe(true);
      const draft = await post(tokens.owner, { action: "propose", input: "Label stale issues every 60 minutes", writes: ["issueCreate"] });
      expect(draft).toMatchObject({ status: 200, body: { writes: ["issueCreate"], writesApprovedBy: null } });
      expect(await post(tokens.owner, { action: "allow", input: draft.body.id, writes: ["nope"] })).toMatchObject({ status: 400, body: { error: "invalid_schedule" } });
      expect(await post(tokens.owner, { action: "allow", input: draft.body.id, writes: "issueCreate" })).toMatchObject({ status: 400, body: { error: "invalid_automation" } });
      expect(await post(tokens.owner, { action: "tick", writes: [] })).toMatchObject({ status: 400 });
      expect((await post(tokens.reviewer, { action: "activate", input: draft.body.id })).body).toMatchObject({ writesApprovedBy: "lead-a" });
      expect(await post(tokens.owner, { action: "resume", input: draft.body.id })).toMatchObject({ status: 409, body: { error: "automation_not_paused" } });
      expect((await post(tokens.owner, { action: "list" })).body[0]).toMatchObject({ status: "active", pausedReason: null });
      const job = (await post(tokens.reviewer, { action: "tick" })).body;
      expect(job).toMatchObject({ state: "waiting_approval", automationId: draft.body.id });
      expect((await listPendingActions(dir, "team-a"))[0]).toMatchObject({ id: job.actionIds[0], origin: { automationId: draft.body.id, jobId: job.id } });
    } finally { await server.stop(true); }
  });
}, 30_000);

// #41: limits on automation writes.
const issue = (title: string) => ({ name: "issueCreate", args: { repo: "mivu", body: { title } } });

test("an automation's duplicate of a pending action is skipped and recorded; an interactive duplicate is only flagged", async () => {
  await withProject(once([issue("Stale"), issue("Stale")]), async (dir) => {
    const interactive = await proposeAction(dir, "team-a", owner, "run-x", "issueCreate", { repo: "mivu", body: { title: "Stale" } });
    const again = await proposeAction(dir, "team-a", owner, "run-y", "issueCreate", { repo: "mivu", body: { title: "Stale" } });
    expect(again.duplicateOf).toEqual([interactive.id]);
    await activeSchedule(dir, ["issueCreate"]);
    const job: any = await act(reviewer, "tick");
    expect(job.actionIds).toEqual([]);
    expect(job.refusals).toEqual([{ operation: "issueCreate", reason: "skipped_duplicate" }, { operation: "issueCreate", reason: "skipped_duplicate" }]);
    expect((await listPendingActions(dir, "team-a"))).toHaveLength(2);
  });
}, 30_000);

test("a run proposing more than 5 actions creates 5 and records the rest as over the cap", async () => {
  await withProject(once(["a", "b", "c", "d", "e", "f", "g"].map(issue)), async (dir) => {
    await activeSchedule(dir, ["issueCreate"]);
    const job: any = await act(reviewer, "tick");
    expect(job).toMatchObject({ state: "waiting_approval" });
    expect(job.actionIds).toHaveLength(5);
    expect(job.refusals).toEqual([{ operation: "issueCreate", reason: "over_cap" }, { operation: "issueCreate", reason: "over_cap" }]);
    expect((await listPendingActions(dir, "team-a"))).toHaveLength(5);
  });
}, 30_000);

test("at 20 waiting actions the schedule pauses with a reason and is not run; the owner can resume it", async () => {
  let turns = 0;
  await withProject((turn) => { turns++; return once([issue("new")])(turn); }, async (dir) => {
    const active = await activeSchedule(dir, ["issueCreate"]);
    for (let i = 0; i < 20; i++) {
      await proposeAction(dir, "team-a", owner, "run-" + i, "issueCreate", { repo: "mivu", body: { title: "t" + i } }, Date.now(),
        { origin: { automationId: active.id, jobId: "seed" } });
    }
    const job: any = await act(reviewer, "tick");
    expect(job).toMatchObject({ state: "failed", runId: null, refusals: [{ operation: "*", reason: "schedule_paused" }] });
    expect(turns).toBe(0);
    const [paused]: any = await act(owner, "list");
    expect(paused).toMatchObject({ status: "paused", pausedReason: expect.stringContaining("20") });
    expect(await act(reviewer, "tick")).toEqual({ status: "idle" });
    await expect(act({ id: "dev-b", role: "contributor", hostTokenEnv: "x" } as any, "resume", active.id)).rejects.toMatchObject({ code: "skill_review_denied" });
    expect(await act(owner, "resume", active.id)).toMatchObject({ status: "active", pausedReason: null });
    await act(owner, "allow", active.id, ["issueCreate"]);
    await act(reviewer, "activate", active.id);
    expect(await act(reviewer, "tick")).toMatchObject({ refusals: [{ operation: "*", reason: "schedule_paused" }] });
    await expect(act(owner, "resume", active.id)).resolves.toMatchObject({ status: "active" });
    expect((await act(reviewer, "resume", active.id).catch((error) => error)).code).toBe("automation_not_paused");
  });
}, 30_000);

test("run now: the owner runs one job right away under the schedule's rules, leaving its next due time alone (#55)", async () => {
  await withProject(proposeIssue, async (dir) => {
    const active = await activeSchedule(dir, ["issueCreate"]);
    expect(await act(reviewer, "tick")).toMatchObject({ state: "waiting_approval" });
    const before: any = (await act(owner, "list") as any[]).find((item) => item.id === active.id);
    const job: any = await act(owner, "run", active.id);
    expect(job).toMatchObject({ automationId: active.id, actionIds: [], refusals: [{ operation: "issueCreate", reason: "skipped_duplicate" }] });
    const after: any = (await act(owner, "list") as any[]).find((item) => item.id === active.id);
    expect(after.nextDueAt).toBe(before.nextDueAt);
    await act(owner, "allow", active.id, ["issueCreate"]);
    await expect(act(owner, "run", active.id)).rejects.toMatchObject({ code: "automation_not_active" });
    await expect(act({ ...owner, id: "someone-else" }, "run", active.id)).rejects.toMatchObject({ code: "skill_review_denied" });
  });
}, 30_000);
