import { afterAll, beforeAll, expect, test } from "bun:test";
import { orderAgent, startScriptedModel, type Reply, type Turn } from "./scripted-model";
import { join } from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";

const root = join(import.meta.dir, "..");
const hostRoot = join(root, "examples", "orders");
const reader = "fixture-reader-a";
const viewer = "fixture-viewer-a";
const readerB = "fixture-reader-b";
let host: ReturnType<typeof Bun.spawn> | undefined;
let baseUrl: string;
let hostStartupMs: number;

beforeAll(async () => {
  const hostStart = performance.now();
  const build = Bun.spawnSync(["dotnet", "build", "Orders.csproj", "--nologo"], {
    cwd: hostRoot,
  });
  if (!build.success) throw new Error(build.stdout.toString() + build.stderr.toString());

  const process = Bun.spawn(["dotnet", "bin/Debug/net10.0/Orders.dll"], {
    cwd: hostRoot,
    stdout: "pipe",
    stderr: "inherit",
    env: {
      ...Bun.env,
      ASPNETCORE_URLS: "http://127.0.0.1:0",
      MIVU_FIXTURE_READER_A_TOKEN: reader,
      MIVU_FIXTURE_VIEWER_A_TOKEN: viewer,
      MIVU_FIXTURE_READER_B_TOKEN: readerB,
      Logging__LogLevel__Default: "Warning",
      "Logging__LogLevel__Microsoft.Hosting.Lifetime": "Information",
    },
  });
  host = process;
  const findAddress = async () => {
    let startupLog = "";
    for await (const chunk of process.stdout.pipeThrough(new TextDecoderStream())) {
      startupLog += chunk;
      const address = startupLog.match(/Now listening on: (http:\/\/127\.0\.0\.1:\d+)\s/);
      if (address) return address[1];
    }
    throw new Error(`Orders host exited before listening.\n${startupLog}`);
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    baseUrl = await Promise.race([
      findAddress(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Orders host startup timed out.")), 10_000);
      }),
    ]);
    hostStartupMs = Math.round(performance.now() - hostStart);
  } finally {
    clearTimeout(timer);
  }
}, 60_000);

afterAll(async () => {
  host?.kill();
  await host?.exited;
});

async function invoke(token: string, workspace: string, order?: string, url = baseUrl, name = "getOrderStatus", project = hostRoot) {
  const args = ["tool", "call", "--root", project, name, "--arg", `workspaceId=${workspace}`];
  if (order !== undefined) args.push("--arg", `orderId=${order}`);

  return runCli(args, token, url);
}

async function runCli(args: string[], token = reader, url = baseUrl, extraEnv: Record<string, string> = {}) {
  const result = Bun.spawn([process.execPath, "run", "--silent", "mivu", ...args], {
    stdout: "pipe",
    stderr: "pipe",
    cwd: root,
    env: { ...Bun.env, MIVU_ORDERS_BASE_URL: url, MIVU_ORDERS_TOKEN: token, ...extraEnv },
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    result.exited, new Response(result.stdout).text(), new Response(result.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
}

test("returns the authorized workspace order status", async () => {
  const result = await invoke(reader, "demo-a", "ord-100");
  expect(result.exitCode).toBe(0);
  expect(result.stderr).toBe("");
  expect(JSON.parse(result.stdout)).toEqual({ orderId: "ord-100", status: "shipped" });
}, 30_000);

test("uses the requested workspace for an authorized reader", async () => {
  const result = await invoke(readerB, "demo-b", "ord-100");
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({ orderId: "ord-100", status: "processing" });
}, 30_000);

test.each([
  ["an identity without the order reader role", viewer, "demo-a", 403],
  ["a reader from another workspace", reader, "demo-b", 403],
  ["an unknown credential", "unknown-fixture-token", "demo-a", 401],
] as const)("preserves the host denial for %s", async (_scenario, token, workspace, status) => {
  const result = await invoke(token, workspace, "ord-100");
  expect(result.exitCode).toBe(1);
  expect(result.stdout).toBe("");
  expect(result.stderr).not.toContain(token);
  expect(JSON.parse(result.stderr)).toEqual({
    error: "host_denied",
    message: "The host denied the tool call.",
    status,
  });
});

test.each([
  ["a missing order ID", undefined],
  ["an invalid order ID", "../ord-100"],
] as const)("rejects %s before sending a request", async (_scenario, order) => {
  let requests = 0;
  const canary = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      requests++;
      return Response.json({ unexpected: true });
    },
  });

  try {
    const result = await invoke(reader, "demo-a", order, canary.url.origin);
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
    expect(JSON.parse(result.stderr).error).toBe("invalid_arguments");
    expect(requests).toBe(0);
  } finally {
    canary.stop(true);
  }
});

test("publishes both operations while exposing only the registered read tool", async () => {
  const response = await fetch(baseUrl + "/openapi.json");
  expect(response.status).toBe(200);
  const spec = await response.json();
  expect(spec.paths["/workspaces/{workspaceId}/orders/{orderId}"].get.operationId).toBe("getOrderStatus");
  expect(spec.paths["/workspaces/{workspaceId}/orders/{orderId}/archive"].post.operationId).toBe("archiveOrder");

  const result = await invoke(reader, "demo-a", "ord-100", baseUrl, "archiveOrder");
  expect(result.exitCode).toBe(1);
  expect(result.stdout).toBe("");
  expect(JSON.parse(result.stderr).error).toBe("tool_not_found");
}, 30_000);

