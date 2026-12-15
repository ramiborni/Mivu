import { expect, test } from "bun:test";
import { withStore } from "../src/store";
import { cp, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MivuClient, MivuClientError } from "../sdk/typescript/client";
import { orderAgent, startScriptedModel } from "./scripted-model";
import { launchServer, project, runJson } from "./runtime-harness";

const contributorToken = "compat-workspace-a-contributor";
const reviewerToken = "compat-workspace-a-reviewer";
const workspace = "demo-a";
const launch = launchServer;
const command = (args: string[], env: Record<string, string | undefined>) => runJson(args, env);

test("TypeScript and Python clients run the same workflow and separate workers recover one approved action", async () => {
  const root = await mkdtemp(join(tmpdir(), "mivu-service-"));
  const host = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(request) {
      if (request.headers.get("Authorization") !== "Bearer compat-host-a") return new Response(null, { status: 403 });
      if (new URL(request.url).pathname !== "/workspaces/demo-a/orders/ord-100") return new Response(null, { status: 404 });
      return Response.json({ orderId: "ord-100", status: "shipped" });
    },
  });
  const model = startScriptedModel(orderAgent);
  let service: Awaited<ReturnType<typeof launch>> | undefined;
  try {
    const configDir = join(root, ".mivu");
    const fixture = join(project, "examples", "orders", ".mivu");
    await mkdir(configDir);
    for (const name of ["bindings.json", "skill-policy.json"]) {
      await cp(join(fixture, name), join(configDir, name));
    }
    await Bun.write(join(configDir, "runtime-policy.json"), JSON.stringify({
      schemaVersion: 1, workspaces: { [workspace]: { tools: ["getOrderStatus"] } },
    }));
    const env = {
      ...Bun.env,
      MIVU_DEMO_A_CONTRIBUTOR: contributorToken,
      MIVU_DEMO_A_REVIEWER: reviewerToken,
      MIVU_DEMO_B_REVIEWER: "compat-workspace-b-reviewer",
      MIVU_FIXTURE_READER_A_TOKEN: "compat-host-a",
      MIVU_FIXTURE_READER_B_TOKEN: "compat-host-b",
      MIVU_ORDERS_BASE_URL: host.url.origin,
      MIVU_MODEL_BASE_URL: model.url,
      MIVU_MODEL: "compat-scripted",
      MIVU_MODEL_API_KEY: "",
      MIVU_SKILLS_TOKEN: reviewerToken,
      PYTHONPATH: join(project, "sdk", "python"),
      PYTHONDONTWRITEBYTECODE: "1",
    };
    const worker = (action: string, ...args: string[]) => command([
      ...(Bun.env.MIVU_TEST_WORKER_BINARY ? [Bun.env.MIVU_TEST_WORKER_BINARY] : [process.execPath, "src/cli.ts"]),
      "automation", action, "--root", root, "--workspace", workspace, ...args,
    ], env);

    service = await launch(root, env);
    const contributor = new MivuClient(service.url, contributorToken);
    const reviewer = new MivuClient(service.url, reviewerToken);
    expect(await contributor.health()).toEqual({ status: "ok", version: 1 });
    const workflow = { mode: "workflow", tool: "getOrderStatus", args: { workspaceId: workspace, orderId: "ord-100" } } as const;
    const tsRun = await contributor.run(workspace, workflow);
    expect(tsRun).toMatchObject({ status: "completed", result: { orderId: "ord-100", status: "shipped" } });
    const pyRun = await command([Bun.env.MIVU_TEST_PYTHON ?? "python", "-c", [
      "import json, os",
      "from mivu import MivuClient, MivuClientError",
      "client = MivuClient(os.environ['MIVU_COMPAT_SERVICE'], os.environ['MIVU_DEMO_A_CONTRIBUTOR'])",
      "try:",
      "    client.runs('demo-b')",
      "except MivuClientError as exc:",
      "    assert exc.status == 403 and exc.code == 'skill_access_denied'",
      "else:",
      "    raise AssertionError('cross-workspace request unexpectedly succeeded')",
      "print(json.dumps(client.run('demo-a', json.loads(os.environ['MIVU_COMPAT_WORKFLOW']))))",
    ].join("\n")], { ...env, MIVU_COMPAT_SERVICE: service.url, MIVU_COMPAT_WORKFLOW: JSON.stringify(workflow) });
    expect(pyRun).toMatchObject({ status: "completed", result: tsRun.result });
    expect(pyRun.id).not.toBe(tsRun.id);
    expect(model.requests).toHaveLength(0);
    await expect(contributor.runs("demo-b")).rejects.toMatchObject<MivuClientError>({ status: 403, code: "skill_access_denied" });

    const schedule = await contributor.automation(workspace, { action: "propose", input: "Report order ord-100 every 60 minutes." }) as { id: string };
    await reviewer.automation(workspace, { action: "activate", input: schedule.id });
    // Set up a running job as if a worker died after it claimed the schedule. Expiry avoids using a wall-clock sleep.
    await withStore(root, async ({ automations }) => {
      await automations.insertJob({ id: "abandoned-job", workspace, automationId: schedule.id, dueAt: 1, state: "running", leaseId: "dead-worker",
        leaseUntil: 1, runId: null, notification: null, decidedBy: null, decidedAt: null, receipt: null, actionIds: [], refusals: [] });
      await automations.updateSchedule(workspace, schedule.id, "active", { nextDueAt: Date.now() + 60 * 60_000 });
    });

    const ticks = await Promise.all([worker("tick"), worker("tick")]);
    expect(ticks.filter((result) => result.status === "idle")).toHaveLength(1);
    expect(ticks.filter((result) => result.state === "waiting_approval")).toHaveLength(1);
    expect(model.requests).toHaveLength(2);
    await expect(contributor.automation(workspace, { action: "approve", input: "abandoned-job" })).rejects
      .toMatchObject({ status: 403, code: "skill_review_denied" });
    await service.close();
    service = await launch(root, env);
    const resumed = new MivuClient(service.url, reviewerToken);
    expect(await resumed.automation(workspace, { action: "jobs" })).toEqual([
      expect.objectContaining({ id: "abandoned-job", state: "waiting_approval" }),
    ]);
    expect((await resumed.runs(workspace)).map((run) => run.id)).toEqual(expect.arrayContaining([tsRun.id, pyRun.id]));

    await resumed.automation(workspace, { action: "approve", input: "abandoned-job" });
    const uncertain = await worker("deliver", "abandoned-job", "--simulate-uncertain");
    expect(uncertain).toMatchObject({ state: "uncertain" });
    const delivered = await resumed.automation(workspace, { action: "reconcile", input: "abandoned-job" });
    expect(delivered).toMatchObject({ state: "delivered", receipt: "abandoned-job" });
    expect(await worker("deliver", "abandoned-job")).toMatchObject({ state: "delivered", receipt: "abandoned-job" });
    const job = (await resumed.automation(workspace, { action: "jobs" }) as { id: string; notification: string }[])[0];
    expect(await withStore(root, ({ automations }) => automations.fixtureReceipt(workspace, "abandoned-job"))).toBe(job.notification);
    expect(await readFile(join(configDir, "runtime-policy.json"), "utf8")).not.toContain(contributorToken);
  } finally {
    await service?.close();
    host.stop(true);
    model.stop();
    await rm(root, { recursive: true, force: true });
  }
}, 25_000);
