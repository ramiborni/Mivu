import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openApiAdapter } from "../src/sources/openapi";
import { yamlDescriptionAdapter } from "../src/sources/yaml-description";
import { callHttpTool } from "../src/http-tool";

const bearer = { components: { securitySchemes: { Token: { type: "http", scheme: "bearer" } } }, security: [{ Token: [] }] };
const idPath = { name: "id", in: "path", required: true, schema: { type: "string" } };

function openapi(version: string, paths: Record<string, unknown>, schemas: Record<string, unknown> = {}) {
  return { openapi: version, ...bearer, components: { ...bearer.components, schemas }, paths };
}

const issueSchemas = {
  Label: { type: "object", properties: { name: { type: "string" }, color: { type: "string", pattern: "^[0-9a-f]{6}$" } }, required: ["name"] },
  NewIssue: {
    type: "object",
    required: ["title"],
    properties: {
      title: { type: "string", maxLength: 200, example: "Broken", description: "Issue title." },
      labels: { type: "array", items: { $ref: "#/components/schemas/Label" } },
      milestone: { type: "object", nullable: true, properties: { id: { type: "integer" } } },
    },
  },
};

const writes = openapi("3.0.3", {
  "/issues": {
    post: {
      operationId: "issueCreate",
      requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/NewIssue" } } } },
    },
  },
  "/issues/{id}": {
    parameters: [idPath],
    put: { operationId: "issueReplace", "x-mivu-risk": "low", requestBody: { content: { "application/json": { schema: { type: "object" } } } } },
    patch: { operationId: "issueEdit", "x-mivu-reviewer-required": true },
    delete: { operationId: "issueDelete" },
  },
  "/issues/{id}/attachments": {
    parameters: [idPath],
    post: { operationId: "attachmentUpload", requestBody: { content: { "multipart/form-data": { schema: { type: "object" } } } } },
  },
}, issueSchemas);

const byId = (candidates: { operationId: string | null }[], id: string) => candidates.find((item) => item.operationId === id)!;

test("write operations get their method's default risk, or the x-mivu-risk hint", () => {
  const candidates = openApiAdapter.discover(writes);
  expect(byId(candidates, "issueCreate")).toMatchObject({ method: "POST", effect: "write", eligible: true, risk: { level: "medium", source: "method" } });
  expect(byId(candidates, "issueReplace")).toMatchObject({ eligible: true, risk: { level: "low", source: "x-mivu-risk" } });
  expect(byId(candidates, "issueEdit")).toMatchObject({ eligible: true, risk: { level: "medium", source: "method" }, reviewerRequired: true });
  expect(byId(candidates, "issueDelete")).toMatchObject({ eligible: true, risk: { level: "high", source: "method" }, body: null });
});

test("an unknown x-mivu-risk hint makes the operation ineligible", () => {
  const document = openapi("3.1.0", { "/a": { delete: { operationId: "aDelete", "x-mivu-risk": "extreme" } } });
  expect(openApiAdapter.discover(document)[0]).toMatchObject({ eligible: false, reason: "x-mivu-risk must be low, medium or high." });
});

test("a nested JSON request body becomes a self-contained schema", () => {
  expect(byId(openApiAdapter.discover(writes), "issueCreate")).toMatchObject({
    body: {
      type: "object",
      required: ["title"],
      properties: {
        title: { type: "string", maxLength: 200, description: "Issue title." },
        labels: {
          type: "array",
          items: { type: "object", properties: { name: { type: "string" }, color: { type: "string", pattern: "^[0-9a-f]{6}$" } }, required: ["name"] },
        },
        milestone: { type: ["object", "null"], properties: { id: { type: "integer" } } },
      },
    },
  });
});

test("an OpenAPI 3.1 body schema keeps its type list", () => {
  const document = openapi("3.1.0", { "/notes": { post: { operationId: "noteCreate", requestBody: { content: {
    "application/json": { schema: { type: "object", properties: { tags: { type: ["array", "null"], items: { type: "string" } } } } },
  } } } } });
  expect(openApiAdapter.discover(document)[0]).toMatchObject({
    eligible: true, body: { type: "object", properties: { tags: { type: ["array", "null"], items: { type: "string" } } } },
  });
});

