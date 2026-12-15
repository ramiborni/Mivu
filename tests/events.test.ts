import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { destinationAction } from "../src/destinations";
import { onEvent, retryExportedEvents, settleEvents, type MivuEvent } from "../src/events";
import { addFact, eraseUserFacts } from "../src/memory";
import { listRunsPage, saveRun } from "../src/operations";
import { collections, records } from "../src/records";
import { openSkillStore } from "../src/skill-store";
import { manualClock, useClock } from "../src/clock";
import { project, withEnv } from "./runtime-harness";
import { startRuntimeServer } from "../src/server";
import { startWebhookReceiver } from "./webhook-receiver";

const lead = { id: "lead-a", role: "reviewer" as const };
const dev = { id: "dev-a", role: "contributor" as const };

async function withRoot(run: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "mivu-events-"));
  try { await run(root); } finally { await settleEvents(); await rm(root, { recursive: true, force: true }); }
}

test("library listeners get every exported change: runs, facts, skill decisions and erasure", async () => {
  await withRoot(async (root) => {
    const seen: MivuEvent[] = [];
    const stop = onEvent((event) => { seen.push(event); });
    const failing = onEvent(() => { throw new Error("a broken listener never fails the change"); });
    try {
      await saveRun(root, "team-a", { id: "run-1", actor: "dev-a", question: "Hi", status: "completed", answer: "Hello.", steps: [] });
      const fact = await addFact({ root, workspace: "team-a", actor: dev }, { scope: "user", text: "I work on the mobile app." });
      const skills = openSkillStore(root, "team-a");
      const proposal = await skills.propose("triage", "# triage\nLabel new issues.", "Seed.", "lead-a");
      await skills.decide(proposal.id, "approved", "lead-a", null);
      await skills.decide(proposal.id, "approved", "lead-a", null); // no change, no event
      await eraseUserFacts({ root, workspace: "team-a", actor: dev }, "dev-a");
    } finally { stop(); failing(); }
    expect(seen.map((event) => [event.event, event.subject])).toEqual([
      ["run.recorded", "run-1"], ["fact.changed", expect.any(String)], ["skill.decided", expect.any(String)],
      ["skill.decided", expect.any(String)], ["fact.changed", expect.any(String)]]);
    expect(seen[0].data.run).toMatchObject({ id: "run-1", answer: "Hello." });
    expect(seen[2].data).toMatchObject({ decision: "proposed" });
    expect(seen[3].data).toMatchObject({ decision: "approved", proposal: { revision: 1 } });
    // Erasure exports only the ID, never the text.
    expect(seen[4].data).toEqual({ fact: { id: seen[1].subject, scope: "user", userId: "dev-a", state: "erased" } });
    expect(new Set(seen.map((event) => event.id)).size).toBe(seen.length);
  });
});

test("a subscribed destination gets each change signed once, and a failed send retries with the same payload", async () => {
  await withRoot(async (root) => {
    const clock = manualClock(Date.now());
    const receiver = startWebhookReceiver({ now: () => clock.now() });
    const restore = useClock(clock);
    try {
      const added: any = await destinationAction(root, "team-a", lead, "add",
        { name: "copy", url: receiver.url, events: ["run.recorded", "fact.changed"], allowPrivate: true });
      receiver.setSecrets([added.secret]);
      receiver.failNext(503);
      await saveRun(root, "team-a", { id: "run-1", actor: "dev-a", question: "Hi", status: "completed", answer: "Hello.", steps: [] });
      await settleEvents();
      expect(receiver.received).toHaveLength(1);
      expect(receiver.deliveries).toHaveLength(0);
      const first = receiver.received[0].payload;
      expect(first).toMatchObject({ event: "run.recorded", workspace: "team-a", subject: "run-1", data: { run: { id: "run-1" } } });

      // Not due yet: nothing is sent. Once due, the same delivery ID and event ID go out again.
      expect(await retryExportedEvents(root, "team-a")).toEqual([]);
      clock.advance(10 * 60_000);
      expect(await retryExportedEvents(root, "team-a")).toEqual([expect.objectContaining({ eventId: first.eventId, state: "delivered" })]);
      expect(receiver.deliveries).toHaveLength(1);
      expect(receiver.deliveries[0].payload).toMatchObject({ deliveryId: first.deliveryId, eventId: first.eventId, data: first.data });

      // Events the destination does not subscribe to are not sent.
      const skills = openSkillStore(root, "team-a");
      await skills.propose("triage", "# triage\nLabel new issues.", "Seed.", "lead-a");
      await settleEvents();
      expect(receiver.received).toHaveLength(2);
    } finally { restore(); receiver.stop(); }
  });
});

