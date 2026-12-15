import { expect, test } from "bun:test";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startRuntimeServer } from "../src/server";
import { proposeAction } from "../src/pending-actions";
import type { ContractApproval } from "../src/binding-registry";
import { withEnv } from "./runtime-harness";

const sha = "c".repeat(64);
const base = { baseUrlEnv: "TEST_RA_HOST_URL", bearerTokenEnv: "TEST_RA_BINDING_TOKEN" };
const noteBody = { type: "object", required: ["text"], additionalProperties: false, properties: { text: { type: "string" } } };
const bindings = {
  getIssue: { method: "GET", path: "/issues/{id}", ...base, query: [] },
  noteCreate: { method: "POST", path: "/issues/{id}/notes", ...base, query: [], body: noteBody, risk: "medium", reviewerRequired: false },
  issueDelete: { method: "DELETE", path: "/issues/{id}", ...base, query: [], risk: "high", reviewerRequired: false },
} as const;

function approval(name: keyof typeof bindings, risk: "medium" | "high" = "medium"): ContractApproval {
  const write = name === "getIssue" ? {} : { write: { suggestedRisk: risk, riskSource: "method" as const, risk, reviewerRequired: false } };
  return { source: { path: "openapi.json", sha256: sha }, binding: bindings[name] as never, inputs: [],
    auth: { fingerprint: sha, schemes: ["Token"], mappedBearer: null }, ...write };
}

const contributor = { id: "dev-a", role: "contributor" as const, hostTokenEnv: "TEST_RA_DEV_HOST" };

async function withActions(check: (api: {
  call: (path: string, init?: { method?: string; body?: unknown; token?: string | null }) => Promise<{ status: number; body: any }>;
  propose: (operation: "noteCreate" | "issueDelete") => Promise<string>;
  root: string; writes: { method: string; path: string; auth: string | null }[];
}) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "mivu-runtime-actions-"));
  const writes: { method: string; path: string; auth: string | null }[] = [];
  const host = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    if (request.method !== "GET") writes.push({ method: request.method, path: new URL(request.url).pathname, auth: request.headers.get("authorization") });
    return Response.json({ ok: true }, { status: 201 });
  } });
  let server: ReturnType<typeof startRuntimeServer> | undefined;
  try {
    await mkdir(join(root, ".mivu"));
    await Bun.write(join(root, ".mivu", "skill-policy.json"), JSON.stringify({ schemaVersion: 1, workspaces: {
      "team-a": [
        { id: "dev-a", role: "contributor", tokenEnv: "TEST_RA_DEV", hostTokenEnv: "TEST_RA_DEV_HOST" },
        { id: "lead-a", role: "reviewer", tokenEnv: "TEST_RA_LEAD", hostTokenEnv: "TEST_RA_LEAD_HOST" },
      ],
      "team-b": [{ id: "dev-b", role: "contributor", tokenEnv: "TEST_RA_OTHER", hostTokenEnv: "TEST_RA_LEAD_HOST" }],
    } }));
    const { getIssue, noteCreate, issueDelete } = bindings;
    await Bun.write(join(root, ".mivu", "bindings.json"), JSON.stringify({
      schemaVersion: 1, tools: { getIssue }, writes: { noteCreate, issueDelete },
      contractSync: { revision: "r1", approvals: { getIssue: approval("getIssue"), noteCreate: approval("noteCreate"), issueDelete: approval("issueDelete", "high") } },
    }));
    await withEnv({
      TEST_RA_DEV: "ra-dev", TEST_RA_LEAD: "ra-lead", TEST_RA_OTHER: "ra-other", TEST_RA_DEV_HOST: "dev-host",
      TEST_RA_LEAD_HOST: "lead-host", TEST_RA_BINDING_TOKEN: "binding", TEST_RA_HOST_URL: host.url.origin,
    }, async () => {
      server = startRuntimeServer(root);
      const call = async (path: string, init: { method?: string; body?: unknown; token?: string | null } = {}) => {
        const token = init.token === undefined ? "ra-dev" : init.token;
        const response = await fetch(new URL(path, server!.url), {
          method: init.method ?? (init.body === undefined ? "GET" : "POST"),
          headers: { ...(token ? { Authorization: "Bearer " + token } : {}), "Content-Type": "application/json" },
          body: init.body === undefined ? undefined : JSON.stringify(init.body),
        });
        return { status: response.status, body: await response.json() };
      };
      const propose = async (operation: "noteCreate" | "issueDelete") => (await proposeAction(root, "team-a", contributor, "run-1",
        operation, operation === "noteCreate" ? { id: "7", body: { text: "Stale." } } : { id: "7" })).id;
      await check({ call, propose, root, writes });
    });
  } finally {
    server?.stop(true);
    host.stop(true);
    await rm(root, { recursive: true, force: true });
  }
}

const actions = "/v1/workspaces/team-a/actions";

test("capabilities advertise pending actions", async () => {
  await withActions(async ({ call }) => {
    expect((await call("/v1/capabilities", { token: null })).body).toMatchObject({ actions: true });
  });
}, 30_000);