test("a Swagger 2.0 body parameter becomes the JSON body; form data is refused", () => {
  const document = {
    swagger: "2.0",
    securityDefinitions: { Header: { type: "apiKey", in: "header", name: "Authorization" } },
    security: [{ Header: [] }],
    definitions: { Comment: { type: "object", required: ["body"], properties: { body: { type: "string" } } } },
    paths: {
      "/comments": {
        post: { operationId: "commentCreate", parameters: [{ name: "comment", in: "body", required: true, schema: { $ref: "#/definitions/Comment" } }] },
      },
      "/avatars": {
        post: { operationId: "avatarUpload", consumes: ["multipart/form-data"], parameters: [{ name: "file", in: "formData", type: "file" }] },
      },
    },
  };
  const candidates = openApiAdapter.discover(document, new Map([["commentCreate", "Header"], ["avatarUpload", "Header"]]));
  expect(byId(candidates, "commentCreate")).toMatchObject({
    eligible: true, body: { type: "object", required: ["body"], properties: { body: { type: "string" } } },
  });
  expect(byId(candidates, "avatarUpload")).toMatchObject({
    eligible: false, reason: "Multipart and form bodies are not supported. Use a JSON request body.",
  });
});

test("a multipart request body is refused with a reason", () => {
  expect(byId(openApiAdapter.discover(writes), "attachmentUpload")).toMatchObject({
    eligible: false, reason: "Multipart and form bodies are not supported. Use a JSON request body.",
  });
});

test("a YAML description registers writes with a risk and body", () => {
  const document = yamlDescriptionAdapter.parse(`mivu: 1
operations:
  - operationId: deleteWidget
    method: DELETE
    path: /widgets/{widgetId}
  - operationId: renameWidget
    method: PATCH
    path: /widgets/{widgetId}
    risk: low
    reviewerRequired: true
    body:
      type: object
      properties:
        name: { type: string }
`);
  const candidates = yamlDescriptionAdapter.discover(document);
  expect(candidates[0]).toMatchObject({ eligible: true, risk: { level: "high", source: "method" }, body: null });
  expect(candidates[1]).toMatchObject({
    eligible: true, risk: { level: "low", source: "x-mivu-risk" }, reviewerRequired: true,
    body: { type: "object", properties: { name: { type: "string" } } },
  });
});