test("erasing a user's facts also scrubs their text from events kept for retries", async () => {
  await withRoot(async (root) => {
    const receiver = startWebhookReceiver();
    try {
      await destinationAction(root, "team-a", lead, "add", { name: "copy", url: receiver.url, events: ["fact.changed"], allowPrivate: true });
      // The receiver knows no secret, so it refuses every send and the event stays kept for retries.
      const fact = await addFact({ root, workspace: "team-a", actor: dev }, { scope: "user", text: "My badge number is 4471." });
      await settleEvents();
      const kept = () => records<MivuEvent>(root, collections.events).list("team-a");
      expect(JSON.stringify(await kept())).toContain("4471");
      await eraseUserFacts({ root, workspace: "team-a", actor: dev }, "dev-a");
      await settleEvents();
      const after = JSON.stringify(await kept());
      expect(after).not.toContain("4471");
      expect(after).toContain(fact.id);
    } finally { receiver.stop(); }
  });
});

test("run listings page newest first with cursors, in the library and over the runtime API", async () => {
  await withRoot(async (root) => {
    for (let index = 1; index <= 5; index++) {
      await saveRun(root, "team-a", { id: "run-" + index, actor: "dev-a", question: "Q" + index, status: "completed", answer: "A", steps: [] });
    }
    const first = await listRunsPage(root, "team-a", { limit: 2 });
    expect(first.runs.map((run) => run.id)).toEqual(["run-5", "run-4"]);
    const second = await listRunsPage(root, "team-a", { limit: 2, after: first.next! });
    expect(second.runs.map((run) => run.id)).toEqual(["run-3", "run-2"]);
    const last = await listRunsPage(root, "team-a", { limit: 2, after: second.next! });
    expect(last).toEqual({ runs: [expect.objectContaining({ id: "run-1" })], next: null });
    expect((await listRunsPage(root, "other", {})).runs).toEqual([]);

    await mkdir(join(root, ".mivu"), { recursive: true });
    await Bun.write(join(root, ".mivu", "skill-policy.json"), JSON.stringify({ schemaVersion: 1,
      workspaces: { "team-a": [{ id: "dev-a", role: "contributor", tokenEnv: "TEST_EV_DEV" }] } }));
    await withEnv({ TEST_EV_DEV: "ev-dev" }, async () => {
      const server = startRuntimeServer(root, 0, { schedulerIntervalMs: 0 });
      try {
        const get = (query: string) => fetch(server.url.origin + "/v1/workspaces/team-a/runs" + query, { headers: { Authorization: "Bearer ev-dev" } });
        expect((await (await get("")).json()).map((run: any) => run.id)).toEqual(["run-5", "run-4", "run-3", "run-2", "run-1"]);
        const page = await get("?limit=3");
        expect((await page.json()).map((run: any) => run.id)).toEqual(["run-5", "run-4", "run-3"]);
        const next = await get("?limit=3&after=" + encodeURIComponent(page.headers.get("mivu-next-cursor")!));
        expect(next.headers.get("mivu-next-cursor")).toBeNull();
        expect((await next.json()).map((run: any) => run.id)).toEqual(["run-2", "run-1"]);
        expect((await get("?limit=0")).status).toBe(400);
        expect((await get("?limit=201")).status).toBe(400);
      } finally { await server.stop(true); }
    });
  });
});

test("mivu migrate brings the database up to date once and reports what it applied", async () => {
  await withRoot(async (root) => {
    const env = Object.fromEntries(Object.entries(Bun.env).filter(([key]) => !key.startsWith("MIVU_DATABASE_"))) as Record<string, string>;
    const migrate = async (extra: Record<string, string> = {}) => {
      const child = Bun.spawn([process.execPath, "run", "--silent", "mivu", "migrate", "--root", root],
        { cwd: project, env: { ...env, ...extra }, stdout: "pipe", stderr: "pipe" });
      const [exit, out, err] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
      return { exit, out: out ? JSON.parse(out) : null, err: err ? JSON.parse(err) : null };
    };
    const first = await migrate();
    expect(first.exit).toBe(0);
    expect(first.out.database).toBe("sqlite:" + join(root, ".mivu", "mivu.sqlite"));
    expect(first.out.applied).toContain("0003_documents");
    expect(await migrate()).toEqual({ exit: 0, out: { database: first.out.database, applied: [] }, err: null });
    const refused = await migrate({ MIVU_DATABASE_URL: "mysql://root@127.0.0.1:1/mivu", MIVU_DATABASE_SCHEMA: "mivu" });
    expect(refused.exit).toBe(1);
    expect(refused.err.error).toBe("invalid_database_schema");
  });
});
