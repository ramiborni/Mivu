import { expect, test } from "bun:test";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runJson, withEnv, project } from "./runtime-harness";
import { startScriptedModel, type Reply, type Turn } from "./scripted-model";
import { runWorkspaceAgent } from "../src/workspace-agent";
import { decidePendingAction, reconcilePendingAction, showPendingAction } from "../src/pending-actions";
import { openApiAdapter } from "../src/sources/openapi";
import type { ContractApproval } from "../src/binding-registry";

const sha = "b".repeat(64);
const base = { baseUrlEnv: "TEST_EX_HOST_URL", bearerTokenEnv: "TEST_EX_BINDING_TOKEN" };
const commentBody = { type: "object", required: ["text"], additionalProperties: false, properties: { text: { type: "string" } } };
const bindings = {
  getIssue: { method: "GET", path: "/repos/{repo}/issues/{id}", ...base, query: [] },
  commentCreate: { method: "POST", path: "/repos/{repo}/issues/{id}/comments", ...base, query: [], body: commentBody, risk: "medium", reviewerRequired: false },
  labelSet: { method: "PUT", path: "/repos/{repo}/issues/{id}/labels", ...base, query: [], body: commentBody, risk: "medium", reviewerRequired: false, idempotencyKey: true },
} as const;

function approval(name: keyof typeof bindings): ContractApproval {
  const write = name === "getIssue" ? {} : { write: { suggestedRisk: "medium" as const, riskSource: "method" as const, risk: "medium" as const, reviewerRequired: false } };
  return { source: { path: "openapi.json", sha256: sha }, binding: bindings[name] as never, inputs: [], auth: { fingerprint: sha, schemes: ["Token"], mappedBearer: null }, ...write };
}

const contributor = { id: "dev-a", role: "contributor" as const, hostTokenEnv: "TEST_EX_DEV_HOST" };
const reviewer = { id: "lead-a", role: "reviewer" as const, hostTokenEnv: "TEST_EX_LEAD_HOST" };
type Seen = { method: string; path: string; auth: string | null; idempotency: string | null; body: string };

async function withHost(reply: (turn: Turn) => Reply, respond: (request: Request) => Response | Promise<Response>,
  run: (root: string, seen: Seen[]) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "mivu-exec-"));
  const seen: Seen[] = [];
  const host = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 30, async fetch(request) {
    const url = new URL(request.url);
    seen.push({ method: request.method, path: url.pathname, auth: request.headers.get("authorization"),
      idempotency: request.headers.get("idempotency-key"), body: await request.text() });
    return respond(request);
  } });
  const model = startScriptedModel(reply);
  try {
    await mkdir(join(root, ".mivu"));
    await Bun.write(join(root, ".mivu", "skill-policy.json"), JSON.stringify({ schemaVersion: 1, workspaces: { "team-a": [
      { id: "dev-a", role: "contributor", tokenEnv: "TEST_EX_DEV", hostTokenEnv: "TEST_EX_DEV_HOST" },
      { id: "lead-a", role: "reviewer", tokenEnv: "TEST_EX_LEAD", hostTokenEnv: "TEST_EX_LEAD_HOST" },
    ] } }));
    const { getIssue, commentCreate, labelSet } = bindings;
    await Bun.write(join(root, ".mivu", "bindings.json"), JSON.stringify({
      schemaVersion: 1, tools: { getIssue }, writes: { commentCreate, labelSet },
      contractSync: { revision: "r1", approvals: { getIssue: approval("getIssue"), commentCreate: approval("commentCreate"), labelSet: approval("labelSet") } },
    }));
    await withEnv({
      TEST_EX_DEV: "ex-dev", TEST_EX_LEAD: "ex-lead", TEST_EX_DEV_HOST: "dev-host-token", TEST_EX_LEAD_HOST: "lead-host-token",
      TEST_EX_BINDING_TOKEN: "binding-token", MIVU_MODEL: "exec-scripted", MIVU_MODEL_API_KEY: "unused",
      TEST_EX_HOST_URL: host.url.origin, MIVU_MODEL_BASE_URL: model.url,
    }, () => run(root, seen));
  } finally {
    model.stop();
    host.stop(true);
    await rm(root, { recursive: true, force: true });
  }
}

