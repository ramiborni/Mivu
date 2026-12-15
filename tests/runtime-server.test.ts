import { expect, test } from "bun:test";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { externalAgentFromEnvironment, startRuntimeServer } from "../src/server";
import { withEnv } from "./runtime-harness";
import { orderAgent, startScriptedModel } from "./scripted-model";

const RUNTIME_TEST_TIMEOUT = 30_000;

async function withRuntime(check: (runtime: {
  post: (workspace: string, body: object, token?: string, resource?: string) => Promise<Response>;
  requests: { path: string; token: string | null }[];
  externalRequests: { body: unknown; token: string | null }[];
  url: URL;
}) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "mivu-runtime-"));
  const requests: { path: string; token: string | null }[] = [];
  const externalRequests: { body: unknown; token: string | null }[] = [];
  const host = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    fetch(request) {
      const path = new URL(request.url).pathname;
      const token = request.headers.get("authorization");
      requests.push({ path, token });
      if (token !== "Bearer host-reader-a") return Response.json({ error: "forbidden" }, { status: 403 });
      return Response.json({ orderId: "ord-100", status: "shipped" });
    },
  });
  const adapter = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    async fetch(request) {
      const input = await request.json() as { question: string };
      externalRequests.push({ body: input, token: request.headers.get("authorization") });
      const workspaceId = input.question === "Choose another workspace" ? "demo-b" : "demo-a";
      return Response.json({ tool: "getOrderStatus", args: { workspaceId, orderId: "ord-100" } });
    },
  });
  const env = {
    MIVU_TEST_RUNTIME_HOST: host.url.origin,
    MIVU_TEST_RUNTIME_MEMBER: "runtime-member-a",
    MIVU_TEST_RUNTIME_REVIEWER: "runtime-reviewer-a",
    MIVU_TEST_RUNTIME_DENIED: "runtime-member-b",
    MIVU_TEST_RUNTIME_HOST_READER: "host-reader-a",
    MIVU_TEST_RUNTIME_HOST_DENIED: "host-reader-b",
    MIVU_EXTERNAL_AGENT_URL: adapter.url.href,
    MIVU_EXTERNAL_AGENT_TOKEN: "adapter-only",
  };
  await withEnv(env, async () => {
    let server: ReturnType<typeof startRuntimeServer> | undefined;
    try {
      const state = join(root, ".mivu");
      await mkdir(state);
      await Bun.write(join(state, "bindings.json"), JSON.stringify({
        schemaVersion: 1, tools: {
          getOrderStatus: { method: "GET", path: "/orders/{workspaceId}/{orderId}",
            baseUrlEnv: "MIVU_TEST_RUNTIME_HOST", bearerTokenEnv: "MIVU_TEST_RUNTIME_HOST_READER" },
          otherTool: { method: "GET", path: "/other", baseUrlEnv: "MIVU_TEST_RUNTIME_HOST", bearerTokenEnv: "MIVU_TEST_RUNTIME_HOST_READER" },
        },
      }));
      await Bun.write(join(state, "skill-policy.json"), JSON.stringify({
        schemaVersion: 1, workspaces: {
          "demo-a": [
            { id: "member-a", role: "contributor", tokenEnv: "MIVU_TEST_RUNTIME_MEMBER", hostTokenEnv: "MIVU_TEST_RUNTIME_HOST_READER" },
            { id: "reviewer-a", role: "reviewer", tokenEnv: "MIVU_TEST_RUNTIME_REVIEWER", hostTokenEnv: "MIVU_TEST_RUNTIME_HOST_READER" },
          ],
          "demo-b": [
            { id: "member-b", role: "contributor", tokenEnv: "MIVU_TEST_RUNTIME_DENIED", hostTokenEnv: "MIVU_TEST_RUNTIME_HOST_DENIED" },
          ],
        },
      }));
      await Bun.write(join(state, "runtime-policy.json"), JSON.stringify({
        schemaVersion: 1, workspaces: {
          "demo-a": { tools: ["getOrderStatus"] },
          "demo-b": { tools: ["getOrderStatus"] },
        },
      }));
      server = startRuntimeServer(root, 0, { externalAgent: externalAgentFromEnvironment() });
      const url = server.url;
      await check({
        url, requests, externalRequests,
        post: (workspace, body, token = "runtime-member-a", resource = "runs") =>
          fetch(new URL(`/v1/workspaces/${workspace}/${resource}`, url), {
            method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
            body: JSON.stringify(body),
          }),
      });
    } finally {
      await server?.stop(true);
      await adapter.stop(true);
      await host.stop(true);
      await rm(root, { recursive: true, force: true });
    }
  });
}

