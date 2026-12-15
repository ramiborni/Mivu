import { afterAll, beforeAll, expect, test } from "bun:test";
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withStore } from "../src/store";
import { proposeAction } from "../src/pending-actions";
import { orderAgent, startScriptedModel } from "./scripted-model";
import { launchServer, project, runJson } from "./runtime-harness";

/**
 * Every client SDK ships a conformance program that reads its inputs from MIVU_SDK_* variables,
 * exercises the client against a live Mivu server, and prints one JSON report. See sdk/README.md.
 * A language is skipped when its toolchain is missing, unless MIVU_SDK_REQUIRE names it (or is "all").
 */
type Sdk = { name: string; tools: string[]; steps: (sdk: string) => { cwd: string; args: string[] }[] };

const exe = process.platform === "win32" ? ".exe" : "";
const sdks: Sdk[] = [
  { name: "typescript", tools: [], steps: (dir) => [{ cwd: project, args: [process.execPath, join(dir, "conformance.ts")] }] },
  { name: "python", tools: [Bun.env.MIVU_TEST_PYTHON ?? "python"],
    steps: (dir) => [{ cwd: dir, args: [Bun.env.MIVU_TEST_PYTHON ?? "python", "conformance.py"] }] },
  { name: "go", tools: ["go"], steps: (dir) => [{ cwd: dir, args: ["go", "run", "./cmd/conformance"] }] },
  { name: "rust", tools: ["cargo"], steps: (dir) => [{ cwd: dir, args: ["cargo", "run", "--quiet", "--example", "conformance"] }] },
  { name: "csharp", tools: ["dotnet"],
    steps: (dir) => [{ cwd: dir, args: ["dotnet", "run", "--project", "Conformance", "--nologo", "--verbosity", "quiet"] }] },
  { name: "java", tools: ["javac", "java"], steps: (dir) => [
    { cwd: dir, args: ["javac", "-d", "build", "src/main/java/dev/mivu/MivuClient.java", "src/main/java/dev/mivu/MivuClientException.java",
      "src/main/java/dev/mivu/Json.java", "conformance/Conformance.java"] },
    { cwd: dir, args: ["java", "-cp", "build", "Conformance"] },
  ] },
  { name: "php", tools: ["php"], steps: (dir) => [{ cwd: dir, args: ["php", "conformance.php"] }] },
  { name: "ruby", tools: ["ruby"], steps: (dir) => [{ cwd: dir, args: ["ruby", "-Ilib", "conformance.rb"] }] },
  { name: "cpp", tools: ["cmake", "curl-config"], steps: (dir) => [
    { cwd: dir, args: ["cmake", "-S", ".", "-B", "build", "-DCMAKE_BUILD_TYPE=Release"] },
    { cwd: dir, args: ["cmake", "--build", "build", "--config", "Release"] },
    { cwd: dir, args: [join(dir, "build", process.platform === "win32" ? "Release/mivu_conformance" + exe : "mivu_conformance")] },
  ] },
];

async function build(args: string[], cwd: string) {
  const child = Bun.spawn(args, { cwd, env, stdout: "pipe", stderr: "pipe" });
  const [exit, output, diagnostics] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
  if (exit !== 0) throw new Error(args.join(" ") + " failed (" + exit + "): " + output + diagnostics);
}

