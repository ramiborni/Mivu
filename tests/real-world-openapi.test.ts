import { expect, test } from "bun:test";
import { openApiAdapter } from "../src/sources/openapi";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openHttpToolSession } from "../src/http-tool";
import { proposeAction, writeToolDefinitions } from "../src/pending-actions";
import { withEnv } from "./runtime-harness";
import { validateBody } from "../src/body-schema";
import { bodySchema } from "../src/source-adapter";

const bearer = { type: "http", scheme: "bearer" };
const byId = (candidates: { operationId: string | null }[], id: string) => candidates.find((item) => item.operationId === id)!;

function openapi(version: string, paths: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return { openapi: version, components: { securitySchemes: { Token: bearer }, ...extra }, security: [{ Token: [] }], paths };
}

const integerPath = (name: string) => ({ name, in: "path", required: true, schema: { type: "integer", format: "int64" } });

test.each(["3.0.3", "3.1.0"])("an integer path parameter is a typed integer input in OpenAPI %s", (version) => {
  const document = openapi(version, {
    "/accounts/{account_id}/items/{item_id}": {
      parameters: [integerPath("account_id")],
      get: { operationId: "itemGet", parameters: [{ name: "item_id", in: "path", required: true, schema: { type: "number" } }] },
    },
  });
  expect(byId(openApiAdapter.discover(document), "itemGet")).toMatchObject({
    eligible: true,
    inputSchema: { properties: { account_id: { type: "integer" }, item_id: { type: "number" } }, required: ["account_id", "item_id"] },
  });
});

test("an integer path parameter is a typed integer input in Swagger 2.0", () => {
  const document = {
    swagger: "2.0", securityDefinitions: { Jwt: { type: "apiKey", in: "header", name: "Authorization" } }, security: [{ Jwt: [] }],
    paths: { "/tasks/{id}": { get: { operationId: "taskGet", parameters: [{ name: "id", in: "path", required: true, type: "integer" }] } } },
  };
  const [candidate] = openApiAdapter.discover(document, new Map([["taskGet", "Jwt"]]));
  expect(candidate).toMatchObject({ eligible: true, inputSchema: { properties: { id: { type: "integer" } } } });
});

test("an approved integer path parameter is recorded in the binding", () => {
  const document = openapi("3.1.0", { "/items/{id}": { delete: { operationId: "itemDelete", parameters: [integerPath("id")] } } });
  const contract = { adapter: openApiAdapter, document, source: { path: "openapi.json", sha256: "a".repeat(64) } };
  const approval = openApiAdapter.describeApproval(contract, openApiAdapter.discover(document)[0], { baseUrlEnv: "U", bearerTokenEnv: "T" });
  expect(approval.binding.pathTypes).toEqual({ id: "integer" });
});

test("integer path inputs are typed for the model, validated, and serialised into the path", async () => {
  const root = await mkdtemp(join(tmpdir(), "mivu-int-path-"));
  const seen: string[] = [];
  const host = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) { seen.push(new URL(request.url).pathname); return Response.json({}); } });
  const base = { baseUrlEnv: "MIVU_INT_PATH_URL", bearerTokenEnv: "MIVU_INT_PATH_TOKEN" };
  const read = { method: "GET", path: "/accounts/{account}/items/{id}", ...base, pathTypes: { account: "integer", id: "number" } };
  const write = { method: "DELETE", path: "/items/{id}", ...base, pathTypes: { id: "integer" }, risk: "high", reviewerRequired: false };
  const sha = "a".repeat(64);
  try {
    await Bun.write(join(root, ".mivu", "bindings.json"), JSON.stringify({
      schemaVersion: 1, tools: { itemGet: read }, writes: { itemDelete: write },
      contractSync: { revision: "r1", approvals: { itemDelete: {
        source: { path: "openapi.json", sha256: sha }, binding: write, inputs: ["id"], auth: { fingerprint: sha, schemes: ["Token"], mappedBearer: null },
        write: { suggestedRisk: "high", riskSource: "method", risk: "high", reviewerRequired: false },
      } } },
    }));
    await withEnv({ MIVU_INT_PATH_URL: host.url.origin, MIVU_INT_PATH_TOKEN: "t" }, async () => {
      const session = await openHttpToolSession(root);
      expect(session.definitions[0].function.parameters.properties).toEqual({ account: { type: "integer" }, id: { type: "number" } });
      await session.call("itemGet", new Map([["account", "7"], ["id", "2.5"]]));
      expect(seen).toEqual(["/accounts/7/items/2.5"]);
      await expect(session.call("itemGet", new Map([["account", "seven"], ["id", "2"]]))).rejects.toMatchObject({ code: "invalid_arguments" });
      await expect(session.call("itemGet", new Map([["account", "1.5"], ["id", "2"]]))).rejects.toMatchObject({ code: "invalid_arguments" });

      const [definition] = await writeToolDefinitions(root);
      expect(definition.function.parameters.properties).toEqual({ id: { type: "integer" } });
      const actor = { id: "dev", role: "contributor" as const, hostTokenEnv: "MIVU_INT_PATH_TOKEN" };
      const action = await proposeAction(root, "team", actor, "run", "itemDelete", { id: 42 }, Date.now(), { persist: false });
      expect(action).toMatchObject({ path: "/items/42" });
      await expect(proposeAction(root, "team", actor, "run", "itemDelete", { id: "42" }, Date.now(), { persist: false }))
        .rejects.toMatchObject({ code: "invalid_action_body" });
      await expect(proposeAction(root, "team", actor, "run", "itemDelete", { id: 4.2 }, Date.now(), { persist: false }))
        .rejects.toMatchObject({ code: "invalid_action_body" });
    });
  } finally {
    host.stop(true);
    await rm(root, { recursive: true, force: true });
  }
});