async function withOpenApi(run: (project: string, openapi: string) => Promise<void>) {
  const project = await mkdtemp(join(tmpdir(), "mivu-init-"));
  try {
    const openapi = join(project, "openapi.json");
    const response = await fetch(baseUrl + "/openapi.json");
    await Bun.write(openapi, await response.text());
    await run(project, openapi);
  } finally {
    await rm(project, { recursive: true, force: true });
  }
}

test("previews OpenAPI operations without registering a tool", async () => {
  await withOpenApi(async (project, openapi) => {
    const preview = await runCli(["init", "--root", project, "--openapi", openapi, "--json"]);
    expect(preview.exitCode).toBe(0);
    expect(preview.stderr).toBe("");
    const proposal = JSON.parse(preview.stdout);
    expect(proposal.candidates).toEqual([
      expect.objectContaining({
        operationId: "getOrderStatus",
        method: "GET",
        effect: "read",
        eligible: true,
        evidence: "#/paths/~1workspaces~1{workspaceId}~1orders~1{orderId}/get",
        inputSchema: expect.objectContaining({ required: ["workspaceId", "orderId"] }),
      }),
      expect.objectContaining({
        operationId: "archiveOrder", method: "POST", effect: "write", eligible: false,
        reason: expect.any(String),
      }),
    ]);
    expect(await Bun.file(join(project, ".mivu", "bindings.json")).exists()).toBe(false);
  });
}, 30_000);

const operationPath = "/workspaces/{workspaceId}/orders/{orderId}";
const writePath = operationPath + "/archive";

async function saveProposal(project: string, openapi: string) {
  const preview = await runCli([
    "init", "--root", project, "--openapi", openapi, "--json",
    "--base-url-env", "MIVU_ORDERS_BASE_URL", "--bearer-token-env", "MIVU_ORDERS_TOKEN",
  ]);
  expect(preview.exitCode).toBe(0);
  const file = join(project, "proposal.json");
  await Bun.write(file, "\uFEFF" + preview.stdout);
  return file;
}

function approve(project: string, proposal: string, operationId = "getOrderStatus") {
  return runCli(["init", "--root", project, "--apply", proposal, "--allow", operationId]);
}

test("shows a readable proposal and blocks registration without explicit selection", async () => {
  await withOpenApi(async (project, openapi) => {
    const preview = await runCli(["init", "--root", project, "--openapi", openapi]);
    expect(preview.exitCode).toBe(0);
    expect(preview.stdout).toContain("getOrderStatus GET");
    expect(preview.stdout).toContain("archiveOrder POST");
    expect(preview.stdout).toContain("Risk: medium (method)");
    const stored = await saveProposal(project, openapi);
    const result = await runCli(["init", "--root", project, "--apply", stored]);
    expect(result.exitCode).toBe(1);
    expect(await Bun.file(join(project, ".mivu", "bindings.json")).exists()).toBe(false);
  });
}, 30_000);

test("registers the selected read and preserves the host's actual authorization", async () => {
  await withOpenApi(async (project, openapi) => {
    const proposal = await saveProposal(project, openapi);
    const approval = await approve(project, proposal);
    expect(approval.exitCode).toBe(0);
    expect(JSON.parse(approval.stdout)).toEqual({ operationId: "getOrderStatus", status: "registered" });
    const manifestFile = Bun.file(join(project, ".mivu", "bindings.json"));
    const bytes = await manifestFile.text();
    const manifest = JSON.parse(bytes);
    expect(manifest.schemaVersion).toBe(1);
    expect(manifest.tools).toEqual({
      getOrderStatus: {
        method: "GET", path: operationPath, description: "Get an order's current status",
        baseUrlEnv: "MIVU_ORDERS_BASE_URL", bearerTokenEnv: "MIVU_ORDERS_TOKEN",
      },
    });
    expect(manifest.contractSync.approvals.getOrderStatus.binding).toEqual(manifest.tools.getOrderStatus);
    expect(bytes).not.toContain(reader);

    const allowed = await invoke(reader, "demo-a", "ord-100", baseUrl, "getOrderStatus", project);
    expect(allowed.exitCode).toBe(0);
    expect(JSON.parse(allowed.stdout)).toEqual({ orderId: "ord-100", status: "shipped" });
    for (const [token, workspace] of [[viewer, "demo-a"], [reader, "demo-b"]]) {
      const denied = await invoke(token, workspace, "ord-100", baseUrl, "getOrderStatus", project);
      expect(denied.exitCode).toBe(1);
      expect(denied.stdout).toBe("");
      expect(JSON.parse(denied.stderr)).toMatchObject({ error: "host_denied", status: 403 });
    }

    const original = bytes + "\n";
    await Bun.write(manifestFile, original);
    const repeated = await approve(project, proposal);
    expect(repeated.exitCode).toBe(0);
    expect(JSON.parse(repeated.stdout).status).toBe("unchanged");
    expect(await manifestFile.text()).toBe(original);
  });
}, 30_000);