const required = new Set((Bun.env.MIVU_SDK_REQUIRE ?? "").split(",").map((name) => name.trim()).filter(Boolean));
const token = "sdk-workspace-a-contributor";
let root = "";
let env: Record<string, string | undefined> = {};
let stop = async () => {};

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "mivu-sdk-"));
  const host = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(request) {
      if (request.headers.get("Authorization") !== "Bearer sdk-host-a") return new Response(null, { status: 403 });
      if (request.method === "POST" && new URL(request.url).pathname === "/workspaces/demo-a/orders/ord-100/notes") {
        return Response.json({ noteId: "note-1" }, { status: 201 });
      }
      if (new URL(request.url).pathname !== "/workspaces/demo-a/orders/ord-100") return new Response(null, { status: 404 });
      return Response.json({ orderId: "ord-100", status: "shipped" });
    },
  });
  const model = startScriptedModel(orderAgent);
  const configDir = join(root, ".mivu");
  await mkdir(configDir);
  await cp(join(project, "examples", "orders", ".mivu", "skill-policy.json"), join(configDir, "skill-policy.json"));
  const bindings = await Bun.file(join(project, "examples", "orders", ".mivu", "bindings.json")).json();
  const noteCreate = { method: "POST", path: "/workspaces/{workspaceId}/orders/{orderId}/notes", baseUrlEnv: "MIVU_ORDERS_BASE_URL",
    bearerTokenEnv: "MIVU_ORDERS_TOKEN", query: [], risk: "medium", reviewerRequired: false,
    body: { type: "object", required: ["text"], additionalProperties: false, properties: { text: { type: "string" } } } };
  const sha = "d".repeat(64);
  await Bun.write(join(configDir, "bindings.json"), JSON.stringify({ ...bindings, writes: { noteCreate }, contractSync: { revision: "r1", approvals: {
    noteCreate: { source: { path: "openapi.json", sha256: sha }, binding: noteCreate, inputs: [],
      auth: { fingerprint: sha, schemes: ["Bearer"], mappedBearer: null },
      write: { suggestedRisk: "medium", riskSource: "method", risk: "medium", reviewerRequired: false } },
  } } }));
  await Bun.write(join(configDir, "runtime-policy.json"), JSON.stringify({
    schemaVersion: 1, workspaces: { "demo-a": { tools: ["getOrderStatus"] } },
  }));
  const serverEnv = {
    ...Bun.env,
    MIVU_DEMO_A_CONTRIBUTOR: token,
    MIVU_DEMO_A_REVIEWER: "sdk-workspace-a-reviewer",
    MIVU_DEMO_B_REVIEWER: "sdk-workspace-b-reviewer",
    MIVU_FIXTURE_READER_A_TOKEN: "sdk-host-a",
    MIVU_FIXTURE_READER_B_TOKEN: "sdk-host-b",
    MIVU_ORDERS_BASE_URL: host.url.origin,
    MIVU_MODEL_BASE_URL: model.url,
    MIVU_MODEL: "sdk-scripted",
    MIVU_MODEL_API_KEY: "",
  };
  const server = await launchServer(root, serverEnv);
  stop = async () => { await server.close(); host.stop(true); model.stop(); };
  env = {
    ...Bun.env,
    MIVU_SDK_ORIGIN: server.url,
    MIVU_SDK_TOKEN: token,
    MIVU_SDK_WORKSPACE: "demo-a",
    MIVU_SDK_OTHER_WORKSPACE: "demo-b",
    MIVU_SDK_TOOL: "getOrderStatus",
    MIVU_SDK_ARGS: JSON.stringify({ workspaceId: "demo-a", orderId: "ord-100" }),
    MIVU_SDK_REVIEWER_TOKEN: "sdk-workspace-a-reviewer",
    MIVU_SDK_QUESTION: "What is the status of order ord-100?",
    PYTHONPATH: join(project, "sdk", "python"),
    PYTHONDONTWRITEBYTECODE: "1",
    DOTNET_CLI_TELEMETRY_OPTOUT: "1",
    DOTNET_NOLOGO: "1",
  };
}, 30_000);

/** Seeds three fresh actions for one client: one to approve, one to reject, and one left uncertain to reconcile. */
async function seedActions() {
  const requester = { id: "operator-a", role: "contributor" as const, hostTokenEnv: "MIVU_FIXTURE_READER_A_TOKEN" };
  const propose = async () => (await proposeAction(root, "demo-a", requester, "sdk-run", "noteCreate",
    { workspaceId: "demo-a", orderId: "ord-100", body: { text: "Customer called." } })).id;
  const [approve, reject, uncertain] = [await propose(), await propose(), await propose()];
  await withStore(root, async ({ actions }) => {
    const { createdAt } = (await actions.get("demo-a", uncertain))!;
    await actions.update("demo-a", uncertain, { state: "pending" }, { state: "uncertain", decidedBy: "operator-a", decidedAt: createdAt });
  });
  return { MIVU_SDK_APPROVE_ACTION: approve, MIVU_SDK_REJECT_ACTION: reject, MIVU_SDK_UNCERTAIN_ACTION: uncertain };
}

