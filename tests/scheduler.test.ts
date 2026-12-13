import { expect, test } from "bun:test";
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { manualClock, useClock } from "../src/clock";
import { automationAction } from "../src/automation";
import { startRuntimeServer } from "../src/server";
import { project, withEnv } from "./runtime-harness";
import { orderAgent, startScriptedModel } from "./scripted-model";

const workspace = "demo-a";
const reviewer = { id: "reviewer-a", role: "reviewer" as const, hostTokenEnv: "MIVU_FIXTURE_READER_A_TOKEN" };
const operator = { id: "operator-a", role: "contributor" as const, hostTokenEnv: "MIVU_FIXTURE_READER_A_TOKEN" };
const start = Date.UTC(2026, 11, 13, 9, 0, 0);

async function until(check: () => boolean | Promise<boolean>, ms = 10_000) {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await Bun.sleep(10);
  }
}

async function withProject(check: (root: string, model: ReturnType<typeof startScriptedModel>) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "mivu-scheduler-"));
  const host = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ orderId: "ord-100", status: "shipped" }) });
  const model = startScriptedModel(orderAgent);
  const restore = useClock(manualClock(start));
  try {
    const state = join(root, ".mivu");
    await mkdir(state);
    for (const name of ["bindings.json", "skill-policy.json"]) await cp(join(project, "examples", "orders", ".mivu", name), join(state, name));
    await Bun.write(join(state, "runtime-policy.json"), JSON.stringify({ schemaVersion: 1, workspaces: { [workspace]: { tools: ["getOrderStatus"] } } }));
    await withEnv({
      MIVU_FIXTURE_READER_A_TOKEN: "host-a", MIVU_DEMO_A_REVIEWER: "reviewer-token", MIVU_DEMO_A_CONTRIBUTOR: "operator-token", MIVU_ORDERS_BASE_URL: host.url.origin,
      MIVU_MODEL_BASE_URL: model.url, MIVU_MODEL: "scheduler-scripted", MIVU_MODEL_API_KEY: "",
    }, () => check(root, model));
  } finally {
    restore();
    model.stop();
    await host.stop(true);
    await rm(root, { recursive: true, force: true });
  }
}

type Job = { automationId: string; dueAt: number; state: string };
const jobs = async (root: string) => await automationAction(root, workspace, reviewer, "jobs") as Job[];

test("two runtimes run each due schedule once, skip drafts, show the next run, and stop cleanly", async () => {
  await withProject(async (root, model) => {
    const clockNow = manualClock(start);
    const restore = useClock(clockNow);
    const first = startRuntimeServer(root, 0, { schedulerIntervalMs: 5 });
    const second = startRuntimeServer(root, 0, { schedulerIntervalMs: 5 });
    try {
      const active = await automationAction(root, workspace, operator, "propose", "Report order ord-100 every 10 minutes") as { id: string };
      const draft = await automationAction(root, workspace, operator, "propose", "Report order ord-100 every 5 minutes") as { id: string };
      await automationAction(root, workspace, reviewer, "activate", active.id);
      // Wait for the job to finish: advancing past its lease while it runs would let the other runtime recover it.
      await until(async () => (await jobs(root)).some((job) => job.state !== "running"));
      clockNow.advance(10 * 60_000);
      await until(async () => (await jobs(root)).filter((job) => job.state !== "running").length === 2);
      await Bun.sleep(100);
      const all = await jobs(root);
      expect(all).toHaveLength(2);
      const runs = (await automationAction(root, workspace, reviewer, "jobs") as { runId: string | null }[]).map((job) => job.runId);
      expect(new Set(runs).size).toBe(2);
      const requestsBefore = model.requests.length;
      await Bun.sleep(100);
      expect(model.requests.length).toBe(requestsBefore);
      expect(all.every((job) => job.automationId === active.id)).toBe(true);
      expect(new Set(all.map((job) => job.dueAt))).toEqual(new Set([start, start + 10 * 60_000]));
      const list = await automationAction(root, workspace, operator, "list") as { id: string; nextRunAt: string | null }[];
      expect(list.find((item) => item.id === active.id)?.nextRunAt).toBe(new Date(start + 20 * 60_000).toISOString());
      expect(list.find((item) => item.id === draft.id)?.nextRunAt).toBeNull();
      const response = await fetch(new URL(`/v1/workspaces/${workspace}/automation`, first.url), {
        method: "POST", headers: { Authorization: "Bearer reviewer-token", "Content-Type": "application/json" },
        body: JSON.stringify({ action: "list" }),
      });
      expect((await response.json() as { id: string; nextRunAt: string }[]).find((item) => item.id === active.id)?.nextRunAt)
        .toBe(new Date(start + 20 * 60_000).toISOString());
    } finally {
      await first.stop(true);
      await second.stop(true);
    }
    clockNow.advance(10 * 60_000);
    await Bun.sleep(100);
    expect(await jobs(root)).toHaveLength(2);
    restore();
  });
}, 30_000);
