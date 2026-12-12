import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentMessages, runAgentLoop } from "../src/agent-loop";
import { openModel, type ModelUsage } from "../src/model";

let scratch: string;
let executable: string;

beforeAll(async () => {
  scratch = await mkdtemp(join(tmpdir(), "mivu-cli-model-"));
  executable = join(scratch, process.platform === "win32" ? "fake-cli.exe" : "fake-cli");
  const build = Bun.spawnSync([process.execPath, "build", "--compile", join(import.meta.dir, "fake-model-cli.ts"), "--outfile", executable]);
  if (!build.success) throw new Error(build.stderr.toString());
}, 60_000);

afterAll(async () => {
  await rm(scratch, { recursive: true, force: true });
});

const tools = [{ type: "function" as const, function: {
  name: "getOrderStatus",
  parameters: { type: "object", properties: { workspaceId: { type: "string" }, orderId: { type: "string" } },
    required: ["workspaceId", "orderId"], additionalProperties: false },
} }];

test.each(["claude-code", "codex"] as const)("runs the agent loop through the %s CLI without exposing credentials", async (provider) => {
  const log = join(scratch, provider + ".log");
  const saved = { ...Bun.env };
  Object.assign(Bun.env, {
    MIVU_MODEL_PROVIDER: provider, MIVU_MODEL: "small-model", FAKE_CLI_LOG: log,
    MIVU_CLAUDE_EXECUTABLE: executable, MIVU_CODEX_EXECUTABLE: executable,
    MIVU_ORDERS_TOKEN: "host-secret", GITEA_TOKEN_ALICE: "gitea-secret", MIVU_SKILLS_TOKEN: "workspace-secret",
  });
  try {
    const usages: (ModelUsage | null)[] = [];
    const dispatched: string[] = [];
    const model = openModel((usage) => usages.push(usage));
    expect(model.model).toBe(provider + ":small-model");
    const outcome = await runAgentLoop({
      model, tools, workspace: "demo-a",
      messages: agentMessages("What is the status of order ord-208?", { workspace: "demo-a" }),
      dispatch: async (_name, args) => {
        dispatched.push(args.get("orderId")!);
        return { orderId: args.get("orderId"), status: "processing" };
      },
    });
    expect(outcome).toMatchObject({ status: "completed", answer: "Order ord-208 is processing.",
      steps: [{ tool: "getOrderStatus", args: { workspaceId: "demo-a", orderId: "ord-208" }, status: "completed" }] });
    expect(dispatched).toEqual(["ord-208"]);
    expect(usages).toEqual(provider === "claude-code"
      ? [{ inputTokens: 305, outputTokens: 40, costUsd: 0.002 }, { inputTokens: 305, outputTokens: 40, costUsd: 0.002 }]
      : [{ inputTokens: 300, outputTokens: 30 }, { inputTokens: 300, outputTokens: 30 }]);

    const calls = (await Bun.file(log).text()).trim().split("\n").map((line) => JSON.parse(line));
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call.env).not.toContain("MIVU_ORDERS_TOKEN");
      expect(call.env).not.toContain("GITEA_TOKEN_ALICE");
      expect(call.env).not.toContain("MIVU_SKILLS_TOKEN");
      expect(JSON.stringify(call)).not.toMatch(/host-secret|gitea-secret|workspace-secret/);
      expect(call.args).toEqual(expect.arrayContaining(["--model", "small-model"]));
      if (provider === "claude-code") {
        expect(call.args).toEqual(expect.arrayContaining(["-p", "--tools", "", "--no-session-persistence", "--json-schema"]));
      } else {
        expect(call.args).toEqual(expect.arrayContaining(["exec", "--sandbox", "read-only", "--ephemeral", "--output-schema"]));
      }
    }
    expect(calls[1].input).toContain("Result of call cli-1-0:");
    expect(calls[1].input).toContain('"status":"processing"');
  } finally {
    for (const key of Object.keys(Bun.env)) if (!(key in saved)) delete Bun.env[key];
    Object.assign(Bun.env, saved);
  }
}, 30_000);

test.each(["claude-code", "codex"] as const)("reports why the %s CLI could not answer", async (provider) => {
  const saved = { ...Bun.env };
  Object.assign(Bun.env, {
    MIVU_MODEL_PROVIDER: provider, MIVU_CLAUDE_EXECUTABLE: executable, MIVU_CODEX_EXECUTABLE: executable,
    FAKE_CLI_FAIL: "You've hit your usage limit. Try again at 1:06 PM.",
  });
  try {
    const outcome = await runAgentLoop({
      model: openModel(), tools, workspace: "demo-a",
      messages: agentMessages("What is the status of order ord-208?", { workspace: "demo-a" }),
      dispatch: async () => { throw new Error("no tool call expected"); },
    });
    expect(outcome).toEqual({ status: "failed", error: "model_error", steps: [],
      message: "You've hit your usage limit. Try again at 1:06 PM." });
  } finally {
    for (const key of Object.keys(Bun.env)) if (!(key in saved)) delete Bun.env[key];
    Object.assign(Bun.env, saved);
  }
}, 30_000);