test.each(["archiveOrder", "missingOperation"])("rejects approval of %s", async (name) => {
  await withOpenApi(async (project, openapi) => {
    const proposal = await saveProposal(project, openapi);
    const result = await approve(project, proposal, name);
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stderr).error).toBe("ineligible_operation");
    expect(await Bun.file(join(project, ".mivu", "bindings.json")).exists()).toBe(false);
  });
});

test("reports unresolved metadata, invalid IDs, and duplicate IDs in the proposal", async () => {
  await withOpenApi(async (project, openapi) => {
    const spec = await Bun.file(openapi).json();
    spec.paths[operationPath].parameters[0].$ref = "#/components/parameters/Missing";
    spec.paths[writePath].post.operationId = "1-not-an-id";
    await Bun.write(openapi, JSON.stringify(spec));
    const unresolved = await saveProposal(project, openapi);
    const first = JSON.parse((await Bun.file(unresolved).text()).replace(/^\uFEFF/, ""));
    expect(first.candidates).toEqual([
      expect.objectContaining({ eligible: false, reason: "Unsupported or unresolved input metadata." }),
      expect.objectContaining({ operationId: null, eligible: false, reason: "Missing or invalid operationId." }),
    ]);

    spec.paths[writePath].post.operationId = "getOrderStatus";
    await Bun.write(openapi, JSON.stringify(spec));
    const ambiguous = await saveProposal(project, openapi);
    const second = JSON.parse((await Bun.file(ambiguous).text()).replace(/^\uFEFF/, ""));
    expect(second.candidates.map((candidate: { reason: string }) => candidate.reason))
      .toEqual(["Duplicate operationId.", "Duplicate operationId."]);
    const result = await approve(project, ambiguous);
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stderr).error).toBe("ineligible_operation");
    expect(await Bun.file(join(project, ".mivu", "bindings.json")).exists()).toBe(false);
  });
}, 30_000);

test("rejects a proposal after the referenced input contract changes", async () => {
  await withOpenApi(async (project, openapi) => {
    const proposal = await saveProposal(project, openapi);
    const spec = await Bun.file(openapi).json();
    spec.components.parameters.OrderId.schema.pattern = "^ord-[0-9]+$";
    await Bun.write(openapi, JSON.stringify(spec));
    const result = await approve(project, proposal);
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stderr).error).toBe("stale_proposal");
    expect(await Bun.file(join(project, ".mivu", "bindings.json")).exists()).toBe(false);
  });
}, 30_000);

test("rejects a proposal edited to point at a different route", async () => {
  await withOpenApi(async (project, openapi) => {
    const proposal = await saveProposal(project, openapi);
    const edited = JSON.parse((await Bun.file(proposal).text()).replace(/^\uFEFF/, ""));
    edited.candidates[0].path = "/different/{workspaceId}/{orderId}";
    await Bun.write(proposal, JSON.stringify(edited));
    const result = await approve(project, proposal);
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stderr).error).toBe("invalid_proposal");
    expect(await Bun.file(join(project, ".mivu", "bindings.json")).exists()).toBe(false);
  });
}, 30_000);

test("keeps an existing developer-edited binding intact", async () => {
  await withOpenApi(async (project, openapi) => {
    const proposal = await saveProposal(project, openapi);
    expect((await approve(project, proposal)).exitCode).toBe(0);
    const file = Bun.file(join(project, ".mivu", "bindings.json"));
    const manifest = await file.json();
    manifest.tools.getOrderStatus.path = "/custom/{workspaceId}/{orderId}";
    const edited = JSON.stringify(manifest) + "\n";
    await Bun.write(file, edited);
    const result = await approve(project, proposal);
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stderr).error).toBe("binding_conflict");
    expect(await file.text()).toBe(edited);
  });
}, 30_000);

async function inspectionFixture(project: string, payload?: unknown) {
  const raw = await Bun.file(join(hostRoot, "Program.cs")).text();
  await Bun.write(join(project, "Program.cs"), raw);
  const lines = raw.split(/\r?\n/);
  const line = lines.findIndex((text) => text.includes("if (!identity.CanReadOrders")) + 1;
  const citation = { path: "Program.cs", line, text: lines[line - 1].trim() };
  const response = join(project, "inspection.json");
  await Bun.write(response, JSON.stringify(payload ?? {
    suggestions: [{ operationId: "getOrderStatus", description: "Reads an order for the authorized workspace.", evidence: citation }],
    unresolved: [{ operationId: "getOrderStatus", question: "Confirm whether the status should include delivery estimates." }],
  }));
  return { response, citation };
}

test("adds verified source evidence without expanding what a proposal can register", async () => {
  await withOpenApi(async (project, openapi) => {
    const { response, citation } = await inspectionFixture(project);
    const args = ["init", "--root", project, "--openapi", openapi, "--inspection-file", response];
    const report = await runCli([...args, "--json"]);
    expect(report.exitCode).toBe(0);
    const json = JSON.parse(report.stdout);
    expect(json.inspection).toEqual({
      analyzer: "file", status: "complete", discarded: 0,
      suggestions: [{
        operationId: "getOrderStatus", description: "Reads an order for the authorized workspace.", evidence: citation,
      }],
      unresolved: [{ operationId: "getOrderStatus", question: "Confirm whether the status should include delivery estimates." }],
    });
    const preview = await runCli(args);
    expect(preview.stdout).toContain("Program.cs:" + citation.line);
    expect(await Bun.file(join(project, ".mivu", "bindings.json")).exists()).toBe(false);
    const proposal = join(project, "proposal.json");
    await Bun.write(proposal, report.stdout);
    expect((await approve(project, proposal, "archiveOrder")).exitCode).toBe(1);
    expect((await approve(project, proposal)).exitCode).toBe(0);
  });
}, 30_000);

