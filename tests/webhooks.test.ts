import { expect, test } from "bun:test";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchServer, project, withEnv } from "./runtime-harness";
import { automationAction, retryDueDeliveries } from "../src/automation";
import { loadWorkspaceActor } from "../src/skill-policy";
import { startScriptedModel, type Reply, type Turn } from "./scripted-model";
import { startWebhookReceiver } from "./webhook-receiver";
import { deliverEvent, deliveryBackoffMs, destinationAction, isPrivateAddress, pinTo } from "../src/destinations";
import { manualClock, useClock } from "../src/clock";

const sha = "c".repeat(64);
const getIssue = { method: "GET", path: "/repos/{repo}/issues/{id}", baseUrlEnv: "TEST_WH_HOST_URL", bearerTokenEnv: "TEST_WH_BINDING_TOKEN", query: [] };
const lookup = (turn: Turn): Reply => turn.toolResults.length
  ? { answer: turn.toolResults[0].error ? "No access." : "Issue 7 is " + turn.toolResults[0].state + "." }
  : { calls: [{ name: "getIssue", args: { repo: "mivu", id: "7" } }] };

type Cli = (args: string[], as?: string, extra?: Record<string, string>) => Promise<{ exit: number; out: any; err: any }>;

/** A project with one read tool, a fake host, a scripted model, and the `mivu` CLI bound to them. */
async function withProject(run: (cli: Cli, ctx: { root: string; env: Record<string, string | undefined>; model: ReturnType<typeof startScriptedModel>; host: { revoked: boolean } }) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "mivu-webhooks-"));
  const state = { revoked: false };
  const host = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    if (state.revoked && request.headers.get("authorization") === "Bearer owner-host") return Response.json({}, { status: 403 });
    return Response.json({ id: 7, state: "open" });
  } });
  const model = startScriptedModel(lookup);
  try {
    await mkdir(join(root, ".mivu"));
    await Bun.write(join(root, ".mivu", "skill-policy.json"), JSON.stringify({ schemaVersion: 1, workspaces: { "team-a": [
      { id: "dev-a", role: "contributor", tokenEnv: "TEST_WH_DEV", hostTokenEnv: "TEST_WH_DEV_HOST" },
      { id: "lead-a", role: "reviewer", tokenEnv: "TEST_WH_LEAD", hostTokenEnv: "TEST_WH_LEAD_HOST" },
    ], "team-b": [{ id: "lead-b", role: "reviewer", tokenEnv: "TEST_WH_LEAD_B" }] } }));
    await Bun.write(join(root, ".mivu", "bindings.json"), JSON.stringify({ schemaVersion: 1, tools: { getIssue },
      contractSync: { revision: "r1", approvals: { getIssue: { source: { path: "openapi.json", sha256: sha }, binding: getIssue, inputs: [],
        auth: { fingerprint: sha, schemes: ["Token"], mappedBearer: null } } } } }));
    const env = { ...Bun.env, TEST_WH_DEV: "wh-dev", TEST_WH_LEAD: "wh-lead", TEST_WH_LEAD_B: "wh-lead-b",
      TEST_WH_DEV_HOST: "owner-host", TEST_WH_LEAD_HOST: "lead-host", TEST_WH_BINDING_TOKEN: "binding",
      TEST_WH_HOST_URL: host.url.origin, MIVU_MODEL: "wh-scripted", MIVU_MODEL_API_KEY: "unused", MIVU_MODEL_BASE_URL: model.url };
    const tokens: Record<string, string> = { dev: "wh-dev", lead: "wh-lead", leadB: "wh-lead-b" };
    const cli: Cli = async (args, as = "lead", extra = {}) => {
      const workspace = as === "leadB" ? "team-b" : "team-a";
      const child = Bun.spawn([process.execPath, "run", "--silent", "mivu", ...args, "--root", root, "--workspace", workspace],
        { cwd: project, env: { ...env, MIVU_SKILLS_TOKEN: tokens[as], ...extra }, stdout: "pipe", stderr: "pipe" });
      const [exit, out, err] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
      const parse = (text: string) => { try { return JSON.parse(text); } catch { return text; } };
      return { exit, out: parse(out), err: parse(err) };
    };
    await run(cli, { root, env, model, host: state });
  } finally {
    model.stop();
    host.stop(true);
    await rm(root, { recursive: true, force: true });
  }
}

