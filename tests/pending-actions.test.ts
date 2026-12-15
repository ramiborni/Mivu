import { expect, test } from "bun:test";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runJson, withEnv, project } from "./runtime-harness";
import { startScriptedModel, type Reply, type Turn } from "./scripted-model";
import { runWorkspaceAgent } from "../src/workspace-agent";
import { decidePendingAction, listPendingActions, proposeAction, showPendingAction } from "../src/pending-actions";
import { manualClock, useClock } from "../src/clock";
import { destinationAction } from "../src/destinations";
import { settleActionNotices } from "../src/pending-actions";
import { startWebhookReceiver } from "./webhook-receiver";
import { automations } from "../src/operations";
import { readRegistry, withRegistryLock, type ContractApproval } from "../src/binding-registry";

const sha = "a".repeat(64);
const issueBody = {
  type: "object", required: ["title"], additionalProperties: false,
  properties: { title: { type: "string", maxLength: 50 }, labels: { type: "array", items: { type: "string" } } },
};
const base = { baseUrlEnv: "TEST_PA_HOST_URL", bearerTokenEnv: "TEST_PA_HOST_TOKEN" };
const bindings = {
  getIssue: { method: "GET", path: "/repos/{repo}/issues/{id}", ...base, query: [], description: "Reads one issue." },
  issueCreate: { method: "POST", path: "/repos/{repo}/issues", ...base, query: [], description: "Creates an issue.", body: issueBody, risk: "medium", reviewerRequired: false },
  repoDelete: { method: "DELETE", path: "/repos/{repo}", ...base, query: [], risk: "high", reviewerRequired: false },
} as const;

function approval(name: keyof typeof bindings, risk: "low" | "medium" | "high" | null): ContractApproval {
  return {
    source: { path: "openapi.json", sha256: sha }, binding: bindings[name] as never,
    inputs: [], auth: { fingerprint: sha, schemes: ["Token"], mappedBearer: null },
    ...(risk ? { write: { suggestedRisk: risk, riskSource: "method" as const, risk, reviewerRequired: false } } : {}),
  };
}

const members = { contributor: "pa-test-contributor", reviewer: "pa-test-reviewer", other: "pa-test-other" };
const env = {
  TEST_PA_CONTRIBUTOR: members.contributor, TEST_PA_REVIEWER: members.reviewer, TEST_PA_OTHER: members.other,
  TEST_PA_HOST_TOKEN: "host-token", MIVU_MODEL: "pending-scripted", MIVU_MODEL_API_KEY: "unused",
};
const contributor = { id: "dev-a", role: "contributor" as const, hostTokenEnv: "TEST_PA_HOST_TOKEN" };
const reviewer = { id: "lead-a", role: "reviewer" as const, hostTokenEnv: "TEST_PA_HOST_TOKEN" };

async function withProject(reply: (turn: Turn) => Reply, run: (root: string, hostRequests: string[]) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "mivu-pending-"));
  const hostRequests: string[] = [];
  const host = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) { hostRequests.push(request.method + " " + request.url); return Response.json({}); } });
  const model = startScriptedModel(reply);
  try {
    await mkdir(join(root, ".mivu"));
    await Bun.write(join(root, ".mivu", "skill-policy.json"), JSON.stringify({
      schemaVersion: 1,
      workspaces: {
        "team-a": [
          { id: "dev-a", role: "contributor", tokenEnv: "TEST_PA_CONTRIBUTOR", hostTokenEnv: "TEST_PA_HOST_TOKEN" },
          { id: "lead-a", role: "reviewer", tokenEnv: "TEST_PA_REVIEWER", hostTokenEnv: "TEST_PA_HOST_TOKEN" },
        ],
        "team-b": [{ id: "lead-b", role: "reviewer", tokenEnv: "TEST_PA_OTHER", hostTokenEnv: "TEST_PA_HOST_TOKEN" }],
      },
    }));
    const { getIssue, issueCreate, repoDelete } = bindings;
    await Bun.write(join(root, ".mivu", "bindings.json"), JSON.stringify({
      schemaVersion: 1, tools: { getIssue }, writes: { issueCreate, repoDelete },
      contractSync: { revision: "r1", approvals: {
        getIssue: approval("getIssue", null), issueCreate: approval("issueCreate", "medium"), repoDelete: approval("repoDelete", "high"),
      } },
    }));
    await withEnv({ ...env, TEST_PA_HOST_URL: host.url.origin, MIVU_MODEL_BASE_URL: model.url }, () => run(root, hostRequests));
  } finally {
    model.stop();
    host.stop(true);
    await rm(root, { recursive: true, force: true });
  }
}