afterAll(async () => {
  await stop();
  await rm(root, { recursive: true, force: true });
});

for (const sdk of sdks) {
  const available = sdk.tools.every((tool) => Bun.which(tool));
  const mustRun = required.has(sdk.name) || required.has("all");
  test.skipIf(!available && !mustRun)(`${sdk.name} client conforms to protocol v1`, async () => {
    const dir = join(project, "sdk", sdk.name);
    const steps = sdk.steps(dir);
    for (const step of steps.slice(0, -1)) await build(step.args, step.cwd);
    const last = steps.at(-1)!;
    const seeded = { ...await seedActions(), MIVU_SDK_DESTINATION: "sdk-" + sdk.name };
    const report = await runJson(last.args, { ...env, ...seeded }, last.cwd);
    expect(report.health).toEqual({ status: "ok", version: 1 });
    expect(report.capabilities).toMatchObject({ version: 1, automation: true, actions: true, corrections: true, skillDrafting: true,
      skillHighlights: true, automationWrites: true, automationLimits: true, destinations: true, automationRunNow: true, memory: true, autoDrafting: true });
    expect(report.capabilities.modes).toEqual(expect.arrayContaining(["workflow", "native"]));
    expect(report.rejected).toEqual({ origin: true, token: true, workspace: true });
    expect(report.denied).toEqual({ status: 403, code: "skill_access_denied" });
    expect(report.invalid).toEqual({ status: 400, code: "invalid_automation" });
    expect(report.workflow).toMatchObject({
      workspace: "demo-a", mode: "workflow", status: "completed", tool: "getOrderStatus",
      result: { orderId: "ord-100", status: "shipped" },
    });
    expect(report.native).toMatchObject({
      workspace: "demo-a", mode: "native", status: "completed", answer: "Order ord-100 is shipped.",
    });
    expect(report.runs).toEqual(expect.arrayContaining([report.workflow.id, report.native.id]));
    expect(Array.isArray(report.automations)).toBe(true);
    const { MIVU_SDK_APPROVE_ACTION: approve, MIVU_SDK_REJECT_ACTION: reject, MIVU_SDK_UNCERTAIN_ACTION: uncertain } = seeded;
    expect(report.actions.pending).toEqual(expect.arrayContaining([approve, reject]));
    expect(report.actions.pending).not.toContain(uncertain);
    expect(report.actions.shown).toMatchObject({ id: approve, state: "pending", method: "POST", requestedBy: "operator-a" });
    expect(report.actions.approved).toMatchObject({ id: approve, state: "done", decidedBy: "operator-a", note: "Approved by the SDK.",
      receipt: { status: 201, response: { noteId: "note-1" } } });
    expect(report.actions.rejected).toMatchObject({ id: reject, state: "rejected", decidedBy: "operator-a", note: "Mention the caller." });
    expect(report.actions.conflict).toEqual({ status: 409, code: "pending_action_not_pending" });
    // The judge flag reaches the server: without a reason it is refused before the action's state is checked.
    expect(report.actions.judged).toEqual({ status: 400, code: "invalid_correction" });
    expect(report.actions.reconciled).toMatchObject({ id: uncertain, state: "done", reconciliation: { outcome: "done", by: "reviewer-a" } });
    const { learning, automation, destinations } = report;
    expect(learning.corrected).toMatchObject({ runId: report.workflow.id, author: "operator-a", correction: "Mention the carrier." });
    expect(learning.corrected).not.toHaveProperty("draft");
    expect(learning.corrections).toEqual(expect.arrayContaining([learning.corrected.id]));
    expect(learning.shown).toEqual(learning.corrected);
    expect(learning.drafts).toEqual([]);
    expect(learning.rejection).toMatchObject({ actionId: reject, correction: "Mention the caller.",
      suggestedBody: { text: "Customer called about ord-100." }, draftRequested: false });
    expect(learning.suggest).toEqual({ status: 409, code: "draft_not_requested" });
    expect(learning.draft).toEqual({ status: 409, code: "draft_not_requested" });
    expect(Array.isArray(learning.health)).toBe(true);
    expect(learning.highlight).toEqual({ status: 404, code: "skill_proposal_not_found" });
    // with reaches the server: the rejection's correction was never marked for drafting, so drafting it with another is refused.
    expect(learning.draftWith).toEqual({ status: 409, code: "draft_not_requested" });
    const name = seeded.MIVU_SDK_DESTINATION;
    expect(destinations.added).toMatchObject({ name, url: "https://hooks.example.com/mivu", events: ["notification.approved", "action.waiting", "skill.drafted"] });
    expect(typeof destinations.added.secret).toBe("string");
    expect(destinations.exists).toEqual({ status: 409, code: "destination_exists" });
    expect(destinations.listed).toContain(name);
    expect(destinations.rotated).toMatchObject({ name });
    expect(destinations.rotated.secret).not.toBe(destinations.added.secret);
    expect(destinations.removed).toEqual({ name, removed: true });
    expect(automation.proposed).toMatchObject({ status: "draft", writes: ["noteCreate"] });
    expect(automation.routed).toMatchObject({ automationId: automation.proposed.id, proposed: name });
    expect(automation.allowed).toMatchObject({ id: automation.proposed.id, status: "draft", writes: ["noteCreate"] });
    expect(automation.activated).toMatchObject({ id: automation.proposed.id, status: "active", destination: name });
    expect(automation.notPaused).toEqual({ status: 409, code: "automation_not_paused" });
    expect(automation.notActive).toEqual({ status: 409, code: "automation_not_active" });
    expect(automation.ran).toMatchObject({ automationId: automation.proposed.id });
    expect(automation.listed).toMatchObject({ id: automation.proposed.id, writes: ["noteCreate"], destination: name });
    expect(automation.listed).toHaveProperty("nextRunAt");
    const { memory, drafting } = report;
    expect(memory.added).toMatchObject({ scope: "user", userId: "operator-a", state: "confirmed", createdBy: "operator-a", source: { kind: "person" },
      text: "Prefers updates by email (" + name + ")." });
    expect(memory.listed).toContain(memory.added.id);
    expect(memory.edited).toMatchObject({ id: memory.added.id, state: "confirmed", text: "Prefers updates by email in English (" + name + ")." });
    expect(memory.history).toMatchObject({ id: memory.added.id, text: memory.edited.text });
    expect(memory.history.history.map((event: { event: string }) => event.event)).toEqual(["added", "confirmed", "edited"]);
    expect(memory.notProposed).toEqual({ status: 409, code: "fact_not_proposed" });
    expect(memory.highlight).toEqual({ status: 404, code: "highlight_not_found" });
    expect(memory.denied).toEqual({ status: 403, code: "fact_denied" });
    expect(memory.missing).toEqual({ status: 404, code: "fact_not_found" });
    expect(memory.proposed).toMatchObject({ scope: "workspace", userId: null, state: "proposed" });
    expect(memory.confirmed).toMatchObject({ id: memory.proposed.id, state: "confirmed" });
    expect(memory.removed).toMatchObject({ id: memory.proposed.id, state: "removed" });
    expect(memory.rejected).toMatchObject({ scope: "workspace", state: "rejected" });
    expect(memory.fromCorrection.correction).toMatchObject({ id: learning.corrected.id, factId: memory.fromCorrection.fact.id });
    expect(memory.fromCorrection.fact).toMatchObject({ scope: "user", userId: "operator-a", state: "proposed",
      source: { kind: "correction", correctionId: learning.corrected.id } });
    expect(memory.erased.userId).toBe("operator-a");
    expect(memory.erased.erased).toEqual(expect.arrayContaining([memory.added.id, memory.fromCorrection.fact.id]));
    expect(Number.isInteger(drafting.threshold)).toBe(true);
    expect(drafting.set).toEqual({ threshold: drafting.threshold, updatedBy: "reviewer-a" });
    expect(drafting.refused).toEqual({ status: 403, code: "skill_review_denied" });
    expect(Array.isArray(drafting.jobs)).toBe(true);
  }, 600_000);
}
