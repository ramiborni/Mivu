import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openHttpToolSession, ToolError } from "../src/http-tool";

test("sends typed query arguments and rejects invalid or undeclared ones before dispatch", async () => {
  const root = await mkdtemp(join(tmpdir(), "mivu-query-"));
  const seen: string[] = [];
  const host = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    const url = new URL(request.url);
    seen.push(url.pathname + url.search);
    return Response.json([]);
  } });
  Bun.env.MIVU_QUERY_TEST_URL = host.url.origin;
  Bun.env.MIVU_QUERY_TEST_TOKEN = "query-token";
  try {
    await Bun.write(join(root, ".mivu", "bindings.json"), JSON.stringify({ schemaVersion: 1, tools: { orgListRepos: {
      method: "GET", path: "/orgs/{org}/repos", baseUrlEnv: "MIVU_QUERY_TEST_URL", bearerTokenEnv: "MIVU_QUERY_TEST_TOKEN",
      description: "List an organization's repos",
      query: [{ name: "page", type: "integer", required: false }, { name: "q", type: "string", required: false },
        { name: "archived", type: "boolean", required: false }],
    } } }));
    const session = await openHttpToolSession(root);
    expect(session.definitions[0].function).toEqual({
      name: "orgListRepos", description: "List an organization's repos",
      parameters: { type: "object", additionalProperties: false, required: ["org"], properties: {
        org: { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$" },
        page: { type: "integer" }, q: { type: "string" }, archived: { type: "boolean" },
      } },
    });
    await session.call("orgListRepos", new Map([["org", "acme"]]));
    await session.call("orgListRepos", new Map([["org", "acme"], ["page", "2"], ["q", "a b&c"], ["archived", "false"]]));
    expect(seen).toEqual(["/orgs/acme/repos", "/orgs/acme/repos?page=2&q=a+b%26c&archived=false"]);
    for (const args of [[["page", "two"]], [["archived", "yes"]], [["extra", "1"]], [["q", "line\nbreak"]]]) {
      const attempt = session.call("orgListRepos", new Map([["org", "acme"], ...args] as [string, string][]));
      await expect(attempt).rejects.toBeInstanceOf(ToolError);
      await expect(attempt).rejects.toMatchObject({ code: "invalid_arguments" });
    }
    expect(seen).toHaveLength(2);
  } finally {
    host.stop(true);
    await rm(root, { recursive: true, force: true });
  }
});