test("workspace members list pending actions, filter by state, and show one", async () => {
  await withActions(async ({ call, propose }) => {
    const first = await propose("noteCreate");
    const second = await propose("issueDelete");
    await call(actions + "/" + second + "/reject", { body: {} });
    const all = await call(actions);
    expect(all.status).toBe(200);
    expect(all.body.map((item: any) => item.id).sort()).toEqual([first, second].sort());
    const pending = await call(actions + "?state=pending");
    expect(pending.body.map((item: any) => item.id)).toEqual([first]);
    expect((await call(actions + "?state=bogus")).body).toEqual({ error: "invalid_request", message: expect.any(String) });
    const shown = await call(actions + "/" + first);
    expect(shown.body).toMatchObject({ id: first, state: "pending", method: "POST", path: "/issues/7/notes", requestedBy: "dev-a" });
    expect((await call(actions + "/missing")).status).toBe(404);
    expect((await call(actions + "/missing")).body.error).toBe("pending_action_not_found");
  });
}, 30_000);

test("approving sends the pinned request with the requester's credential; repeating it conflicts", async () => {
  await withActions(async ({ call, propose, writes }) => {
    const id = await propose("noteCreate");
    const approved = await call(actions + "/" + id + "/approve", { body: { note: "Fine." } });
    expect(approved.status).toBe(200);
    expect(approved.body).toMatchObject({ state: "done", decidedBy: "dev-a", note: "Fine.", receipt: { status: 201 } });
    expect(writes).toEqual([{ method: "POST", path: "/issues/7/notes", auth: "Bearer dev-host" }]);
    const again = await call(actions + "/" + id + "/approve", { body: {} });
    expect(again).toEqual({ status: 409, body: { error: "pending_action_not_pending", message: expect.any(String) } });
    expect(writes).toHaveLength(1);
  });
}, 30_000);

test("the review gate, auth and workspace scoping match the runs endpoints", async () => {
  await withActions(async ({ call, propose, writes }) => {
    const id = await propose("issueDelete");
    expect((await call(actions + "/" + id + "/approve", { body: {} })).body.error).toBe("pending_action_review_denied");
    expect((await call(actions + "/" + id + "/approve", { body: {} })).status).toBe(403);
    expect((await call(actions, { token: null })).status).toBe(401);
    expect((await call(actions, { token: "ra-other" })).status).toBe(403);
    expect((await call("/v1/workspaces/team-b/actions/" + id, { token: "ra-other" })).status).toBe(404);
    expect((await call(actions + "/" + id + "/approve", { body: { note: 5 } })).status).toBe(400);
    expect((await call(actions + "/" + id + "/approve", { method: "DELETE" })).status).toBe(405);
    expect(writes).toHaveLength(0);
    const done = await call(actions + "/" + id + "/approve", { body: {}, token: "ra-lead" });
    expect(done.body).toMatchObject({ state: "done", decidedBy: "lead-a" });
    expect(writes).toEqual([{ method: "DELETE", path: "/issues/7", auth: "Bearer dev-host" }]);
  });
}, 30_000);

test("only a reviewer reconciles an uncertain action, and only uncertain actions", async () => {
  await withActions(async ({ call, propose, root }) => {
    const id = await propose("noteCreate");
    expect((await call(actions + "/" + id + "/reconcile", { body: { outcome: "done" }, token: "ra-lead" })))
      .toEqual({ status: 409, body: { error: "pending_action_not_uncertain", message: expect.any(String) } });
    const { withStore } = await import("../src/store");
    await withStore(root, async ({ actions }) => {
      const { workspace, createdAt } = (await actions.get("team-a", id))!;
      await actions.update(workspace, id, { state: "pending" }, { state: "uncertain", decidedBy: "dev-a", decidedAt: createdAt });
    });
    expect((await call(actions + "/" + id + "/reconcile", { body: { outcome: "maybe" }, token: "ra-lead" })).status).toBe(400);
    expect((await call(actions + "/" + id + "/reconcile", { body: { outcome: "done" } })).status).toBe(403);
    const reconciled = await call(actions + "/" + id + "/reconcile", { body: { outcome: "not_done" }, token: "ra-lead" });
    expect(reconciled.body).toMatchObject({ state: "failed", reconciliation: { outcome: "not_done", by: "lead-a", check: null } });
  });
}, 30_000);

test("the runtime API flags a duplicate proposal with duplicateOf and the state of each earlier action", async () => {
  await withActions(async ({ call, propose }) => {
    const first = await propose("noteCreate");
    const second = await propose("noteCreate");
    const shown = await call(actions + "/" + second);
    expect(shown.body).toMatchObject({ id: second, state: "pending", duplicateOf: [first], duplicates: [{ id: first, state: "pending" }] });
    expect((await call(actions + "/" + first)).body).toMatchObject({ duplicateOf: [], duplicates: [] });
    const listed = (await call(actions)).body.find((item: any) => item.id === second);
    expect(listed.duplicateOf).toEqual([first]);
  });
}, 30_000);
