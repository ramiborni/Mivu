// Studio's pending-action API, called as each workspace role. Studio uses the same functions as `mivu action`.
import { expect, test } from "bun:test";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withEnv } from "./runtime-harness";
import { startScriptedModel, type Reply, type Turn } from "./scripted-model";
import { startStudio } from "../src/studio";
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

async function withStudio(write: "commentCreate" | "issueDelete", respond: (request: Request) => Response | Promise<Response>,
  run: (api: Api, propose: () => Promise<string>, sent: () => number) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "mivu-studio-actions-"));
  let writes = 0;
  const host = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 30, fetch(request) {
    if (request.method !== "GET") writes++;
    return respond(request);
  } });
  const args = write === "commentCreate" ? { repo: "mivu", id: "7", body: { text: "Stale." } } : { repo: "mivu", id: "7" };
  const model = startScriptedModel((_turn: Turn): Reply => ({ calls: [{ name: write, args }] }));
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
      await run(api, propose, () => writes);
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