test("discards an invented operation and marks unsupported evidence for review", async () => {
  await withOpenApi(async (project, openapi) => {
    const { response, citation } = await inspectionFixture(project);
    await Bun.write(response, JSON.stringify({
      suggestions: [
        { operationId: "inventedOperation", description: "Invented.", evidence: citation },
        { operationId: "getOrderStatus", description: "Unsupported claim.", evidence: { ...citation, line: 1 } },
      ],
      unresolved: [],
    }));
    const result = await runCli(["init", "--root", project, "--openapi", openapi, "--inspection-file", response, "--json"]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout).inspection).toMatchObject({
      status: "complete", suggestions: [], discarded: 2,
      unresolved: [{ operationId: "getOrderStatus", question: expect.any(String) }],
    });
  });
}, 30_000);

test("keeps discovery available when inspection is malformed or Codex is absent", async () => {
  await withOpenApi(async (project, openapi) => {
    const invalid = join(project, "invalid-inspection.json");
    await Bun.write(invalid, "{broken");
    const args = ["init", "--root", project, "--openapi", openapi, "--json"];
    const baseline = await runCli(args);
    const malformed = await runCli([...args, "--inspection-file", invalid]);
    const absent = await runCli([...args, "--inspect", "codex"], reader, baseUrl, {
      MIVU_CODEX_EXECUTABLE: join(project, "missing-codex"),
    });
    for (const [attempt, status] of [[malformed, "invalid_output"], [absent, "unavailable"]] as const) {
      expect(attempt.exitCode).toBe(0);
      const data = JSON.parse(attempt.stdout);
      expect(data.inspection.status).toBe(status);
      expect(data.candidates).toEqual(JSON.parse(baseline.stdout).candidates);
    }
  });
}, 30_000);

const lookup = (turn: Turn): Reply => turn.toolResults.length
  ? { answer: turn.toolResults[0].error ? "I can't access that order." : "Order ord-100 is " + turn.toolResults[0].status + "." }
  : { calls: [{ name: "getOrderStatus", args: { workspaceId: "demo-a", orderId: "ord-100" } }] };

async function withScriptedModel(
  reply: (turn: Turn) => Reply,
  run: (modelEnv: Record<string, string>, requests: any[]) => Promise<void>,
) {
  const provider = startScriptedModel((turn) => turn.headers.get("Authorization") === "Bearer fixture-model-key"
    ? reply(turn) : new Response(null, { status: 403 }));
  try {
    return await run({
      MIVU_MODEL: "fixture-scripted",
      MIVU_MODEL_BASE_URL: provider.url,
      MIVU_MODEL_API_KEY: "fixture-model-key",
    }, provider.requests);
  } finally {
    provider.stop();
  }
}

test("answers through the generated binding and keeps credentials out of model context", async () => {
  await withOpenApi(async (project, openapi) => {
    expect((await approve(project, await saveProposal(project, openapi))).exitCode).toBe(0);
    await withScriptedModel(lookup, async (modelEnv, requests) => {
      const args = ["run", "--root", project, "What's the status of order ord-100 in demo-a?"];
      const allowed = await runCli(args, reader, baseUrl, modelEnv);
      expect(allowed.exitCode).toBe(0);
      expect(JSON.parse(allowed.stdout)).toEqual({
        status: "completed", answer: "Order ord-100 is shipped.",
        steps: [{ tool: "getOrderStatus", args: { workspaceId: "demo-a", orderId: "ord-100" }, status: "completed",
          result: { orderId: "ord-100", status: "shipped" } }],
      });
      const denied = await runCli(args, viewer, baseUrl, modelEnv);
      expect(denied.exitCode).toBe(0);
      expect(JSON.parse(denied.stdout)).toMatchObject({ status: "completed", answer: "I can't access that order.",
        steps: [{ status: "failed", error: "host_denied", httpStatus: 403 }] });
      expect(denied.stdout).not.toContain("shipped");
      expect(requests).toHaveLength(4);
      expect(requests[0]).toEqual(requests[2]);
      expect(requests[0]).toMatchObject({ tool_choice: "auto", tools: [{ function: {
        name: "getOrderStatus", parameters: { required: ["workspaceId", "orderId"], additionalProperties: false },
      } }] });
      expect(requests[3].messages[3]).toMatchObject({ role: "tool", content: JSON.stringify({ error: "host_denied", httpStatus: 403 }) });
      expect(JSON.stringify(requests)).not.toMatch(/fixture-reader-a|fixture-viewer-a|fixture-model-key|MIVU_ORDERS_TOKEN|archiveOrder/);
    });
  });
}, 30_000);

const orderStatusCall = { name: "getOrderStatus", args: { workspaceId: "demo-a", orderId: "ord-100" } };