test("reviewers manage named HTTPS destinations; the secret is shown once", async () => {
  await withProject(async (cli) => {
    const added = await cli(["destination", "add", "ops", "--url", "https://hooks.example.com/mivu"]);
    expect(added.exit).toBe(0);
    expect(added.out).toMatchObject({ name: "ops", url: "https://hooks.example.com/mivu", events: ["notification.approved"], allowPrivate: false });
    expect(added.out.secret).toMatch(/^whsec_[0-9a-f]{64}$/);

    const listed = await cli(["destination", "list"]);
    expect(listed.out).toEqual([{ name: "ops", url: "https://hooks.example.com/mivu", events: ["notification.approved"],
      allowPrivate: false, createdBy: "lead-a", createdAt: expect.any(String), previousSecretExpiresAt: null }]);
    expect(JSON.stringify(listed)).not.toContain(added.out.secret);

    expect((await cli(["destination", "add", "dev", "--url", "https://x.example.com"], "dev")).err.error).toBe("skill_review_denied");
    expect((await cli(["destination", "list"], "dev")).err.error).toBe("skill_review_denied");
    expect((await cli(["destination", "add", "plain", "--url", "http://hooks.example.com"])).err.error).toBe("invalid_destination");
    expect((await cli(["destination", "add", "plain", "--url", "http://hooks.example.com", "--allow-private"])).err.error).toBe("invalid_destination");
    expect((await cli(["destination", "add", "ops", "--url", "https://other.example.com"])).err.error).toBe("destination_exists");
    expect((await cli(["destination", "list"], "leadB")).out).toEqual([]);

    expect((await cli(["destination", "remove", "ops"])).out).toMatchObject({ name: "ops", removed: true });
    expect((await cli(["destination", "list"])).out).toEqual([]);
    expect((await cli(["destination", "remove", "ops"])).err.error).toBe("destination_not_found");
  });
}, 30_000);

/** Adds a destination for `receiver`, and a schedule routed to it that has one approved job ready to deliver. */
async function approvedJob(cli: Cli, receiver: { url: string }, name = "local") {
  const added = await cli(["destination", "add", name, "--url", receiver.url, "--allow-private"]);
  expect(added.exit).toBe(0);
  const schedule = (await cli(["automation", "propose", "What is the state of issue 7? every 5 minutes"], "dev")).out;
  const routed = await cli(["automation", "route", schedule.id, "--destination", name], "dev");
  expect(routed.out).toMatchObject({ automationId: schedule.id, destination: null, proposed: name, proposedBy: "dev-a" });
  expect((await cli(["automation", "activate", schedule.id])).out).toMatchObject({ status: "active", destination: name });
  const job = (await cli(["automation", "tick"])).out;
  expect(job).toMatchObject({ state: "waiting_approval", notification: "Issue 7 is open." });
  expect((await cli(["automation", "approve", job.id])).out.state).toBe("approved");
  return { secret: added.out.secret as string, schedule, job };
}

test("an approved notification is delivered as signed JSON with a delivery ID, and nothing secret reaches the model or output", async () => {
  const receiver = startWebhookReceiver();
  try {
    await withProject(async (cli, { model }) => {
      const { secret, schedule, job } = await approvedJob(cli, receiver);
      receiver.setSecrets([secret]);
      const before = Math.floor(Date.now() / 1000);
      const delivered = await cli(["automation", "deliver", job.id]);
      expect(delivered.out.state).toBe("delivered");
      expect(delivered.out.receipt).toMatch(/^[0-9a-f-]{36}$/);
      expect(receiver.deliveries).toHaveLength(1);
      const [delivery] = receiver.deliveries;
      expect(delivery.deliveryId).toBe(delivered.out.receipt);
      expect(delivery.signature).toMatch(/^t=\d+,v1=[0-9a-f]{64}$/);
      expect(Number(delivery.signature!.match(/t=(\d+)/)![1])).toBeGreaterThanOrEqual(before);
      expect(delivery.payload).toEqual({
        deliveryId: delivery.deliveryId, event: "notification.approved", workspace: "team-a", at: expect.any(String),
        automation: { id: schedule.id, question: "What is the state of issue 7?" }, job: { id: job.id },
        notification: "Issue 7 is open.", approvedBy: "lead-a", proposedActionIds: [],
      });
      expect(delivery.body).not.toContain("getIssue");
      expect(JSON.stringify(model.requests)).not.toContain(secret);
      expect(JSON.stringify(delivered)).not.toContain(secret);
      // Delivering again is a no-op, and the receiver never sees a second copy.
      expect((await cli(["automation", "deliver", job.id])).out.state).toBe("delivered");
      expect(receiver.received).toHaveLength(1);
    });
  } finally { receiver.stop(); }
}, 30_000);