const propose = (name: string): (turn: Turn) => Reply => () => ({ calls: [{ name, args: { repo: "mivu", id: "7", body: { text: "Stale." } } }] });
const writes = (seen: Seen[]) => seen.filter((item) => item.method !== "GET");

test("a reviewer's approval sends the pinned request once, with the requester's credentials, and records the receipt", async () => {
  await withHost(propose("commentCreate"), () => Response.json({ id: 99 }, { status: 201 }), async (root, seen) => {
    const run: any = await runWorkspaceAgent(root, "team-a", contributor, "Comment");
    const done = await decidePendingAction(root, "team-a", reviewer, run.actionId, "approved");
    expect(writes(seen)).toEqual([{ method: "POST", path: "/repos/mivu/issues/7/comments", auth: "Bearer dev-host-token", idempotency: null, body: '{"text":"Stale."}' }]);
    expect(done).toMatchObject({ state: "done", decidedBy: "lead-a", receipt: { status: 201, response: { id: 99 }, error: null, approvedBy: "lead-a" } });
    expect(done.trace.map((entry) => entry.event)).toEqual(["proposed", "approved", "receipt"]);
    expect(done.trace[0]).toMatchObject({ runId: run.id, by: "dev-a" });
    await expect(decidePendingAction(root, "team-a", reviewer, run.actionId, "approved")).rejects.toMatchObject({ code: "pending_action_not_pending" });
    await Promise.allSettled([1, 2].map(() => decidePendingAction(root, "team-a", reviewer, run.actionId, "approved")));
    expect(writes(seen)).toHaveLength(1);
  });
}, 30_000);

test("concurrent approvals send the write once", async () => {
  await withHost(propose("commentCreate"), async () => { await Bun.sleep(200); return Response.json({}); }, async (root, seen) => {
    const run: any = await runWorkspaceAgent(root, "team-a", contributor, "Comment");
    const results = await Promise.allSettled([reviewer, contributor, reviewer].map((actor) => decidePendingAction(root, "team-a", actor, run.actionId, "approved")));
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(writes(seen)).toHaveLength(1);
  });
}, 30_000);

test("a host refusal is recorded as the receipt and the action fails", async () => {
  await withHost(propose("commentCreate"), () => Response.json({ message: "read-only member" }, { status: 403 }), async (root, seen) => {
    const run: any = await runWorkspaceAgent(root, "team-a", contributor, "Comment");
    const failed = await decidePendingAction(root, "team-a", contributor, run.actionId, "approved");
    expect(failed).toMatchObject({ state: "failed", receipt: { status: 403, error: "host_denied", approvedBy: "dev-a" } });
    expect(writes(seen)).toHaveLength(1);
  });
}, 30_000);

test("Idempotency-Key is sent only when the operation declares it, and the receipt keeps it", async () => {
  await withHost(propose("labelSet"), () => new Response(null, { status: 204 }), async (root, seen) => {
    const run: any = await runWorkspaceAgent(root, "team-a", contributor, "Label");
    const done = await decidePendingAction(root, "team-a", contributor, run.actionId, "approved");
    expect(writes(seen)[0].idempotency).toBe(run.actionId);
    expect(done).toMatchObject({ state: "done", receipt: { status: 204, response: null, idempotencyKey: run.actionId } });
  });
}, 30_000);