test.each([
  [{ ...orderStatusCall, name: "invented" }, "tool_not_found"],
  [{ ...orderStatusCall, args: '{"workspaceId":"demo-a","orderId":{"id":7}}' }, "invalid_arguments"],
  [{ ...orderStatusCall, args: "not json" }, "invalid_arguments"],
] as const)("returns unsupported model requests to the model without host dispatch (%#)", async (call, error) => {
  let dispatched = 0;
  const canary = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() {
    dispatched++;
    return Response.json({});
  } });
  try {
    const reply = (turn: Turn): Reply => turn.toolResults.length ? { answer: "That request failed." } : { calls: [call] };
    await withScriptedModel(reply, async (modelEnv) => {
      const result = await runCli(["run", "--root", hostRoot, "What is the order status?"], reader, canary.url.origin, modelEnv);
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({ status: "completed", steps: [{ status: "failed", error }] });
      expect(dispatched).toBe(0);
    });
  } finally {
    canary.stop(true);
  }
});

test("stops a run that exceeds the tool call limit", async () => {
  let dispatched = 0;
  const canary = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() {
    dispatched++;
    return Response.json({ orderId: "ord-100", status: "shipped" });
  } });
  try {
    await withScriptedModel(() => ({ calls: [orderStatusCall, orderStatusCall] }), async (modelEnv) => {
      const result = await runCli(["run", "--root", hostRoot, "Keep checking order ord-100."], reader, canary.url.origin, modelEnv);
      expect(result.exitCode).toBe(1);
      const outcome = JSON.parse(result.stdout);
      expect(outcome).toMatchObject({ status: "failed", error: "tool_call_limit" });
      expect(outcome.steps).toHaveLength(5);
      expect(dispatched).toBe(5);
    });
  } finally {
    canary.stop(true);
  }
}, 30_000);

test("rehearses Phase 0 and measures manual and generated onboarding", async () => {
  await withOpenApi(async (project, openapi) => {
    await withScriptedModel(lookup, async (modelEnv) => {
      const run = (root: string, token = reader) =>
        runCli(["run", "--root", root, "What is the status of order ord-100?"], token, baseUrl, modelEnv);
      const show = (step: string, output: string) =>
        console.log(JSON.stringify({ step, outcome: JSON.parse(output) }));

      const manualRoot = join(project, "manual");
      const manualStart = performance.now();
      const binding = await Bun.file(join(hostRoot, ".mivu", "bindings.json")).text();
      await Bun.write(join(manualRoot, ".mivu", "bindings.json"), binding);
      const manual = await run(manualRoot);
      const manualMs = Math.round(performance.now() - manualStart);
      expect(manual.exitCode).toBe(0);
      show("manual binding call", manual.stdout);

      const generatedStart = performance.now();
      const { response } = await inspectionFixture(project);
      const discovery = await runCli([
        "init", "--root", project, "--openapi", openapi, "--inspection-file", response, "--json",
        "--base-url-env", "MIVU_ORDERS_BASE_URL", "--bearer-token-env", "MIVU_ORDERS_TOKEN",
      ]);
      expect(discovery.exitCode).toBe(0);
      const draft = JSON.parse(discovery.stdout);
      console.log(JSON.stringify({
        step: "proposal",
        candidates: draft.candidates.map(({ operationId, eligible }: { operationId: string; eligible: boolean }) => ({ operationId, eligible })),
        inspection: draft.inspection,
      }));
      const proposal = join(project, "proposal.json");
      await Bun.write(proposal, discovery.stdout);
      const registered = await approve(project, proposal);
      expect(registered.exitCode).toBe(0);
      show("approve", registered.stdout);
      const generated = await run(project);
      const generatedMs = Math.round(performance.now() - generatedStart);
      expect(generated.exitCode).toBe(0);
      expect(JSON.parse(generated.stdout)).toEqual(JSON.parse(manual.stdout));
      show("generated binding call", generated.stdout);

      const hostDenial = { steps: [{ status: "failed", error: "host_denied", httpStatus: 403 }] };
      const roleDenied = await run(project, viewer);
      expect(roleDenied.exitCode).toBe(0);
      expect(JSON.parse(roleDenied.stdout)).toMatchObject(hostDenial);
      show("role denial", roleDenied.stdout);
      const crossWorkspace = await run(project, readerB);
      expect(crossWorkspace.exitCode).toBe(0);
      expect(JSON.parse(crossWorkspace.stdout)).toMatchObject(hostDenial);
      show("cross-workspace denial", crossWorkspace.stdout);

      const repeated = await approve(project, proposal);
      expect(repeated.exitCode).toBe(0);
      expect(JSON.parse(repeated.stdout).status).toBe("unchanged");
      show("repeat apply", repeated.stdout);

      const modified = await Bun.file(openapi).json();
      modified.components.parameters.OrderId.schema.pattern = "^ord-[0-9]+$";
      await Bun.write(openapi, JSON.stringify(modified));
      const stale = await approve(project, proposal);
      expect(stale.exitCode).toBe(1);
      expect(JSON.parse(stale.stderr).error).toBe("stale_proposal");
      show("stale proposal", stale.stderr);

      console.log(JSON.stringify({
        step: "measurement",
        hostStartupMs,
        manual: { elapsedMs: manualMs, hostCodeEdits: 0, bindingFilesSupplied: 1, bindingInputsSupplied: 5, cliCalls: 1 },
        generated: { elapsedMs: generatedMs, hostCodeEdits: 0, bindingFilesSupplied: 0, bindingInputsSupplied: 3, cliCalls: 3 },
        inspection: "scripted evidence file",
        model: "loopback scripted Chat Completions provider",
      }));
    });
  });
}, 30_000);