const proposeIssue: (turn: Turn) => Reply = () => ({ calls: [{ name: "issueCreate", args: { repo: "mivu", body: { title: "Stale", labels: ["triage"] } } }] });
const proposeDelete: (turn: Turn) => Reply = () => ({ calls: [{ name: "repoDelete", args: { repo: "mivu" } }] });

test("approved writes are offered as tools that propose an action", async () => {
  let offered: any[] = [];
  await withProject((turn) => { offered = turn.payload.tools; return { answer: "ok" }; }, async (root) => {
    await runWorkspaceAgent(root, "team-a", contributor, "hi");
    const create = offered.find((tool) => tool.function.name === "issueCreate").function;
    expect(create.description).toContain("Proposes");
    expect(create.description).toContain("approve");
    expect(create.parameters).toMatchObject({ required: ["repo", "body"], properties: { repo: { type: "string" }, body: issueBody } });
    expect(offered.find((tool) => tool.function.name === "repoDelete").function.parameters.required).toEqual(["repo"]);
  });
}, 30_000);

test("a proposal ends the run with a pending action and sends nothing to the host", async () => {
  await withProject(proposeIssue, async (root, hostRequests) => {
    const run = await runWorkspaceAgent(root, "team-a", contributor, "File an issue");
    expect(run).toMatchObject({ status: "pending_action", steps: [{ tool: "issueCreate", status: "proposed" }] });
    const action = (await showPendingAction(root, "team-a", (run as any).actionId));
    expect(action).toMatchObject({
      id: (run as any).actionId, workspace: "team-a", runId: run.id, operation: "issueCreate", method: "POST",
      path: "/repos/mivu/issues", body: { title: "Stale", labels: ["triage"] }, risk: "medium", reviewerRequired: false,
      requestedBy: "dev-a", state: "pending", decidedBy: null, decidedAt: null,
    });
    expect(Date.parse(action.expiresAt) - Date.parse(action.createdAt)).toBe(24 * 3600_000);
    expect((run.steps[0] as any).actionId).toBe(action.id);
    expect(hostRequests).toEqual([]);
  });
}, 30_000);

test("an invalid body fails the run with a clear error and stores nothing", async () => {
  await withProject(() => ({ calls: [{ name: "issueCreate", args: { repo: "mivu", body: { title: 7 } } }] }), async (root) => {
    const run = await runWorkspaceAgent(root, "team-a", contributor, "File an issue");
    expect(run).toMatchObject({ status: "failed", error: "invalid_action_body", message: "$.title must be string" });
    expect((await listPendingActions(root, "team-a"))).toEqual([]);
  });
}, 30_000);

test("the requester may approve a medium-risk action, but not a high-risk one", async () => {
  await withProject(proposeIssue, async (root) => {
    const run: any = await runWorkspaceAgent(root, "team-a", contributor, "File an issue");
    const approved = await decidePendingAction(root, "team-a", contributor, run.actionId, "approved");
    expect(approved).toMatchObject({ state: "done", decidedBy: "dev-a" });
    expect(Number.isNaN(Date.parse(approved.decidedAt!))).toBe(false);
  });
  await withProject(proposeDelete, async (root) => {
    const run: any = await runWorkspaceAgent(root, "team-a", contributor, "Delete the repo");
    expect((await showPendingAction(root, "team-a", run.actionId))).toMatchObject({ risk: "high", body: null, path: "/repos/mivu" });
    await expect(decidePendingAction(root, "team-a", contributor, run.actionId, "approved")).rejects.toMatchObject({ code: "pending_action_review_denied" });
    expect((await showPendingAction(root, "team-a", run.actionId)).state).toBe("pending");
  });
}, 30_000);