test("an operation without an operationId gets a stable, readable name derived from its method and path", () => {
  const document = openapi("3.0.3", {
    "/tasks": { get: {} },
    "/tasks/{id}": { parameters: [integerPath("id")], get: {}, post: { operationId: "taskUpdate" } },
    "/projects/{project-id}/tasks": { put: { parameters: [integerPath("project-id")] } },
  });
  const candidates = openApiAdapter.discover(document);
  expect(candidates.map(({ operationId, derivedName, eligible }) => ({ operationId, derivedName, eligible }))).toEqual([
    { operationId: "get_tasks", derivedName: true, eligible: true },
    { operationId: "get_tasks_by_id", derivedName: true, eligible: true },
    { operationId: "taskUpdate", derivedName: undefined, eligible: true },
    { operationId: "put_projects_by_project_id_tasks", derivedName: true, eligible: false },
  ]);
  expect(openApiAdapter.discover(document)).toEqual(candidates);
});

test("a derived name that collides with another operation's name makes both ineligible", () => {
  const document = openapi("3.1.0", { "/tasks": { get: {} }, "/other": { get: { operationId: "get_tasks" } } });
  expect(openApiAdapter.discover(document).map((candidate) => candidate.reason)).toEqual(["Duplicate operationId.", "Duplicate operationId."]);
});

test("a self-referencing body schema is expanded to a bounded depth instead of refused", () => {
  const document = {
    swagger: "2.0", securityDefinitions: { Jwt: { type: "apiKey", in: "header", name: "Authorization" } }, security: [{ Jwt: [] }],
    definitions: { Task: { type: "object", properties: {
      title: { type: "string" },
      related: { type: "object", additionalProperties: { type: "array", items: { $ref: "#/definitions/Task" } } },
      parent: { $ref: "#/definitions/Task" },
    } } },
    paths: { "/tasks/{id}": { post: { operationId: "taskUpdate", parameters: [
      { name: "id", in: "path", required: true, type: "integer" }, { name: "task", in: "body", required: true, schema: { $ref: "#/definitions/Task" } },
    ] } } },
  };
  const [candidate] = openApiAdapter.discover(document, new Map([["taskUpdate", "Jwt"]]));
  expect(candidate.eligible).toBe(true);
  const body = candidate.body!;
  const nested = (body.properties as any).parent;
  expect(nested.properties.title).toEqual({ type: "string" });
  expect(nested.properties.parent).toMatchObject({ type: "null" });
  expect(nested.properties.related.additionalProperties.items).toMatchObject({ type: "null" });
  expect(validateBody(body, { title: "a", parent: { title: "b" }, related: { blocks: [{ title: "c" }] } })).toEqual([]);
  expect(validateBody(body, { title: "a", parent: { title: "b", parent: { title: "too deep" } } })).toEqual(["$.parent.parent must be null"]);
});

const alternatives = {
  openapi: "3.1.0",
  components: { securitySchemes: {
    userBearer: bearer, botBearer: bearer,
    userKey: { type: "apiKey", in: "header", name: "api_access_token" },
    oauth: { type: "oauth2", flows: {} },
  } },
  paths: {
    "/a/{id}/messages": { post: { operationId: "messageCreate", parameters: [integerPath("id")],
      security: [{ userBearer: [] }, { botBearer: [] }, { userKey: [] }] } },
    "/b": { get: { operationId: "bList", security: [{ userBearer: [] }, { userKey: [] }, { oauth: ["read"] }] } },
    "/c": { get: { operationId: "cList", security: [{ userKey: [] }] } },
  },
};