test("runtime uses the caller's configured host credential for scoped deterministic reads", async () => {
  await withRuntime(async ({ post, url, requests }) => {
    const makeRun = (workspaceId: string, tool = "getOrderStatus") =>
      ({ mode: "workflow", tool, args: { workspaceId, orderId: "ord-100" } });
    const unauthorized = await fetch(new URL("/v1/workspaces/demo-a/runs", url));
    expect(unauthorized.status).toBe(401);
    expect(await unauthorized.json()).toMatchObject({ error: "unauthorized" });
    const forbidden = await post("demo-b", makeRun("demo-b"));
    expect(forbidden.status).toBe(403);
    expect(await forbidden.json()).toMatchObject({ error: "skill_access_denied" });
    const outOfScope = await post("demo-a", makeRun("demo-b"));
    expect(await outOfScope.json()).toMatchObject({ status: "failed", error: "workspace_tool_denied" });
    const excluded = await post("demo-a", makeRun("demo-a", "otherTool"));
    expect(await excluded.json()).toMatchObject({ status: "failed", error: "workspace_tool_denied" });
    expect(requests).toEqual([]);

    const permitted = await post("demo-a", makeRun("demo-a"));
    expect(permitted.status).toBe(200);
    const run = await permitted.json() as { id: string };
    expect(run).toMatchObject({ mode: "workflow", actor: "member-a", status: "completed", tool: "getOrderStatus",
      result: { orderId: "ord-100", status: "shipped" } });
    const hostDenied = await post("demo-b", makeRun("demo-b"), "runtime-member-b");
    expect(await hostDenied.json()).toMatchObject({ status: "failed", error: "host_denied", httpStatus: 403 });
    expect(requests).toEqual([
      { path: "/orders/demo-a/ord-100", token: "Bearer host-reader-a" },
      { path: "/orders/demo-b/ord-100", token: "Bearer host-reader-b" },
    ]);
    const listing = await fetch(new URL("/v1/workspaces/demo-a/runs", url), {
      headers: { Authorization: "Bearer runtime-member-a" },
    });
    const traces = await listing.json() as { id: string; workspace: string }[];
    expect(traces.map((trace) => trace.workspace)).toEqual(["demo-a", "demo-a", "demo-a"]);
    expect(traces[0].id).toBe(run.id);
  });
}, RUNTIME_TEST_TIMEOUT);

test("external adapter receives allowed definitions and cannot choose another workspace", async () => {
  await withRuntime(async ({ post, url, requests, externalRequests }) => {
    const capabilities = await fetch(new URL("/v1/capabilities", url));
    expect(await capabilities.json()).toEqual({ version: 1, modes: ["workflow", "native", "external"], automation: true, actions: true, corrections: true, automationWrites: true, destinations: true, automationLimits: true, automationRunNow: true, skillDrafting: true, skillHighlights: true, memory: true, autoDrafting: true });
    const permitted = await post("demo-a", { mode: "external", question: "Read the order" });
    expect(await permitted.json()).toMatchObject({ status: "completed", mode: "external", tool: "getOrderStatus" });
    const outOfScope = await post("demo-a", { mode: "external", question: "Choose another workspace" });
    expect(await outOfScope.json()).toMatchObject({ status: "failed", error: "workspace_tool_denied" });
    expect(requests).toEqual([{ path: "/orders/demo-a/ord-100", token: "Bearer host-reader-a" }]);
    expect(externalRequests.map((request) => request.token)).toEqual(["Bearer adapter-only", "Bearer adapter-only"]);
    expect(externalRequests[0].body).toMatchObject({
      workspace: "demo-a", question: "Read the order",
      tools: [{ function: { name: "getOrderStatus", parameters: { required: ["workspaceId", "orderId"] } } }],
    });
    expect(JSON.stringify(externalRequests)).not.toMatch(/otherTool|host-reader-a|runtime-member-a/);
  });
}, RUNTIME_TEST_TIMEOUT);

test("automation API shares draft state and preserves the reviewer gate", async () => {
  await withRuntime(async ({ post }) => {
    const draft = await post("demo-a", { action: "propose", input: "Report order ord-100 every 10 minutes" }, undefined, "automation");
    const schedule = await draft.json() as { id: string };
    expect(schedule).toMatchObject({ status: "draft", workspace: "demo-a", owner: "member-a" });
    const denied = await post("demo-a", { action: "activate", input: schedule.id }, undefined, "automation");
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({ error: "skill_review_denied" });
    const activated = await post("demo-a", { action: "activate", input: schedule.id }, "runtime-reviewer-a", "automation");
    expect(await activated.json()).toMatchObject({ id: schedule.id, status: "active" });
    const unrelated = await post("demo-b", { action: "list" }, "runtime-member-b", "automation");
    expect(await unrelated.json()).toEqual([]);
  });
}, RUNTIME_TEST_TIMEOUT);

test("native mode offers only the workspace's allowed tools and records each step", async () => {
  const model = startScriptedModel(orderAgent);
  try {
    await withEnv({ MIVU_MODEL_BASE_URL: model.url, MIVU_MODEL: "runtime-scripted" }, () => withRuntime(async ({ post, requests }) => {
      const answered = await post("demo-a", { mode: "native", question: "What is the status of order ord-100?" });
      expect(answered.status).toBe(200);
      expect(await answered.json()).toMatchObject({
        mode: "native", workspace: "demo-a", actor: "member-a", status: "completed", answer: "Order ord-100 is shipped.",
        steps: [{ tool: "getOrderStatus", args: { workspaceId: "demo-a", orderId: "ord-100" }, status: "completed" }],
      });
      // Host tools are limited to the workspace's allowlist; Mivu's own `remember` tool (#80) only proposes facts.
      expect(model.requests[0].tools.map((tool: any) => tool.function.name)).toEqual(["getOrderStatus", "remember"]);
      expect(requests).toEqual([{ path: "/orders/demo-a/ord-100", token: "Bearer host-reader-a" }]);
      const extra = await post("demo-a", { mode: "native", question: "Status of ord-100?", orderId: "ord-100" });
      expect(extra.status).toBe(400);
    }));
  } finally {
    await model.stop();
  }
}, RUNTIME_TEST_TIMEOUT);