test("a timeout marks the action uncertain, nothing is retried, and a reviewer reconciles it after a read check", async () => {
  let slow = true;
  await withHost(propose("commentCreate"), async (request) => {
    if (request.method === "GET") return Response.json({ id: 7, comments: 1 });
    if (slow) await Bun.sleep(6_000);
    return Response.json({});
  }, async (root, seen) => {
    const run: any = await runWorkspaceAgent(root, "team-a", contributor, "Comment");
    const uncertain = await decidePendingAction(root, "team-a", contributor, run.actionId, "approved");
    expect(uncertain).toMatchObject({ state: "uncertain", receipt: { status: null, error: "host_unreachable" } });
    slow = false;
    await expect(decidePendingAction(root, "team-a", reviewer, run.actionId, "approved")).rejects.toMatchObject({ code: "pending_action_not_pending" });
    await expect(reconcilePendingAction(root, "team-a", contributor, run.actionId, "done")).rejects.toMatchObject({ code: "pending_action_review_denied" });
    const reconciled = await reconcilePendingAction(root, "team-a", reviewer, run.actionId, "done", { check: "getIssue" });
    expect(reconciled).toMatchObject({ state: "done", reconciliation: { outcome: "done", by: "lead-a", check: { operation: "getIssue", response: { id: 7, comments: 1 } } } });
    const check = seen.find((item) => item.method === "GET")!;
    expect(check).toMatchObject({ path: "/repos/mivu/issues/7", auth: "Bearer dev-host-token" });
    expect(writes(seen)).toHaveLength(1);
    expect(reconciled.trace.map((entry) => entry.event)).toEqual(["proposed", "approved", "receipt", "reconciled"]);
    await expect(reconcilePendingAction(root, "team-a", reviewer, run.actionId, "not_done")).rejects.toMatchObject({ code: "pending_action_not_uncertain" });
  });
}, 30_000);

/** A raw TCP host that answers each request with `bytes` (possibly nothing) and then drops the connection. */
function rawHost(bytes: string) {
  return Bun.listen({ hostname: "127.0.0.1", port: 0, socket: {
    data(socket) { if (bytes) socket.write(bytes); socket.end(); },
  } });
}

const noResponse: [string, (root: string, run: () => Promise<unknown>) => Promise<unknown>][] = [
  ["the connection is reset before any response", async (_root, run) => {
    const raw = rawHost("");
    try { return await withEnv({ TEST_EX_HOST_URL: "http://127.0.0.1:" + raw.port }, run); } finally { raw.stop(true); }
  }],
  ["the connection drops halfway through a 200 response body", async (_root, run) => {
    const raw = rawHost("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{\"id\":");
    try { return await withEnv({ TEST_EX_HOST_URL: "http://127.0.0.1:" + raw.port }, run); } finally { raw.stop(true); }
  }],
  ["the host name does not resolve", (_root, run) => withEnv({ TEST_EX_HOST_URL: "https://mivu-test.invalid" }, run)],
  ["nothing listens on the port", async (_root, run) => {
    const raw = rawHost(""); const port = raw.port; raw.stop(true);
    return withEnv({ TEST_EX_HOST_URL: "http://127.0.0.1:" + port }, run);
  }],
];

for (const [name, around] of noResponse) {
  test("a write is uncertain, not failed, when " + name, async () => {
    await withHost(propose("commentCreate"), () => Response.json({}), async (root) => {
      const run: any = await runWorkspaceAgent(root, "team-a", contributor, "Comment");
      const action: any = await around(root, () => decidePendingAction(root, "team-a", contributor, run.actionId, "approved"));
      expect(action.state).toBe("uncertain");
      expect(action.receipt.error).not.toBeNull();
    });
  }, 30_000);
}

test("a write is uncertain when the response body stalls past the timeout after a 2xx status", async () => {
  await withHost(propose("commentCreate"), () => new Response(new ReadableStream({ async start(controller) {
    controller.enqueue(new TextEncoder().encode("{\"id\":")); await Bun.sleep(6_000); controller.close();
  } }), { status: 201, headers: { "Content-Type": "application/json" } }), async (root) => {
    const run: any = await runWorkspaceAgent(root, "team-a", contributor, "Comment");
    const action = await decidePendingAction(root, "team-a", contributor, run.actionId, "approved");
    expect(action.state).toBe("uncertain");
  });
}, 30_000);

