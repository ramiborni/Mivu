import { afterAll, beforeAll, expect, test } from "bun:test";
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
      if (new URL(request.url).pathname !== "/workspaces/demo-a/orders/ord-100") return new Response(null, { status: 404 });
      return Response.json({ orderId: "ord-100", status: "shipped" });
    },
  });
  const model = startScriptedModel(orderAgent);
  const configDir = join(root, ".mivu");
  await mkdir(configDir);
  for (const name of ["bindings.json", "skill-policy.json"]) {
    await cp(join(project, "examples", "orders", ".mivu", name), join(configDir, name));
  }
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
    MIVU_SDK_QUESTION: "What is the status of order ord-100?",
    PYTHONPATH: join(project, "sdk", "python"),
    PYTHONDONTWRITEBYTECODE: "1",
    DOTNET_CLI_TELEMETRY_OPTOUT: "1",
    DOTNET_NOLOGO: "1",
  };
}, 30_000);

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
    const report = await runJson(last.args, env, last.cwd);
    expect(report.health).toEqual({ status: "ok", version: 1 });
    expect(report.capabilities).toMatchObject({ version: 1, automation: true });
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
  }, 600_000);
}