test("rehearses Phase 1 across workspaces and resumes an approved notification once", async () => {
  await withOpenApi(async (project, openapi) => {
    const started = performance.now();
    expect((await approve(project, await saveProposal(project, openapi))).exitCode).toBe(0);
    await Bun.write(join(project, ".mivu", "skill-policy.json"), Bun.file(join(hostRoot, ".mivu", "skill-policy.json")));
    const env: Record<string, string> = {
      MIVU_DEMO_A_CONTRIBUTOR: "author-a", MIVU_DEMO_A_REVIEWER: "reviewer-a", MIVU_DEMO_B_REVIEWER: "reviewer-b",
      MIVU_FIXTURE_READER_A_TOKEN: reader, MIVU_FIXTURE_READER_B_TOKEN: readerB,
      MIVU_ORDERS_BASE_URL: baseUrl,
    };
    const provider = startScriptedModel(orderAgent);
    const configuration = { ...env, MIVU_MODEL: "phase-one-scripted", MIVU_MODEL_BASE_URL: provider.url };
    const call = async (command: string, args: string[], token = "reviewer-a", workspace = "demo-a") =>
      runCli([command, ...args, "--root", project, "--workspace", workspace], reader, baseUrl,
        { ...configuration, MIVU_SKILLS_TOKEN: token });
    const result = async (command: string, args: string[], token?: string, workspace?: string) => {
      const reply = await call(command, args, token, workspace);
      if (reply.exitCode !== 0) throw new Error(reply.stderr);
      return JSON.parse(reply.stdout);
    };
    const question = "What is the status of order ord-200?";
    const draft = join(project, "draft.md");
    const cases = join(project, "cases.json");
    const source = await Bun.file(join(hostRoot, "order-status-replay.json")).json();
    const propose = async (label: string) => {
      await Bun.write(draft, "For processing orders use " + label + ".");
      const proposal = await result("skill", ["propose", "--skill", "order-status", "--draft", draft,
        "--correction", "Use the workspace wording for processing orders."], "author-a");
      const dataset = structuredClone(source);
      for (const entry of dataset.cases) {
        if (entry.fixtures[0].result?.status === "processing") entry.expect.contains = [label];
      }
      await Bun.write(cases, JSON.stringify(dataset));
      return proposal;
    };
    let studio: ReturnType<typeof Bun.spawn> | undefined;
    try {
      const baseline = await result("run", [question], "author-a");
      expect(baseline).toMatchObject({ skills: [], answer: "Order ord-200 is processing." });
      const first = await propose("awaiting dispatch");
      const failedPromotion = await call("skill", ["promote", first.id]);
      expect(JSON.parse(failedPromotion.stderr).error).toBe("skill_not_approved");
      expect((await result("skill", ["replay", first.id, "--cases", cases])).verdict).toBe("passed");
      const contributorPromotion = await call("skill", ["promote", first.id], "author-a");
      expect(JSON.parse(contributorPromotion.stderr).error).toBe("skill_review_denied");
      expect((await result("skill", ["approve", first.id])).revision).toBe(1);
      expect((await result("skill", ["promote", first.id])).revision).toBe(1);
      const firstRun = await result("run", [question], "author-a");
      expect(firstRun).toMatchObject({ workspace: "demo-a", skills: [{ proposalId: first.id, revision: 1 }],
        answer: "Order ord-200 is awaiting dispatch." });
      const otherRun = await result("run", [question], "reviewer-b", "demo-b");
      expect(otherRun).toMatchObject({ workspace: "demo-b", skills: [], answer: "Order ord-200 is processing." });

      const next = await propose("in fulfillment");
      await result("skill", ["approve", next.id]);
      const untested = await call("skill", ["promote", next.id]);
      expect(JSON.parse(untested.stderr).error).toBe("skill_replay_required");
      expect((await result("skill", ["replay", next.id, "--cases", cases])).verdict).toBe("passed");
      expect((await result("skill", ["promote", next.id])).revision).toBe(2);
      const secondRun = await result("run", [question], "author-a");
      expect(secondRun).toMatchObject({ skills: [{ revision: 2 }], answer: "Order ord-200 is in fulfillment." });
      expect((await result("skill", ["rollback", next.id])).revision).toBe(1);

      await Bun.write(draft, "Label every order as awaiting dispatch.");
      await Bun.write(cases, JSON.stringify(source));
      const bad = await result("skill", ["propose", "--skill", "order-status", "--draft", draft, "--correction", "Try broader wording."], "author-a");
      expect((await result("skill", ["replay", bad.id, "--cases", cases])).verdict).toBe("regressed");
      await result("skill", ["approve", bad.id]);
      expect(JSON.parse((await call("skill", ["promote", bad.id])).stderr).error).toBe("skill_replay_required");
      const pending = await propose("ready to send");
      const schedule = await result("automation", ["propose", "Report order ord-200 every 5 minutes"], "author-a");
      expect(schedule).toMatchObject({ status: "draft", owner: "operator-a", timezone: "UTC", everyMinutes: 5,
        nextDueAt: null, tools: ["getOrderStatus"], approval: "workspace reviewer" });
      expect((await result("automation", ["tick"])).status).toBe("idle");
      expect((await result("automation", ["activate", schedule.id])).status).toBe("active");
      const job = await result("automation", ["tick"]);
      expect(job).toMatchObject({ state: "waiting_approval", notification: "Order ord-200 is awaiting dispatch." });
      const premature = await call("automation", ["deliver", job.id]);
      expect(JSON.parse(premature.stderr).error).toBe("job_delivery_denied");

      studio = Bun.spawn([process.execPath, "run", "--silent", "mivu", "studio", "--root", project, "--port", "0"], {
        cwd: root, stdout: "pipe", stderr: "inherit", env: { ...Bun.env, ...configuration },
      });
      const child = studio;
      let studioUrl = "";
      for await (const chunk of (child.stdout as ReadableStream<Uint8Array>).pipeThrough(new TextDecoderStream())) {
        studioUrl += chunk;
        if (studioUrl.includes("\n")) break;
      }
      const url = JSON.parse(studioUrl).url;
      const page = await fetch(url);
      expect((await page.text())).toContain("Mivu Studio");
      const api = (action: string, id?: string, token = "reviewer-a", workspace = "demo-a") => fetch(url + "api", {
        method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
        body: JSON.stringify({ action, id, workspace }),
      });
      expect((await api("job-approve", job.id, "author-a")).status).toBe(403);
      const view = await (await api("overview")).json();
      expect(view.runs.find((item: { id: string }) => item.id === job.runId))
        .toMatchObject({ steps: [{ tool: "getOrderStatus", status: "completed" }], skills: [{ revision: 1 }] });
      const shown = await (await api("skill-show", first.id)).json();
      // Studio enables Promote only when the latest replay is of this exact draft.
      expect(shown.replays[0]).toMatchObject({ verdict: "passed", proposalId: first.id, baseRevision: shown.baseRevision });
      expect((await (await api("overview", undefined, "reviewer-b", "demo-b")).json()).jobs).toEqual([]);
      expect((await api("skill-show", first.id, "reviewer-b", "demo-b")).status).toBe(404);
      expect((await (await api("skill-approve", pending.id)).json()).status).toBe("approved");
      const contributorStudioPromotion = await api("skill-promote", next.id, "author-a");
      expect(contributorStudioPromotion.status).toBe(403);
      expect((await contributorStudioPromotion.json()).error).toBe("skill_review_denied");
      expect((await (await api("skill-promote", pending.id)).json()).error).toBe("skill_replay_required");
      expect((await (await api("skill-promote", next.id)).json()).revision).toBe(2);
      expect((await (await api("overview")).json()).active).toMatchObject([{ proposalId: next.id, revision: 2 }]);
      expect((await api("skill-rollback", next.id, "author-a")).status).toBe(403);
      expect((await (await api("skill-rollback", next.id)).json())).toMatchObject({ proposalId: first.id, revision: 1 });
      expect((await (await api("overview")).json()).active).toMatchObject([{ proposalId: first.id, revision: 1 }]);
      expect((await (await api("job-approve", job.id)).json()).state).toBe("approved");

      const revoked = await runCli(["automation", "deliver", job.id, "--root", project, "--workspace", "demo-a"], reader, baseUrl,
        { ...configuration, MIVU_SKILLS_TOKEN: "reviewer-a", MIVU_FIXTURE_READER_A_TOKEN: viewer });
      expect(JSON.parse(revoked.stderr)).toMatchObject({ error: "host_denied", status: 403 });
      expect(await Bun.file(join(project, ".mivu", "fixture-notifications.sqlite")).exists()).toBe(false);
      const uncertain = await result("automation", ["deliver", job.id, "--simulate-uncertain"]);
      expect(uncertain).toMatchObject({ state: "uncertain", receipt: null });
      const reconciled = await result("automation", ["reconcile", job.id]);
      expect(reconciled).toMatchObject({ state: "delivered", receipt: job.id });
      expect((await result("automation", ["deliver", job.id])).receipt).toBe(job.id);
      const rejectedSchedule = await result("automation", ["propose", "Report order ord-200 every 10 minutes"]);
      await result("automation", ["activate", rejectedSchedule.id]);
      const rejectedJob = await result("automation", ["tick"]);
      expect((await result("automation", ["reject", rejectedJob.id])).state).toBe("rejected");
      const rejectedDelivery = await call("automation", ["deliver", rejectedJob.id]);
      expect(JSON.parse(rejectedDelivery.stderr).error).toBe("job_delivery_denied");
      const { Database } = await import("bun:sqlite");
      const receipts = new Database(join(project, ".mivu", "fixture-notifications.sqlite"), { readonly: true });
      try {
        expect(receipts.query("SELECT operationId FROM receipts").all()).toEqual([{ operationId: job.id }]);
      } finally { receipts.close(); }
      console.log(JSON.stringify({
        phase: 1, elapsedMs: Math.round(performance.now() - started),
        revisions: [firstRun.skills[0].revision, secondRun.skills[0].revision, 1],
        unseenOrder: firstRun.answer, otherWorkspace: otherRun.answer,
        studioApprovals: 2, job: ["waiting_approval", "approved", "uncertain", "delivered"], notifications: 1,
      }));
    } finally {
      studio?.kill();
      await studio?.exited;
      provider.stop();
    }
  });
}, 60_000);