test("a write is uncertain when a 2xx answer is not JSON, and when the host redirects", async () => {
  for (const respond of [() => new Response("<html>ok</html>", { status: 200 }), () => new Response(null, { status: 302, headers: { Location: "/elsewhere" } })]) {
    await withHost(propose("commentCreate"), respond, async (root) => {
      const run: any = await runWorkspaceAgent(root, "team-a", contributor, "Comment");
      const action = await decidePendingAction(root, "team-a", contributor, run.actionId, "approved");
      expect(action.state).toBe("uncertain");
    });
  }
}, 30_000);

test("a 5xx answer is a real host response and fails the action", async () => {
  await withHost(propose("commentCreate"), () => new Response("boom", { status: 502 }), async (root) => {
    const run: any = await runWorkspaceAgent(root, "team-a", contributor, "Comment");
    expect(await decidePendingAction(root, "team-a", contributor, run.actionId, "approved")).toMatchObject({ state: "failed", receipt: { status: 502 } });
  });
}, 30_000);

test("the CLI approves by sending and reconciles an uncertain action as not done", async () => {
  await withHost(propose("commentCreate"), async () => { await Bun.sleep(6_000); return Response.json({}); }, async (root, seen) => {
    const run: any = await runWorkspaceAgent(root, "team-a", contributor, "Comment");
    const cli = (token: string, ...args: string[]) => runJson([process.execPath, "run", "--silent", "mivu", "action", ...args,
      "--root", root, "--workspace", "team-a"], { ...Bun.env, MIVU_SKILLS_TOKEN: token }, project);
    expect(await cli("ex-dev", "approve", run.actionId)).toMatchObject({ state: "uncertain" });
    expect(await cli("ex-lead", "reconcile", run.actionId, "--not-done")).toMatchObject({ state: "failed", reconciliation: { outcome: "not_done", by: "lead-a" } });
    expect((await showPendingAction(root, "team-a", run.actionId)).state).toBe("failed");
    expect(writes(seen)).toHaveLength(1);
  });
}, 30_000);

test("an OpenAPI write declares Idempotency-Key support with a header parameter", () => {
  const document = { openapi: "3.0.0", components: { securitySchemes: { bearer: { type: "http", scheme: "bearer" } } }, security: [{ bearer: [] }], paths: {
    "/labels": { put: { operationId: "labelSet", parameters: [{ name: "Idempotency-Key", in: "header", required: true, schema: { type: "string" } }], responses: {} },
      post: { operationId: "labelAdd", responses: {} } },
  } };
  const candidates = openApiAdapter.discover(document);
  expect(candidates.find((item) => item.operationId === "labelSet")).toMatchObject({ eligible: true, idempotencyKey: true });
  expect(candidates.find((item) => item.operationId === "labelAdd")!.idempotencyKey).toBeUndefined();
});

test("approval is refused when the operation's body schema changed after the action was proposed", async () => {
  await withHost(propose("commentCreate"), () => Response.json({}), async (root, seen) => {
    const run: any = await runWorkspaceAgent(root, "team-a", contributor, "Comment");
    const file = join(root, ".mivu", "bindings.json");
    const manifest = await Bun.file(file).json();
    manifest.writes.commentCreate.body = { ...commentBody, required: ["text", "author"], properties: { ...commentBody.properties, author: { type: "string" } } };
    await Bun.write(file, JSON.stringify(manifest));
    await expect(decidePendingAction(root, "team-a", reviewer, run.actionId, "approved")).rejects.toMatchObject({ code: "pending_action_stale" });
    expect(writes(seen)).toHaveLength(0);
    expect((await showPendingAction(root, "team-a", run.actionId)).state).toBe("pending");
  });
}, 30_000);