test("rotation signs with both secrets for 24 hours, then only the new one", async () => {
  const time = manualClock(Date.now());
  const restore = useClock(time);
  const receiver = startWebhookReceiver({ now: time.now });
  const root = await mkdtemp(join(tmpdir(), "mivu-rotate-"));
  try {
    await mkdir(join(root, ".mivu"));
    const lead = { id: "lead-a", role: "reviewer" as const };
    const send = (subject: string) => deliverEvent(root, "team-a", "local", "notification.approved", subject, (deliveryId) => ({ deliveryId }));
    const { secret: old } = await destinationAction(root, "team-a", lead, "add", { name: "local", url: receiver.url, allowPrivate: true });
    await expect(destinationAction(root, "team-a", { id: "dev-a", role: "contributor" }, "rotate", { name: "local" })).rejects.toThrow("reviewer");
    const rotated = await destinationAction(root, "team-a", lead, "rotate", { name: "local" });
    expect(rotated.secret).not.toBe(old);
    expect(rotated.previousSecretExpiresAt).toBe(new Date(time.now() + 24 * 3600_000).toISOString());

    receiver.setSecrets([old]);
    expect((await send("a")).state).toBe("delivered");
    receiver.setSecrets([rotated.secret]);
    expect((await send("b")).state).toBe("delivered");
    expect(receiver.received.map((item) => item.signature!.split(",").length)).toEqual([3, 3]);

    time.advance(24 * 3600_000 + 1);
    expect((await destinationAction(root, "team-a", lead, "list"))[0].previousSecretExpiresAt).toBeNull();
    receiver.setSecrets([old]);
    expect((await send("c")).state).toBe("failed");
    receiver.setSecrets([old, rotated.secret]);
    const late = await send("d");
    expect(late.state).toBe("delivered");
    expect(receiver.received.at(-1)!.verifiedWith).toBe(rotated.secret);
    expect(receiver.received.at(-1)!.signature!.split(",")).toHaveLength(2);
  } finally {
    restore();
    receiver.stop();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

test("private, loopback and link-local addresses are refused at delivery unless the destination allows them", async () => {
  const receiver = startWebhookReceiver();
  const root = await mkdtemp(join(tmpdir(), "mivu-private-"));
  try {
    await mkdir(join(root, ".mivu"));
    const lead = { id: "lead-a", role: "reviewer" as const };
    for (const [name, url] of [["loop", "https://127.0.0.1:9/"], ["local", "https://localhost:9/"], ["link", "https://[fe80::1]:9/"], ["meta", "https://169.254.169.254/"]]) {
      await destinationAction(root, "team-a", lead, "add", { name, url });
      await expect(deliverEvent(root, "team-a", name, "notification.approved", "x", () => ({}))).rejects.toMatchObject({ code: "destination_private_denied" });
    }
    // HTTP is refused even with the flag unless the host is loopback.
    await expect(destinationAction(root, "team-a", lead, "add", { name: "lan", url: "http://10.0.0.5/", allowPrivate: true })).rejects.toThrow();
    await destinationAction(root, "team-a", lead, "add", { name: "lan", url: "https://10.0.0.5/", allowPrivate: true });
    expect(isPrivateAddress("10.0.0.5") && isPrivateAddress("172.20.1.1") && isPrivateAddress("192.168.1.1") && isPrivateAddress("::ffff:127.0.0.1")
      && isPrivateAddress("fd00::1") && isPrivateAddress("100.64.0.1")).toBe(true);
    expect(isPrivateAddress("93.184.216.34") || isPrivateAddress("2606:4700::1111") || isPrivateAddress("172.32.0.1")).toBe(false);
    // Subscriptions are enforced: a destination for action.waiting only does not get notifications.
    const { secret } = await destinationAction(root, "team-a", lead, "add", { name: "waits", url: receiver.url, allowPrivate: true, events: ["action.waiting"] });
    receiver.setSecrets([secret]);
    await expect(deliverEvent(root, "team-a", "waits", "notification.approved", "x", () => ({}))).rejects.toMatchObject({ code: "destination_event_denied" });
    expect(receiver.received).toHaveLength(0);
  } finally {
    receiver.stop();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

test("delivery outcomes: 5xx is uncertain and reconcile re-sends under the same delivery ID; other 4xx fail; a revoked read blocks delivery", async () => {
  const receiver = startWebhookReceiver();
  try {
    await withProject(async (cli, { host }) => {
      const { secret, job } = await approvedJob(cli, receiver);
      receiver.setSecrets([secret]);
      host.revoked = true;
      expect((await cli(["automation", "deliver", job.id])).err).toMatchObject({ error: "host_denied", status: 403 });
      expect(receiver.received).toHaveLength(0);
      host.revoked = false;

      receiver.failNext(503);
      const retrying = (await cli(["automation", "deliver", job.id])).out;
      expect(retrying).toMatchObject({ state: "approved", delivery: { state: "retrying", attempts: 1 } });
      const reconciled = await cli(["automation", "reconcile", job.id]);
      expect(reconciled.out).toMatchObject({ state: "delivered" });
      expect(receiver.received.map((item) => item.deliveryId)).toEqual([reconciled.out.receipt, reconciled.out.receipt]);
      expect(receiver.deliveries).toHaveLength(1);

      const second = (await cli(["automation", "propose", "What is the state of issue 7? every 7 minutes"], "dev")).out;
      await cli(["automation", "route", second.id, "--destination", "local"], "dev");
      await cli(["automation", "activate", second.id]);
      const next = (await cli(["automation", "tick"])).out;
      await cli(["automation", "approve", next.id]);
      receiver.failNext(410);
      expect((await cli(["automation", "deliver", next.id])).err).toMatchObject({ error: "destination_rejected", status: 410 });
      expect((await cli(["automation", "jobs"])).out.find((item: { id: string }) => item.id === next.id).state).toBe("approved");
    });
  } finally { receiver.stop(); }
}, 60_000);

test("choosing or changing a schedule's destination takes effect only after a reviewer activates it", async () => {
  const receiver = startWebhookReceiver();
  try {
    await withProject(async (cli) => {
      await cli(["destination", "add", "local", "--url", receiver.url, "--allow-private"]);
      const schedule = (await cli(["automation", "propose", "What is the state of issue 7? every 5 minutes"], "dev")).out;
      expect((await cli(["automation", "route", schedule.id, "--destination", "missing"], "dev")).err.error).toBe("destination_not_found");
      expect((await cli(["automation", "activate", schedule.id])).out.destination).toBeNull();
      await cli(["automation", "route", schedule.id, "--destination", "local"], "dev");
      expect((await cli(["automation", "activate", schedule.id], "dev")).err.error).toBe("skill_review_denied");
      expect((await cli(["automation", "list"])).out[0]).toMatchObject({ destination: null, proposedDestination: "local" });
      expect((await cli(["automation", "activate", schedule.id])).out).toMatchObject({ status: "active", destination: "local" });
      await cli(["automation", "route", schedule.id, "--no-destination"], "dev");
      expect((await cli(["automation", "list"])).out[0]).toMatchObject({ destination: "local", proposedDestination: "none" });
      expect((await cli(["automation", "activate", schedule.id])).out.destination).toBeNull();
    });
  } finally { receiver.stop(); }
}, 30_000);

test("the runtime API manages destinations for reviewers and routes schedules", async () => {
  await withProject(async (cli, { root, env }) => {
    const server = await launchServer(root, env);
    try {
      const call = (path: string, method = "GET", body?: unknown, token = "wh-lead") => fetch(server.url + "v1/workspaces/team-a/" + path,
        { method, headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
      expect(await (await fetch(server.url + "v1/capabilities")).json()).toMatchObject({ destinations: true });
      const created = await call("destinations", "POST", { name: "ops", url: "https://hooks.example.com/", events: ["notification.approved", "action.waiting"] });
      expect(created.status).toBe(201);
      const { secret } = await created.json();
      expect(secret).toMatch(/^whsec_/);
      expect((await call("destinations", "POST", { name: "ops", url: "https://hooks.example.com/" })).status).toBe(409);
      expect((await call("destinations", "POST", { name: "bad", url: "http://hooks.example.com/" })).status).toBe(400);
      expect((await call("destinations", "POST", { name: "x", url: "https://a.example.com/", extra: 1 })).status).toBe(400);
      expect((await call("destinations", "GET", undefined, "wh-dev")).status).toBe(403);
      const listed = await call("destinations");
      expect(await listed.json()).toMatchObject([{ name: "ops", events: ["notification.approved", "action.waiting"] }]);
      const rotated = await (await call("destinations/ops/rotate", "POST", {})).json();
      expect(rotated.secret).not.toBe(secret);
      expect(rotated.previousSecretExpiresAt).toEqual(expect.any(String));
      const schedule = await (await call("automation", "POST", { action: "propose", input: "What is the state of issue 7? every 5 minutes" }, "wh-dev")).json();
      const routed = await call("automation", "POST", { action: "route", input: schedule.id, destination: "ops" }, "wh-dev");
      expect(await routed.json()).toMatchObject({ proposed: "ops", destination: null });
      expect((await call("automation", "POST", { action: "route", input: schedule.id }, "wh-dev")).status).toBe(400);
      expect(await (await call("automation", "POST", { action: "activate", input: schedule.id })).json()).toMatchObject({ destination: "ops" });
      expect((await call("destinations/missing", "DELETE")).status).toBe(404);
      expect(await (await call("destinations/ops", "DELETE")).json()).toEqual({ name: "ops", removed: true });
      expect(await (await call("destinations")).json()).toEqual([]);
    } finally { await server.close(); }
  });
}, 30_000);

test("retries: a receiver failing twice then succeeding gets 3 attempts under one delivery ID, sent only when due", async () => {
  const time = manualClock(Date.now());
  const restore = useClock(time);
  const receiver = startWebhookReceiver({ now: time.now });
  const root = await mkdtemp(join(tmpdir(), "mivu-retry-"));
  try {
    await mkdir(join(root, ".mivu"));
    const { secret } = await destinationAction(root, "team-a", { id: "lead-a", role: "reviewer" }, "add", { name: "local", url: receiver.url, allowPrivate: true });
    receiver.setSecrets([secret]);
    const send = () => deliverEvent(root, "team-a", "local", "notification.approved", "job-1", (deliveryId) => ({ deliveryId }));
    expect(deliveryBackoffMs).toEqual([60_000, 300_000, 900_000, 2_400_000]);
    receiver.failNext(503);
    receiver.failNext(502);
    const first = await send();
    expect(first).toMatchObject({ state: "retrying", attempts: 1, nextAttemptAt: new Date(time.now() + 60_000).toISOString() });
    expect((await send()).state).toBe("retrying");
    expect(receiver.received).toHaveLength(1);
    time.advance(60_000);
    expect(await send()).toMatchObject({ state: "retrying", attempts: 2, nextAttemptAt: new Date(time.now() + 300_000).toISOString() });
    time.advance(300_000);
    expect(await send()).toMatchObject({ state: "delivered", attempts: 3 });
    expect(receiver.received.map((item) => item.deliveryId)).toEqual([first.deliveryId, first.deliveryId, first.deliveryId]);

    receiver.failNext(400);
    expect(await deliverEvent(root, "team-a", "local", "notification.approved", "job-2", (deliveryId) => ({ deliveryId })))
      .toMatchObject({ state: "failed", attempts: 1, nextAttemptAt: null });

  } finally {
    restore();
    receiver.stop();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

test("a 429 waits for Retry-After, capped at the last backoff step", async () => {
  const time = manualClock(Date.now());
  const restore = useClock(time);
  let retryAfter = "600";
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(null, { status: 429, headers: { "Retry-After": retryAfter } }) });
  const root = await mkdtemp(join(tmpdir(), "mivu-retry-after-"));
  try {
    await mkdir(join(root, ".mivu"));
    await destinationAction(root, "team-a", { id: "lead-a", role: "reviewer" }, "add", { name: "slow", url: server.url.origin + "/hook", allowPrivate: true });
    const send = () => deliverEvent(root, "team-a", "slow", "notification.approved", "job-1", (deliveryId) => ({ deliveryId }));
    expect(await send()).toMatchObject({ state: "retrying", status: 429, nextAttemptAt: new Date(time.now() + 600_000).toISOString() });
    retryAfter = "99999";
    time.advance(600_000);
    expect(await send()).toMatchObject({ state: "retrying", nextAttemptAt: new Date(time.now() + 2_400_000).toISOString() });
  } finally {
    restore();
    server.stop(true);
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

test("after the fifth attempt the job is uncertain, retries come from a durable schedule, and reconcile settles it", async () => {
  const receiver = startWebhookReceiver();
  try {
    await withProject(async (cli, { root, env }) => {
      const { secret, job } = await approvedJob(cli, receiver);
      receiver.setSecrets([secret]);
      const time = manualClock(Date.now());
      const restore = useClock(time);
      try {
        await withEnv(env, async () => {
          const lead = await loadWorkspaceActor(root, "team-a", "lead-a");
          receiver.failNext(503, 5);
          expect(await automationAction(root, "team-a", lead, "deliver", job.id)).toMatchObject({ state: "approved", delivery: { attempts: 1 } });
          // Not due yet: nothing is sent, by the retry pass or by tick.
          expect(await retryDueDeliveries(root, "team-a")).toEqual([]);
          expect(await automationAction(root, "team-a", lead, "tick")).toMatchObject({ status: "idle" });
          expect(receiver.received).toHaveLength(1);
          for (const wait of deliveryBackoffMs) {
            time.advance(wait);
            const [retried] = await retryDueDeliveries(root, "team-a");
            expect(retried.id).toBe(job.id);
          }
          expect(receiver.received).toHaveLength(5);
          expect(new Set(receiver.received.map((item) => item.deliveryId)).size).toBe(1);
          const jobs = await automationAction(root, "team-a", lead, "jobs") as { id: string; state: string }[];
          expect(jobs.find((item) => item.id === job.id)!.state).toBe("uncertain");
          time.advance(3_600_000);
          expect(await retryDueDeliveries(root, "team-a")).toEqual([]);
          expect(receiver.received).toHaveLength(5);
        });
      } finally { restore(); }
      expect((await cli(["automation", "reconcile", job.id])).out).toMatchObject({ state: "delivered" });
      expect(receiver.deliveries).toHaveLength(1);
    });
  } finally { receiver.stop(); }
}, 60_000);

test("tick sends a due delivery retry before running due jobs, without the server", async () => {
  const receiver = startWebhookReceiver();
  try {
    await withProject(async (cli, { root, env }) => {
      const { secret, job } = await approvedJob(cli, receiver);
      receiver.setSecrets([secret]);
      const time = manualClock(Date.now());
      const restore = useClock(time);
      try {
        await withEnv(env, async () => {
          const lead = await loadWorkspaceActor(root, "team-a", "lead-a");
          receiver.failNext(503);
          expect(await automationAction(root, "team-a", lead, "deliver", job.id)).toMatchObject({ state: "approved", delivery: { attempts: 1 } });
          time.advance(deliveryBackoffMs[0]);
          const ticked: any = await automationAction(root, "team-a", lead, "tick");
          expect(ticked.retries).toMatchObject([{ id: job.id, state: "delivered" }]);
          expect(receiver.received).toHaveLength(2);
          const jobs = await automationAction(root, "team-a", lead, "jobs") as { id: string; state: string }[];
          expect(jobs.find((item) => item.id === job.id)!.state).toBe("delivered");
        });
      } finally { restore(); }
    });
  } finally { receiver.stop(); }
}, 60_000);

test("two runtimes sending the same delivery at once POST it only once", async () => {
  let posts = 0;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async () => { posts++; await Bun.sleep(200); return new Response(null, { status: 503 }); } });
  const root = await mkdtemp(join(tmpdir(), "mivu-claim-"));
  try {
    await mkdir(join(root, ".mivu"));
    await destinationAction(root, "team-a", { id: "lead-a", role: "reviewer" }, "add", { name: "busy", url: server.url.origin + "/hook", allowPrivate: true });
    const send = () => deliverEvent(root, "team-a", "busy", "notification.approved", "job-1", (deliveryId) => ({ deliveryId }));
    const outcomes = await Promise.all([send(), send()]);
    expect(posts).toBe(1);
    expect(outcomes.map((outcome) => outcome.state)).toEqual(["retrying", "retrying"]);
    // The attempt that sent records it; the count is not inflated by the one that lost the claim.
    expect(Math.max(...outcomes.map((outcome) => outcome.attempts))).toBe(1);
    expect(await send()).toMatchObject({ state: "retrying", attempts: 1 });
    expect(posts).toBe(1);
  } finally {
    server.stop(true);
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

test("a public destination is sent to the address that was checked, keeping its host for Host and TLS", () => {
  expect(pinTo(new URL("https://hooks.example.com/mivu?x=1"), "93.184.215.14")).toEqual({
    target: new URL("https://93.184.215.14/mivu?x=1"), host: "hooks.example.com", serverName: "hooks.example.com" });
  const v6 = pinTo(new URL("https://hooks.example.com:8443/mivu"), "2606:2800:21f:cb07:6820:80da:af6b:8b2c");
  expect(v6.target.href).toBe("https://[2606:2800:21f:cb07:6820:80da:af6b:8b2c]:8443/mivu");
  expect(v6.host).toBe("hooks.example.com:8443");
});