test("a reviewer who is not the requester approves a high-risk action; a reviewer cannot approve their own", async () => {
  await withProject(proposeDelete, async (root) => {
    const run: any = await runWorkspaceAgent(root, "team-a", contributor, "Delete the repo");
    expect(await decidePendingAction(root, "team-a", reviewer, run.actionId, "approved")).toMatchObject({ state: "done", decidedBy: "lead-a" });
    const own: any = await runWorkspaceAgent(root, "team-a", reviewer, "Delete the repo");
    await expect(decidePendingAction(root, "team-a", reviewer, own.actionId, "approved")).rejects.toMatchObject({ code: "pending_action_review_denied" });
  });
}, 30_000);

test("reviewer-required applies at any risk level", async () => {
  await withProject(proposeIssue, async (root) => {
    const run: any = await runWorkspaceAgent(root, "team-a", contributor, "File an issue");
    await withRegistryLock(root, async ({ manifest }) => {
      const required = { ...bindings.issueCreate, reviewerRequired: true };
      const record = { ...approval("issueCreate", "medium"), binding: required as never };
      record.write!.reviewerRequired = true;
      return { manifest: { ...manifest, writes: { ...manifest.writes, issueCreate: required },
        contractSync: { revision: "r2", approvals: { ...manifest.contractSync!.approvals, issueCreate: record } } }, result: null };
    });
    const second: any = await runWorkspaceAgent(root, "team-a", contributor, "File an issue");
    expect((await showPendingAction(root, "team-a", second.actionId)).reviewerRequired).toBe(true);
    await expect(decidePendingAction(root, "team-a", contributor, second.actionId, "approved")).rejects.toMatchObject({ code: "pending_action_review_denied" });
    expect((await decidePendingAction(root, "team-a", reviewer, second.actionId, "approved")).state).toBe("done");
    // The first action was pinned before the change, so its approval re-check refuses it.
    await expect(decidePendingAction(root, "team-a", reviewer, run.actionId, "approved")).rejects.toMatchObject({ code: "pending_action_stale" });
  });
}, 30_000);

test("advancing the injected clock past an action's expiry expires it without sleeping", async () => {
  const clock = manualClock(Date.parse("2026-12-01T09:00:00Z"));
  const restore = useClock(clock);
  try {
    await withProject(proposeIssue, async (root) => {
      const run: any = await runWorkspaceAgent(root, "team-a", contributor, "File an issue");
      expect((await showPendingAction(root, "team-a", run.actionId))).toMatchObject({ state: "pending", createdAt: "2026-12-01T09:00:00.000Z" });
      clock.advance(24 * 3600_000 + 1);
      expect((await listPendingActions(root, "team-a"))[0].state).toBe("expired");
      await expect(decidePendingAction(root, "team-a", contributor, run.actionId, "approved"))
        .rejects.toMatchObject({ code: "pending_action_expired" });
    });
  } finally { restore(); }
}, 30_000);

test("automation due times and job leases follow the injected clock", async () => {
  const root = await mkdtemp(join(tmpdir(), "mivu-clock-"));
  const clock = manualClock(Date.parse("2026-12-01T09:00:00Z"));
  const restore = useClock(clock);
  await mkdir(join(root, ".mivu"));
  const ops = automations(root, "team-a");
  try {
    const schedule = await ops.activate((await ops.propose("dev-a", "Anything stale?", 60)).id);
    expect(schedule.nextDueAt).toBe(clock.now());
    const first = (await ops.claim())!;
    expect(first.leaseUntil).toBe(clock.now() + 120_000);
    expect(await ops.claim()).toBeNull();
    clock.advance(120_000);
    const reclaimed = (await ops.claim())!;
    expect(reclaimed.id).toBe(first.id);
    await expect(ops.finish(first, null, null)).rejects.toMatchObject({ code: "job_lease_lost" });
    await ops.finish(reclaimed, null, null);
    clock.advance(3600_000);
    expect((await ops.claim())!.dueAt).toBe(Date.parse("2026-12-01T10:00:00Z"));
  } finally { restore(); await rm(root, { recursive: true, force: true }); }
});

