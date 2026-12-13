import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const description = `# Operations this host cannot describe in OpenAPI.
mivu: 1
operations:
  - operationId: getWidget
    method: GET
    path: /widgets/{widgetId}
    description: Read one widget.
    query:
      - name: verbose
        type: boolean
  - operationId: deleteWidget
    method: DELETE
    path: /widgets/{widgetId}
`;

async function mivu(project: string, args: string[], env: Record<string, string> = {}) {
  const cli = Bun.spawn([process.execPath, "run", "--silent", "mivu", ...args], {
    cwd: join(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe", env: { ...Bun.env, ...env },
  });
  const [exit, stdout, stderr] = await Promise.all([cli.exited, cli.stdout.text(), cli.stderr.text()]);
  return { exit, stdout, stderr };
}

test("a YAML description proposes a GET operation that is reviewed, approved and called like an OpenAPI one", async () => {
  const project = await mkdtemp(join(tmpdir(), "mivu-yaml-"));
  const seen: string[] = [];
  const host = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    fetch(request) {
      const url = new URL(request.url);
      seen.push(`${request.headers.get("authorization")} ${url.pathname}${url.search}`);
      return Response.json({ id: url.pathname.split("/").pop(), name: "Sprocket" });
    },
  });
  try {
    const source = join(project, "operations.yaml");
    await Bun.write(source, description);
    const root = ["--root", project];

    const preview = await mivu(project, ["init", ...root, "--openapi", source, "--json"]);
    expect(preview.stderr).toBe("");
    const proposal = JSON.parse(preview.stdout);
    expect(proposal.source.path).toBe("operations.yaml");
    expect(proposal.candidates).toEqual([
      expect.objectContaining({
        operationId: "getWidget", method: "GET", path: "/widgets/{widgetId}", effect: "read",
        evidence: "#/operations/0", description: "Read one widget.", eligible: true, reason: null,
        query: [{ name: "verbose", type: "boolean", required: false }],
        inputSchema: expect.objectContaining({ required: ["widgetId"] }),
      }),
      expect.objectContaining({
        operationId: "deleteWidget", method: "DELETE", effect: "write", eligible: true, reason: null,
        risk: { level: "high", source: "method" }, body: null,
      }),
    ]);

    const proposalFile = join(project, "proposal.json");
    await Bun.write(proposalFile, preview.stdout);
    const write = await mivu(project, ["init", ...root, "--apply", proposalFile, "--allow", "deleteWidget"]);
    expect(JSON.parse(write.stdout)).toEqual({ operationId: "deleteWidget", status: "registered" });
    const direct = await mivu(project, ["tool", "call", ...root, "deleteWidget", "--arg", "widgetId=w-7"]);
    expect(JSON.parse(direct.stderr).error).toBe("tool_not_found");
    const applied = await mivu(project, ["init", ...root, "--apply", proposalFile, "--allow", "getWidget"]);
    expect(applied.exit).toBe(0);
    expect(JSON.parse(applied.stdout)).toEqual({ operationId: "getWidget", status: "registered" });

    const env = { MIVU_BASE_URL: host.url.origin, MIVU_TOKEN: "yaml-token" };
    const called = await mivu(project, ["tool", "call", ...root, "getWidget", "--arg", "widgetId=w-7", "--arg", "verbose=true"],
      { ...Object.fromEntries(Object.entries(env)), ...(await environmentNames(proposal, env)) });
    expect(called.stderr).toBe("");
    expect(JSON.parse(called.stdout)).toEqual({ id: "w-7", name: "Sprocket" });
    expect(seen).toEqual(["Bearer yaml-token /widgets/w-7?verbose=true"]);

    await Bun.write(source, description.replace("Read one widget.", "Read a widget."));
    const stale = await mivu(project, ["init", ...root, "--apply", proposalFile, "--allow", "getWidget"]);
    expect(JSON.parse(stale.stderr).error).toBe("stale_proposal");
    const sync = await mivu(project, ["init", ...root, "--sync", source, "--json"]);
    expect(JSON.parse(sync.stdout).changes).toEqual([
      expect.objectContaining({ operationId: "getWidget", status: "update", differences: ["description"] }),
      expect.objectContaining({ operationId: "deleteWidget", status: "unchanged", differences: [] }),
    ]);
  } finally {
    host.stop(true);
    await rm(project, { recursive: true, force: true });
  }
}, 30_000);

test("rejects a malformed YAML description", async () => {
  const project = await mkdtemp(join(tmpdir(), "mivu-yaml-"));
  try {
    const source = join(project, "operations.yml");
    await Bun.write(source, "mivu: 1\noperations: nope\n");
    const result = await mivu(project, ["init", "--root", project, "--openapi", source, "--json"]);
    expect(result.exit).toBe(1);
    expect(JSON.parse(result.stderr).error).toBe("invalid_description");
  } finally {
    await rm(project, { recursive: true, force: true });
  }
}, 30_000);

/** Maps the proposal's environment variable names to the test host. */
async function environmentNames(proposal: { environment: { baseUrlEnv: string; bearerTokenEnv: string } }, env: Record<string, string>) {
  return { [proposal.environment.baseUrlEnv]: env.MIVU_BASE_URL, [proposal.environment.bearerTokenEnv]: env.MIVU_TOKEN };
}
