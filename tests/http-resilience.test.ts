import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openHttpToolSession, sendHostRequest } from "../src/http-tool";
import { runAgentLoop } from "../src/agent-loop";
import { withEnv } from "./runtime-harness";

type Handler = (request: Request, url: URL) => Response | Promise<Response>;
let handler: Handler = () => Response.json([]);
const seen: string[] = [];
const host = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
  const url = new URL(request.url);
  seen.push(request.method + " " + url.pathname + url.search);
  return handler(request, url);
} });
let root: string;
const env = { MIVU_RES_URL: host.url.origin, MIVU_RES_TOKEN: "res-token" };

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "mivu-resilience-"));
  const binding = { method: "GET", baseUrlEnv: "MIVU_RES_URL", bearerTokenEnv: "MIVU_RES_TOKEN" };
  await Bun.write(join(root, ".mivu", "bindings.json"), JSON.stringify({ schemaVersion: 1, tools: {
    listIssues: { ...binding, path: "/issues" },
    listLabels: { ...binding, path: "/labels", query: [{ name: "page", type: "integer", required: false }],
      pagination: { pageParam: "page" } },
  } }));
});
afterAll(async () => { host.stop(true); await rm(root, { recursive: true, force: true }); });

const call = (name: string, args: [string, string][] = []) =>
  withEnv(env, async () => (await openHttpToolSession(root)).call(name, new Map(args)));
const reset = (next: Handler) => { handler = next; seen.length = 0; };

test("follows Link-header pagination and merges the pages", async () => {
  reset((_, url) => {
    const page = Number(url.searchParams.get("p") ?? 1);
    const headers = page < 3 ? { Link: `<${host.url.origin}/issues?p=${page + 1}>; rel="next", <${host.url.origin}/issues?p=3>; rel="last"` } : undefined;
    return Response.json([{ id: page }], { headers });
  });
  expect(await call("listIssues")).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
  expect(seen).toEqual(["GET /issues", "GET /issues?p=2", "GET /issues?p=3"]);
});

test("stops at the page cap and says the result is truncated", async () => {
  reset((_, url) => {
    const page = Number(url.searchParams.get("p") ?? 1);
    return Response.json([{ id: page }], { headers: { Link: `</issues?p=${page + 1}>; rel="next"` } });
  });
  expect(await call("listIssues")).toEqual({ items: [1, 2, 3, 4, 5].map((id) => ({ id })), truncated: true, pagesFetched: 5 });
  expect(seen).toHaveLength(5);
});

test("never follows a Link to another origin", async () => {
  reset(() => Response.json([{ id: 1 }], { headers: { Link: `<https://elsewhere.example/issues?p=2>; rel="next"` } }));
  expect(await call("listIssues")).toEqual([{ id: 1 }]);
  expect(seen).toHaveLength(1);
});

test("follows a page parameter described in the contract until a page comes back empty", async () => {
  reset((_, url) => {
    const page = Number(url.searchParams.get("page") ?? 1);
    return Response.json(page <= 2 ? [{ page }] : []);
  });
  expect(await call("listLabels")).toEqual([{ page: 1 }, { page: 2 }]);
  expect(seen).toEqual(["GET /labels", "GET /labels?page=2", "GET /labels?page=3"]);
  reset(() => Response.json([{ page: 4 }]));
  expect(await call("listLabels", [["page", "4"]])).toEqual([{ page: 4 }]);
  expect(seen).toEqual(["GET /labels?page=4"]);
});

test("retries a 429 with Retry-After for a read", async () => {
  let attempts = 0;
  reset(() => ++attempts === 1
    ? new Response("slow down", { status: 429, headers: { "Retry-After": "0" } })
    : Response.json([{ id: 1 }]));
  expect(await call("listIssues")).toEqual([{ id: 1 }]);
  expect(seen).toEqual(["GET /issues", "GET /issues"]);
});

test("does not retry a 429 when Retry-After is beyond the bounded wait", async () => {
  reset(() => new Response(null, { status: 429, headers: { "Retry-After": "3600" } }));
  await expect(call("listIssues")).rejects.toMatchObject({ code: "host_rate_limited", status: 429 });
  expect(seen).toHaveLength(1);
});

test("never retries a 429 or 503 for a write", async () => {
  for (const status of [429, 503]) {
    reset(() => new Response(null, { status, headers: { "Retry-After": "0" } }));
    const attempt = sendHostRequest({ method: "POST", url: new URL("/issues", host.url), token: "res-token", body: { title: "x" } });
    await expect(attempt).rejects.toMatchObject({ status });
    expect(seen).toEqual(["POST /issues"]);
  }
});

test("reports a 5xx clearly to the model and the trace", async () => {
  reset(() => Response.json({ message: "database is down" }, { status: 500 }));
  const session = await withEnv(env, () => openHttpToolSession(root));
  const toolMessages: unknown[] = [];
  let turn = 0;
  const outcome = await withEnv(env, () => runAgentLoop({
    tools: session.definitions, dispatch: session.call, messages: [{ role: "user", content: "issues?" }],
    model: { complete: async ({ messages }: { messages: unknown[] }) => {
      if (turn++ === 0) return { content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "listIssues", arguments: "{}" } }] };
      toolMessages.push(messages.at(-1));
      return { content: "The host is failing." };
    } } as never,
  }));
  const expected = { error: "host_server_error", httpStatus: 500, message: "The host failed with HTTP 500: database is down" };
  expect(outcome).toMatchObject({ status: "completed", steps: [{ tool: "listIssues", status: "failed", ...expected }] });
  expect(toolMessages).toEqual([{ role: "tool", tool_call_id: "c1", content: JSON.stringify(expected) }]);
});