test("a pending action expires after 24 hours", async () => {
  await withProject(proposeIssue, async (root) => {
    const run: any = await runWorkspaceAgent(root, "team-a", contributor, "File an issue");
    const later = Date.now() + 24 * 3600_000 + 1;
    await expect(decidePendingAction(root, "team-a", contributor, run.actionId, "approved", { now: later }))
      .rejects.toMatchObject({ code: "pending_action_expired" });
    expect((await showPendingAction(root, "team-a", run.actionId, later)).state).toBe("expired");
    expect((await listPendingActions(root, "team-a", later))[0].state).toBe("expired");
  });
}, 30_000);

test("a contract change between proposal and approval refuses the approval", async () => {
  await withProject(proposeIssue, async (root) => {
    const run: any = await runWorkspaceAgent(root, "team-a", contributor, "File an issue");
    await withRegistryLock(root, async ({ manifest }) => {
      const changed = { ...bindings.issueCreate, body: { ...issueBody, required: ["title", "labels"] } };
      return { manifest: { ...manifest, writes: { ...manifest.writes, issueCreate: changed },
        contractSync: { revision: "r2", approvals: { ...manifest.contractSync!.approvals,
          issueCreate: { ...approval("issueCreate", "medium"), binding: changed as never } } } }, result: null };
    });
    await expect(decidePendingAction(root, "team-a", contributor, run.actionId, "approved")).rejects.toMatchObject({ code: "pending_action_stale" });
    expect((await showPendingAction(root, "team-a", run.actionId)).state).toBe("pending");
    expect((await readRegistry(root)).manifest.writes).toBeDefined();
  });
}, 30_000);

test("rejection is recorded, and a decided action cannot be decided again", async () => {
  await withProject(proposeIssue, async (root) => {
    const run: any = await runWorkspaceAgent(root, "team-a", contributor, "File an issue");
    const other = { id: "dev-x", role: "contributor" as const };
    await expect(decidePendingAction(root, "team-a", other, run.actionId, "rejected")).rejects.toMatchObject({ code: "pending_action_review_denied" });
    expect(await decidePendingAction(root, "team-a", reviewer, run.actionId, "rejected", { note: "Duplicate." }))
      .toMatchObject({ state: "rejected", decidedBy: "lead-a", note: "Duplicate." });
    await expect(decidePendingAction(root, "team-a", contributor, run.actionId, "approved")).rejects.toMatchObject({ code: "pending_action_not_pending" });
  });
}, 30_000);

test("pending actions are never visible from another workspace", async () => {
  await withProject(proposeIssue, async (root) => {
    const run: any = await runWorkspaceAgent(root, "team-a", contributor, "File an issue");
    expect((await listPendingActions(root, "team-b"))).toEqual([]);
    await expect(showPendingAction(root, "team-b", run.actionId)).rejects.toThrow(expect.objectContaining({ code: "pending_action_not_found" }));
    const outsider = { id: "lead-b", role: "reviewer" as const };
    await expect(decidePendingAction(root, "team-b", outsider, run.actionId, "approved")).rejects.toMatchObject({ code: "pending_action_not_found" });
  });
}, 30_000);