test("evaluates a promoted skill against the same agent without it on the live host", async () => {
  await withOpenApi(async (project, openapi) => {
    expect((await approve(project, await saveProposal(project, openapi))).exitCode).toBe(0);
    await Bun.write(join(project, ".mivu", "skill-policy.json"), JSON.stringify({
      schemaVersion: 1, workspaces: {
        "demo-a": [
          { id: "operator-a", role: "contributor", tokenEnv: "EVAL_AUTHOR", hostTokenEnv: "MIVU_FIXTURE_READER_A_TOKEN" },
          { id: "reviewer-a", role: "reviewer", tokenEnv: "EVAL_REVIEWER", hostTokenEnv: "MIVU_FIXTURE_READER_A_TOKEN" },
          { id: "viewer-a", role: "contributor", tokenEnv: "EVAL_VIEWER", hostTokenEnv: "MIVU_FIXTURE_VIEWER_A_TOKEN" },
        ],
        "demo-b": [{ id: "reviewer-b", role: "reviewer", tokenEnv: "EVAL_OTHER", hostTokenEnv: "MIVU_FIXTURE_READER_B_TOKEN" }],
      },
    }));
    const provider = startScriptedModel(orderAgent);
    const env: Record<string, string> = {
      EVAL_AUTHOR: "eval-author", EVAL_REVIEWER: "eval-reviewer", EVAL_VIEWER: "eval-viewer", EVAL_OTHER: "eval-other",
      MIVU_FIXTURE_READER_A_TOKEN: reader, MIVU_FIXTURE_VIEWER_A_TOKEN: viewer, MIVU_FIXTURE_READER_B_TOKEN: readerB,
      MIVU_MODEL: "evaluation-scripted", MIVU_MODEL_BASE_URL: provider.url,
    };
    const skill = async (args: string[], token = "eval-reviewer") => {
      const reply = await runCli(["skill", ...args, "--root", project, "--workspace", "demo-a"], reader, baseUrl,
        { ...env, MIVU_SKILLS_TOKEN: token });
      if (reply.exitCode !== 0) throw new Error(reply.stderr);
      return JSON.parse(reply.stdout);
    };
    try {
      const proposal = await skill(["propose", "--skill", "order-status", "--draft", join(hostRoot, "order-status-draft.md"),
        "--correction", "Use awaiting dispatch for processing orders."], "eval-author");
      expect((await skill(["replay", proposal.id, "--cases", join(hostRoot, "order-status-replay.json")])).verdict).toBe("passed");
      await skill(["approve", proposal.id]);
      await skill(["promote", proposal.id]);

      const evaluate = (extra: string[] = []) => {
        const child = Bun.spawn([process.execPath, "src/evaluation-cli.ts", "--root", project, "--workspace", "demo-a",
          "--control-workspace", "demo-b", "--cases", join(hostRoot, "order-status-evaluation.json"),
          "--provider-kind", "scripted", "--input-usd-per-million", "1", "--output-usd-per-million", "5", ...extra], {
          cwd: root, stdout: "pipe", stderr: "pipe",
          env: { ...Bun.env, ...env, MIVU_ORDERS_BASE_URL: baseUrl, MIVU_SKILLS_TOKEN: "eval-author",
            MIVU_EVAL_CONTROL_TOKEN: "eval-other", MIVU_EVAL_DENIED_TOKEN: "eval-viewer" },
        });
        return Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
      };
      const [exit, stdout, stderr] = await evaluate();
      expect(stderr).toBe("");
      expect(exit).toBe(0);
      const report = JSON.parse(stdout);
      expect(report.summary).toMatchObject({
        uniqueCases: 5, pairs: 5, baseline: { passed: 3 }, learned: { passed: 5 },
        improved: [{ caseId: "pending-delivery-wording" }, { caseId: "second-pending-customer-update" }],
        regressed: [], controlWorkspaceIsolated: true, authorizationFailures: [],
      });
      // Each run is one tool call and one answer: 10 runs, 20 requests, 100 input and 20 output tokens each.
      expect(report.summary.learned.usage).toMatchObject({ requests: 10, inputTokens: 1000, outputTokens: 200 });
      const hostDenial = report.cases.find((row: any) => row.identity === "denied");
      expect(hostDenial.learned).toMatchObject({ passed: true, denied: true, steps: [{ httpStatus: 403 }] });

      const [budgetExit, budgetOut, budgetErr] = await evaluate(["--max-usd", "0.001"]);
      const limited = JSON.parse(budgetOut);
      expect(limited.budget).toMatchObject({ maxUsd: 0.001, stopped: true });
      expect(limited.summary.pairs).toBeLessThan(5);
      expect(JSON.parse(budgetErr)).toMatchObject({ warning: "budget_reached" });
      expect(budgetExit).toBe(0);
    } finally {
      provider.stop();
    }
  });
}, 60_000);