test("an operation whose security lists one bearer alternative uses it; unsupported schemes are skipped with a reason", () => {
  const candidate = byId(openApiAdapter.discover(alternatives), "bList");
  expect(candidate).toMatchObject({ eligible: true, authentication: { bearerChoices: ["userBearer"], mappedBearer: "userBearer" } });
  expect(candidate.authentication!.skipped).toEqual([
    { scheme: "userKey", reason: "An API key in the api_access_token header. Mivu sends the credential as an Authorization bearer token." },
    { scheme: "oauth", reason: "OAuth 2 is not supported. Mivu sends the credential as an Authorization bearer token." },
  ]);
  expect(byId(openApiAdapter.discover(alternatives), "cList")).toMatchObject({ eligible: false, reason: "No HTTP bearer scheme is among the operation's security alternatives." });
});

test("with two bearer alternatives the reviewer chooses one, and the choice is recorded in the approval", () => {
  expect(byId(openApiAdapter.discover(alternatives), "messageCreate")).toMatchObject({
    eligible: false, reason: "Choose one of the operation's bearer schemes with --map-bearer messageCreate=<scheme>.",
    authentication: { alternatives: [["userBearer"], ["botBearer"], ["userKey"]], bearerChoices: ["userBearer", "botBearer"] },
  });
  const chosen = byId(openApiAdapter.discover(alternatives, new Map([["messageCreate", "botBearer"]])), "messageCreate");
  expect(chosen).toMatchObject({ eligible: true, authentication: { mappedBearer: "botBearer" } });
  const contract = { adapter: openApiAdapter, document: alternatives, source: { path: "openapi.json", sha256: "a".repeat(64) } };
  const approval = openApiAdapter.describeApproval(contract, chosen, { baseUrlEnv: "U", bearerTokenEnv: "T" });
  expect(approval.auth).toMatchObject({ schemes: ["botBearer", "userBearer", "userKey"], mappedBearer: "botBearer" });
});

test("mivu init shows the reviewer a derived name and the security choice", async () => {
  const root = await mkdtemp(join(tmpdir(), "mivu-real-world-"));
  try {
    const document = structuredClone(alternatives) as any;
    document.paths["/d/{n}"] = { delete: { parameters: [integerPath("n")], security: [{ userBearer: [] }] } };
    await Bun.write(join(root, "openapi.json"), JSON.stringify(document));
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "..", "src", "cli.ts"), "init", "--root", root, "--openapi", join(root, "openapi.json"),
      "--base-url-env", "MIVU_RW_URL", "--bearer-token-env", "MIVU_RW_TOKEN", "--map-bearer", "messageCreate=userBearer"], { stdout: "pipe", stderr: "pipe" });
    const [code, output] = await Promise.all([child.exited, new Response(child.stdout).text()]);
    expect(code).toBe(0);
    expect(output).toContain("- delete_d_by_n DELETE \"/d/{n}\": eligible\n");
    expect(output).toContain("  Name derived from the method and path: the source gives no operationId.");
    expect(output).toContain("  Confirmed bearer scheme: \"userBearer\".");
    expect(output).toContain("  Skipped userKey: An API key in the api_access_token header.");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

test("a single-entry allOf that only wraps a reference with a description reads as that reference", () => {
  const schemas = { User: { type: "object", properties: { name: { type: "string" } } } };
  const resolve = (ref: string) => (schemas as any)[ref.split("/").pop()!];
  expect(bodySchema({ description: "Who created it.", allOf: [{ $ref: "#/definitions/User" }] }, resolve))
    .toEqual({ type: "object", properties: { name: { type: "string" } }, description: "Who created it." });
  expect(bodySchema({ allOf: [{ $ref: "#/definitions/User" }, { type: "object" }] }, resolve)).toBeNull();
});

test("a self-referencing body too large at two levels is offered one level deep", () => {
  const wide = Object.fromEntries(Array.from({ length: 400 }, (_, index) => [`field_${index}`, { type: "string", description: "A field of the task." }]));
  const schemas: Record<string, unknown> = { Task: { type: "object", properties: { ...wide, parent: { $ref: "#/definitions/Task" } } } };
  const body = bodySchema({ $ref: "#/definitions/Task" }, (ref) => schemas[ref.split("/").pop()!])!;
  expect((body.properties as any).parent).toMatchObject({ type: "null" });
  expect((body.properties as any).field_0).toEqual({ type: "string", description: "A field of the task." });
});