test("the CLI lists, shows, approves and rejects pending actions", async () => {
  await withProject(proposeIssue, async (root) => {
    const first: any = await runWorkspaceAgent(root, "team-a", contributor, "File an issue");
    const second: any = await runWorkspaceAgent(root, "team-a", contributor, "File another");
    const cli = (token: string, ...args: string[]) => runJson([process.execPath, "run", "--silent", "mivu", "action", ...args,
      "--root", root, "--workspace", "team-a"], { ...Bun.env, MIVU_SKILLS_TOKEN: token }, project);
    expect((await cli(members.contributor, "list")).map((item: any) => item.id)).toEqual([second.actionId, first.actionId]);
    expect(await cli(members.contributor, "show", first.actionId)).toMatchObject({ operation: "issueCreate", state: "pending" });
    expect(await cli(members.contributor, "approve", first.actionId)).toMatchObject({ state: "done", decidedBy: "dev-a" });
    expect(await cli(members.reviewer, "reject", second.actionId, "--note", "Not now.")).toMatchObject({ state: "rejected", decidedBy: "lead-a", note: "Not now." });
    expect(await cli(members.other, "list").catch((error: Error) => error.message)).toContain("skill_access_denied");
  });
}, 30_000);

test("a proposal repeating a pending request, or one done in the last 24 hours, is flagged as a duplicate and still stored", async () => {
  await withProject(proposeIssue, async (root) => {
    const issue = { repo: "mivu", body: { title: "Stale", labels: ["triage"] } };
    const now = Date.now();
    const first = await proposeAction(root, "team-a", contributor, "run-1", "issueCreate", issue, now);
    expect(first.duplicateOf).toEqual([]);
    const second = await proposeAction(root, "team-a", contributor, "run-2", "issueCreate", issue, now + 1_000);
    expect(second).toMatchObject({ state: "pending", duplicateOf: [first.id] });
    const other = await proposeAction(root, "team-a", contributor, "run-3", "issueCreate", { repo: "mivu", body: { title: "Other" } }, now + 2_000);
    expect(other.duplicateOf).toEqual([]);
    expect((await listPendingActions(root, "team-a"))).toHaveLength(3);
    await decidePendingAction(root, "team-a", contributor, first.id, "approved", { now: now + 3_000 });
    await decidePendingAction(root, "team-a", contributor, second.id, "rejected", { now: now + 3_000 });
    const third = await proposeAction(root, "team-a", contributor, "run-4", "issueCreate", issue, now + 2 * 3600_000);
    expect(third.duplicateOf).toEqual([first.id]);
    expect(third.duplicates).toEqual([{ id: first.id, state: "done", at: new Date(now + 3_000).toISOString() }]);
    const muchLater = await proposeAction(root, "team-a", reviewer, "run-5", "issueCreate", issue, now + 27 * 3600_000);
    expect(muchLater.duplicateOf).toEqual([]);
  });
}, 30_000);

test("the CLI's action show and list print a note for a duplicate", async () => {
  await withProject(proposeIssue, async (root) => {
    const first: any = await runWorkspaceAgent(root, "team-a", contributor, "File an issue");
    const second: any = await runWorkspaceAgent(root, "team-a", contributor, "File it again");
    const cli = async (...args: string[]) => {
      const child = Bun.spawn([process.execPath, "run", "--silent", "mivu", "action", ...args, "--root", root, "--workspace", "team-a"],
        { cwd: project, env: { ...Bun.env, MIVU_SKILLS_TOKEN: members.contributor }, stdout: "pipe", stderr: "pipe" });
      const [exit, stdout, stderr] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
      expect(exit).toBe(0);
      return { json: JSON.parse(stdout), stderr };
    };
    const shown = await cli("show", second.actionId);
    expect(shown.json.duplicateOf).toEqual([first.actionId]);
    expect(shown.stderr).toContain("Note: action " + second.actionId + " is the same request as " + first.actionId + " (pending, proposed just now).");
    const listed = await cli("list");
    expect(listed.stderr.trim().split("\n")).toEqual(["Note: action " + second.actionId + " is the same request as " + first.actionId + " (pending, proposed just now)."]);
    expect((await cli("show", first.actionId)).stderr).toBe("");
  });
}, 30_000);