async function mivu(...args: string[]) {
  const child = Bun.spawn([process.execPath, "run", "--silent", "mivu", "init", ...args], {
    cwd: join(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe",
  });
  const [exit, stdout, stderr] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
  return { exit, stdout, stderr };
}

async function withProject(run: (root: string, source: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "mivu-writes-"));
  try {
    const source = join(root, "openapi.json");
    await Bun.write(source, JSON.stringify(writes));
    await run(root, source);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function approve(root: string, source: string, ...args: string[]) {
  const draft = await mivu("--root", root, "--openapi", source, "--json");
  expect(draft.exit).toBe(0);
  const file = join(root, "proposal.json");
  await Bun.write(file, draft.stdout);
  return mivu("--root", root, "--apply", file, ...args);
}

test("a reviewer's risk override is recorded with the original level, the new level and who changed it", async () => {
  await withProject(async (root, source) => {
    const anonymous = await approve(root, source, "--allow", "issueDelete", "--risk", "medium");
    expect(anonymous.exit).not.toBe(0);
    const applied = await approve(root, source, "--allow", "issueDelete", "--risk", "medium", "--reviewer-required", "--by", "lead-a");
    expect(applied.stderr).toBe("");
    expect(applied.exit).toBe(0);
    const manifest = await Bun.file(join(root, ".mivu", "bindings.json")).json();
    expect(manifest.tools).toEqual({});
    expect(manifest.writes.issueDelete).toMatchObject({ method: "DELETE", path: "/issues/{id}", risk: "medium", reviewerRequired: true });
    expect(manifest.contractSync.approvals.issueDelete.write).toEqual({
      suggestedRisk: "high", riskSource: "method", risk: "medium", reviewerRequired: true,
      review: { from: "high", risk: "medium", reviewerRequired: true, by: "lead-a" },
    });
    await expect(callHttpTool(root, "issueDelete", new Map([["id", "1"]]))).rejects.toMatchObject({ code: "tool_not_found" });
  });
}, 30_000);

test("a risk override is refused for a read operation or several selections", async () => {
  await withProject(async (root, source) => {
    const refused = await approve(root, source, "--allow", "issueDelete", "--allow", "issueEdit", "--risk", "low", "--by", "lead-a");
    expect(refused.exit).toBe(1);
    expect(JSON.parse(refused.stderr).error).toBe("invalid_command");
  });
}, 30_000);

test("contract sync flags a changed body schema and risk, keeping the reviewer's choices", async () => {
  await withProject(async (root, source) => {
    expect((await approve(root, source, "--allow", "issueCreate", "--risk", "high", "--by", "lead-a")).exit).toBe(0);
    const changed = structuredClone(writes) as any;
    changed.components.schemas.NewIssue.properties.title.maxLength = 100;
    changed.paths["/issues"].post["x-mivu-risk"] = "low";
    await Bun.write(source, JSON.stringify(changed));
    const preview = await mivu("--root", root, "--sync", source, "--json");
    expect(preview.exit).toBe(0);
    const change = JSON.parse(preview.stdout).changes.find((entry: any) => entry.operationId === "issueCreate");
    expect(change).toMatchObject({ status: "update", differences: ["body", "risk"] });
    const file = join(root, "sync.json");
    await Bun.write(file, preview.stdout);
    expect((await mivu("--root", root, "--apply-sync", file, "--allow", "issueCreate", "--action", "update")).exit).toBe(0);
    const manifest = await Bun.file(join(root, ".mivu", "bindings.json")).json();
    expect(manifest.writes.issueCreate).toMatchObject({ risk: "high", body: { properties: { title: { maxLength: 100 } } } });
    expect(manifest.contractSync.approvals.issueCreate.write).toMatchObject({ suggestedRisk: "low", riskSource: "x-mivu-risk", risk: "high" });
  });
}, 30_000);

test("an integer path parameter, such as an issue number, is a typed path input; a number one too", () => {
  const document = {
    swagger: "2.0",
    securityDefinitions: { Header: { type: "apiKey", in: "header", name: "Authorization" } },
    security: [{ Header: [] }],
    paths: {
      "/issues/{index}/comments": {
        post: { operationId: "commentCreate", parameters: [
          { name: "index", in: "path", required: true, type: "integer", format: "int64" },
          { name: "comment", in: "body", required: true, schema: { type: "object", properties: { body: { type: "string" } } } },
        ] },
      },
      "/issues/{index}": { get: { operationId: "issueGet", parameters: [{ name: "index", in: "path", required: true, type: "integer" }] } },
      "/odd/{index}": { get: { operationId: "oddGet", parameters: [{ name: "index", in: "path", required: true, type: "number" }] } },
    },
  };
  const ids = ["commentCreate", "issueGet", "oddGet"];
  const candidates = openApiAdapter.discover(document, new Map(ids.map((id) => [id, "Header"])));
  const v3 = openapi("3.0.3", { "/issues/{index}": { get: { operationId: "issueGet3",
    parameters: [{ name: "index", in: "path", required: true, schema: { type: "integer", format: "int64" } }] } } });
  expect(byId(openApiAdapter.discover(v3, new Map([["issueGet3", "Token"]])), "issueGet3"))
    .toMatchObject({ eligible: true, inputSchema: { required: ["index"] } });
  for (const id of ids.slice(0, 2)) {
    expect(byId(candidates, id)).toMatchObject({ eligible: true, inputSchema: { required: ["index"], properties: { index: { type: "integer" } } } });
  }
  expect(byId(candidates, "oddGet")).toMatchObject({ eligible: true, inputSchema: { properties: { index: { type: "number" } } } });
});
