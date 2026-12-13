import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const swagger = {
  swagger: "2.0",
  basePath: "/api/v1",
  securityDefinitions: {
    HeaderToken: { type: "apiKey", in: "header", name: "Authorization" },
    QueryToken: { type: "apiKey", in: "query", name: "token" },
    Basic: { type: "basic" },
  },
  security: [{ Basic: [] }, { HeaderToken: [] }, { QueryToken: [] }],
  parameters: {
    Owner: { name: "owner", in: "path", required: true, type: "string" },
  },
  paths: {
    "/repos/{owner}/{repo}": {
      parameters: [{ $ref: "#/parameters/Owner" }],
      get: {
        operationId: "repoGet",
        parameters: [{ name: "repo", in: "path", required: true, type: "string" }],
      },
      delete: { operationId: "repoDelete" },
    },
  },
};

async function withContract(document: object, run: (project: string, source: string) => Promise<void>) {
  const project = await mkdtemp(join(tmpdir(), "mivu-swagger-"));
  try {
    const source = join(project, "swagger.json");
    await Bun.write(source, JSON.stringify(document));
    await run(project, source);
  } finally {
    await rm(project, { recursive: true, force: true });
  }
}

async function init(project: string, ...args: string[]) {
  const cli = Bun.spawn([process.execPath, "run", "--silent", "mivu", "init", "--root", project, ...args], {
    cwd: join(import.meta.dir, ".."),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exit, stdout, stderr] = await Promise.all([cli.exited, cli.stdout.text(), cli.stderr.text()]);
  return { exit, stdout, stderr };
}

test("proposes Swagger paths and authentication choices before a developer maps a credential", async () => {
  await withContract(swagger, async (project, source) => {
    const preview = await init(project, "--openapi", source, "--json");
    expect(preview.exit).toBe(0);
    const proposal = JSON.parse(preview.stdout);
    expect(proposal.source.path).toBe("swagger.json");
    expect(proposal.candidates).toEqual([
      expect.objectContaining({
        operationId: "repoGet",
        path: "/api/v1/repos/{owner}/{repo}",
        evidence: "#/paths/~1repos~1{owner}~1{repo}/get",
        inputSchema: expect.objectContaining({ required: ["owner", "repo"] }),
        eligible: false,
        reason: "Confirm a published Authorization header scheme with --map-bearer <operationId>=<scheme>.",
        authentication: { alternatives: [["Basic"], ["HeaderToken"], ["QueryToken"]], bearerChoices: ["HeaderToken"] },
      }),
      expect.objectContaining({
        operationId: "repoDelete", effect: "write", risk: { level: "high", source: "method" }, eligible: false,
        reason: "Unsupported or unresolved inputs. Use string, integer or number path parameters and simple query parameters.",
      }),
    ]);
    const proposalFile = join(project, "proposal.json");
    await Bun.write(proposalFile, preview.stdout);
    const blocked = await init(project, "--apply", proposalFile, "--allow", "repoGet");
    expect(blocked.exit).toBe(1);
    expect(JSON.parse(blocked.stderr).error).toBe("ineligible_operation");
    expect(await Bun.file(join(project, ".mivu", "bindings.json")).exists()).toBe(false);
  });
}, 30_000);

test("registers only the explicitly approved mapped Swagger operation", async () => {
  await withContract(swagger, async (project, source) => {
    const mapped = await init(project, "--openapi", source, "--map-bearer", "repoGet=HeaderToken", "--json");
    expect(mapped.exit).toBe(0);
    const draft = JSON.parse(mapped.stdout);
    expect(draft.bearerMappings).toEqual([{ operationId: "repoGet", scheme: "HeaderToken" }]);
    expect(draft.candidates[0]).toMatchObject({ eligible: true, authentication: { mappedBearer: "HeaderToken" } });
    const proposalFile = join(project, "proposal.json");
    const bindings = join(project, ".mivu", "bindings.json");
    await Bun.write(proposalFile, mapped.stdout);
    expect(await Bun.file(bindings).exists()).toBe(false);
    const rejected = await init(project, "--apply", proposalFile, "--allow", "repoDelete");
    expect(rejected.exit).toBe(1);
    expect(JSON.parse(rejected.stderr).error).toBe("ineligible_operation");
    expect(await Bun.file(bindings).exists()).toBe(false);
    const approved = await init(project, "--apply", proposalFile, "--allow", "repoGet");
    expect(approved.exit).toBe(0);
    expect(JSON.parse(approved.stdout)).toEqual({ operationId: "repoGet", status: "registered" });
    const manifest = await Bun.file(bindings).json();
    expect(manifest.schemaVersion).toBe(1);
    expect(manifest.tools).toEqual({
      repoGet: {
        method: "GET", path: "/api/v1/repos/{owner}/{repo}",
        baseUrlEnv: "MIVU_HOST_URL", bearerTokenEnv: "MIVU_HOST_TOKEN",
      },
    });
    expect(manifest.contractSync.approvals.repoGet.auth.mappedBearer).toBe("HeaderToken");
  });
}, 30_000);

test("rejects a Swagger bearer mapping to a query token or jointly required header", async () => {
  const combined = {
    ...swagger,
    paths: {
      ...swagger.paths,
      "/protected": { get: { operationId: "protectedRead", security: [{ HeaderToken: [], Basic: [] }] } },
      "/filtered": { get: { operationId: "filteredRead", parameters: [{ name: "q", in: "query", required: true, type: "array", items: { type: "string" } }] } },
    },
  };
  await withContract(combined, async (project, source) => {
    const preview = await init(project, "--openapi", source, "--json");
    expect(preview.exit).toBe(0);
    const candidates = JSON.parse(preview.stdout).candidates;
    expect(candidates.find((item: { operationId: string }) => item.operationId === "protectedRead")).toMatchObject({
      eligible: false, authentication: { alternatives: [["HeaderToken", "Basic"]], bearerChoices: [] },
    });
    expect(candidates.find((item: { operationId: string }) => item.operationId === "filteredRead")).toMatchObject({
      eligible: false, reason: "Unsupported or unresolved inputs. Use string, integer or number path parameters and simple query parameters.",
    });
    for (const mapping of ["repoGet=QueryToken", "protectedRead=HeaderToken", "filteredRead=HeaderToken"]) {
      const invalid = await init(project, "--openapi", source, "--map-bearer", mapping, "--json");
      expect(invalid.exit).toBe(1);
      expect(JSON.parse(invalid.stderr).error).toBe("invalid_auth_mapping");
    }
  });
}, 30_000);

test("refuses altered Swagger proposals and requires fresh approval when published auth changes", async () => {
  await withContract(swagger, async (project, source) => {
    const mapped = await init(project, "--openapi", source, "--map-bearer", "repoGet=HeaderToken", "--json");
    expect(mapped.exit).toBe(0);
    const proposalFile = join(project, "proposal.json");
    const edited = JSON.parse(mapped.stdout);
    edited.candidates[0].authentication.mappedBearer = "QueryToken";
    await Bun.write(proposalFile, JSON.stringify(edited));
    const altered = await init(project, "--apply", proposalFile, "--allow", "repoGet");
    expect(altered.exit).toBe(1);
    expect(JSON.parse(altered.stderr).error).toBe("invalid_proposal");

    await Bun.write(proposalFile, mapped.stdout);
    await Bun.write(source, JSON.stringify({ ...swagger, security: [{ Basic: [] }] }));
    const stale = await init(project, "--apply", proposalFile, "--allow", "repoGet");
    expect(stale.exit).toBe(1);
    expect(JSON.parse(stale.stderr).error).toBe("stale_proposal");
    expect(await Bun.file(join(project, ".mivu", "bindings.json")).exists()).toBe(false);
  });
}, 30_000);

test("maps and registers several Swagger operations from one reviewed proposal", async () => {
  const document = structuredClone(swagger) as any;
  document.paths["/orgs/{org}/repos"] = { get: {
    operationId: "orgListRepos", summary: "List an organization's repos",
    parameters: [
      { name: "org", in: "path", required: true, type: "string" },
      { name: "page", in: "query", type: "integer", description: "page number of results to return (1-based)" },
      { name: "limit", in: "query", type: "integer" },
      { name: "sort", in: "query", type: "array", items: { type: "string" } },
      { name: "X-Trace", in: "header", type: "string" },
    ],
  } };
  await withContract(document, async (project, source) => {
    const duplicate = await init(project, "--openapi", source, "--map-bearer", "repoGet=HeaderToken",
      "--map-bearer", "repoGet=HeaderToken", "--json");
    expect(JSON.parse(duplicate.stderr).error).toBe("invalid_auth_mapping");
    const draft = await init(project, "--openapi", source, "--map-bearer", "repoGet=HeaderToken",
      "--map-bearer", "orgListRepos=HeaderToken", "--json");
    expect(draft.exit).toBe(0);
    const proposal = JSON.parse(draft.stdout);
    expect(proposal.candidates.filter((item: any) => item.eligible).map((item: any) => item.operationId))
      .toEqual(["repoGet", "orgListRepos"]);
    const file = join(project, "proposal.json");
    await Bun.write(file, draft.stdout);
    const applied = await init(project, "--apply", file, "--allow", "repoGet", "--allow", "orgListRepos");
    expect(applied.exit).toBe(0);
    expect(applied.stdout.trim().split("\n").map((line) => JSON.parse(line))).toEqual([
      { operationId: "repoGet", status: "registered" }, { operationId: "orgListRepos", status: "registered" },
    ]);
    const manifest = await Bun.file(join(project, ".mivu", "bindings.json")).json();
    expect(Object.keys(manifest.tools)).toEqual(["repoGet", "orgListRepos"]);
    expect(manifest.tools.orgListRepos).toMatchObject({
      path: "/api/v1/orgs/{org}/repos", description: "List an organization's repos",
      query: [{ name: "page", type: "integer", required: false }, { name: "limit", type: "integer", required: false }],
    });
    const candidate = proposal.candidates.find((item: any) => item.operationId === "orgListRepos");
    expect(candidate.inputSchema).toEqual({
      type: "object", required: ["org"], additionalProperties: false,
      properties: {
        org: { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$" },
        page: { type: "integer", description: "page number of results to return (1-based)" },
        limit: { type: "integer" },
      },
    });
  });
}, 30_000);