test("a failed action.waiting is resent with the same delivery ID once its retry is due, and dropped once the action is decided", async () => {
  const receiver = startWebhookReceiver();
  const time = manualClock(Date.now());
  const restore = useClock(time);
  try {
    await withProject(proposeIssue, async (root) => {
      const { retryDueDeliveries } = await import("../src/automation");
      const lead = { id: "lead-a", role: "reviewer" as const };
      const waiting: any = await destinationAction(root, "team-a", lead, "add", { name: "ops", url: receiver.url, events: ["action.waiting"], allowPrivate: true });
      receiver.setSecrets([waiting.secret]);
      receiver.failNext(503);
      const action = await proposeAction(root, "team-a", contributor, "run-1", "issueCreate", { repo: "mivu", body: { title: "T" } }, time.now());
      await settleActionNotices();
      expect(receiver.received.map((item) => item.status)).toEqual([503]);
      expect(await retryDueDeliveries(root, "team-a")).toEqual([]);
      time.advance(60_000);
      const [retried]: any[] = await retryDueDeliveries(root, "team-a");
      expect(retried).toMatchObject({ actionId: action.id, state: "delivered", attempts: 2 });
      expect(receiver.deliveries).toHaveLength(1);
      expect(receiver.received.map((item) => item.deliveryId)).toEqual([retried.deliveryId, retried.deliveryId]);
      // A later failure for a decided action is dropped, not resent.
      receiver.failNext(503);
      const other = await proposeAction(root, "team-a", contributor, "run-2", "issueCreate", { repo: "mivu", body: { title: "U" } }, time.now());
      await settleActionNotices();
      await decidePendingAction(root, "team-a", lead, other.id, "rejected");
      time.advance(60_000);
      expect(await retryDueDeliveries(root, "team-a")).toEqual([{ actionId: other.id, destination: "ops", state: "dropped" }]);
      expect(receiver.received).toHaveLength(3);
    });
  } finally { restore(); receiver.stop(); }
}, 30_000);

test("a stored pending action sends action.waiting to subscribed destinations, without the body; previews send nothing", async () => {
  const receiver = startWebhookReceiver();
  try {
    await withProject(proposeIssue, async (root) => {
      const lead = { id: "lead-a", role: "reviewer" as const };
      const waiting: any = await destinationAction(root, "team-a", lead, "add", { name: "ops", url: receiver.url, events: ["action.waiting"], allowPrivate: true });
      await destinationAction(root, "team-a", lead, "add", { name: "approved-only", url: receiver.url, events: ["notification.approved"], allowPrivate: true });
      receiver.setSecrets([waiting.secret]);
      await proposeAction(root, "team-a", contributor, "replay", "issueCreate", { repo: "mivu", body: { title: "Secret title" } }, Date.now(), { persist: false });
      await expect(proposeAction(root, "team-a", contributor, "run-0", "issueCreate", { repo: "mivu", body: { nope: 1 } })).rejects.toMatchObject({ code: "invalid_action_body" });
      const action = await proposeAction(root, "team-a", contributor, "run-1", "issueCreate", { repo: "mivu", body: { title: "Secret title" } },
        Date.now(), { origin: { automationId: "auto-1", jobId: "job-1" } });
      await settleActionNotices();
      expect(receiver.deliveries).toHaveLength(1);
      expect(receiver.received).toHaveLength(1);
      expect(receiver.deliveries[0].payload).toMatchObject({ event: "action.waiting", action: { id: action.id, operation: "issueCreate",
        risk: action.risk, requestedBy: "dev-a", origin: { automationId: "auto-1", jobId: "job-1" } } });
      expect(receiver.deliveries[0].body).not.toContain("Secret title");
      receiver.failNext(500);
      const second = await proposeAction(root, "team-a", contributor, "run-2", "issueCreate", { repo: "mivu", body: { title: "Other" } });
      expect(second.state).toBe("pending");
      await settleActionNotices();
      expect(receiver.received.at(-1)!.payload.action.id).toBe(second.id);
    });
  } finally { receiver.stop(); }
}, 30_000);
