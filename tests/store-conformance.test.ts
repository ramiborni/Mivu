import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { closeStores, withStore, type Store } from "../src/store";
import { storeConfig } from "../src/store/config";
import { openKysely } from "../src/store/sql/dialects";
import type { ActionRecord, AutomationRecord, DestinationRecord, JobRecord } from "../src/store/types";

/**
 * The storage conformance suite: every database Mivu supports must pass exactly the same checks. SQLite always runs;
 * the others run when `MIVU_TEST_DATABASES` lists their URLs (comma-separated), each in a new database made for the run:
 *
 *   postgres://postgres:pw@127.0.0.1:5432/postgres, mysql://root:pw@127.0.0.1:3306/mysql,
 *   mariadb://root:pw@127.0.0.1:3307/mysql, sqlserver://sa:pw@127.0.0.1:1433/master?encrypt=false,
 *   mongodb://127.0.0.1:27017/?directConnection=true (a replica set)
 *
 * With `MIVU_TEST_DATABASES_REQUIRE=1` (CI), a listed database that cannot be reached fails the run instead of skipping.
 */
const listed = (process.env.MIVU_TEST_DATABASES ?? "").split(",").map((value) => value.trim()).filter(Boolean);

type Target = { name: string; url: string | null; schema?: string };
const kindOf = (url: string) => new URL(url).protocol.replace(":", "");
// Postgres and SQL Server also run with Mivu's tables in a schema of their own (MIVU_DATABASE_SCHEMA).
const targets: Target[] = [{ name: "sqlite", url: null }, ...listed.flatMap((url) => [{ name: kindOf(url), url },
  ...(["postgres", "postgresql", "sqlserver", "mssql"].includes(kindOf(url)) ? [{ name: kindOf(url) + " (schema)", url, schema: "mivu_app" }] : [])])];

/** A new, empty database on the server `url` points at, and how to remove it. */
async function freshDatabase(url: string): Promise<{ url: string; drop: () => Promise<void> }> {
  const name = "mivu_test_" + randomUUID().replaceAll("-", "").slice(0, 12);
  const config = storeConfig("/", url);
  if (config.kind === "mongodb") {
    const target = new URL(url);
    target.pathname = "/" + name;
    return { url: target.href, drop: async () => {
      const { MongoClient } = await import("mongodb");
      const client = new MongoClient(url);
      try { await client.db(name).dropDatabase(); } finally { await client.close(); }
    } };
  }
  if (config.kind === "sqlite") throw new Error("SQLite targets use a temporary folder.");
  const admin = await openKysely<unknown>(config);
  try { await sql.raw("create database " + name).execute(admin); } finally { await admin.destroy(); }
  const target = new URL(url);
  target.pathname = "/" + name;
  return { url: target.href, drop: async () => {
    const again = await openKysely<unknown>(config);
    try {
      await sql.raw(config.kind === "postgres" ? `drop database ${name} with (force)`
        : config.kind === "mssql" ? `alter database ${name} set single_user with rollback immediate; drop database ${name}`
        : "drop database " + name).execute(again);
    } finally { await again.destroy(); }
  } };
}

const destination = (workspace: string, name: string, fields: Partial<DestinationRecord> = {}): DestinationRecord => ({
  workspace, name, url: "https://hooks.example.com/" + name, events: ["notification.approved"], allowPrivate: false,
  secret: "whsec_" + name, previousSecret: null, previousSecretExpiresAt: null, createdBy: "lead-a",
  createdAt: "2026-12-15T10:00:00.000Z", ...fields,
});

const action = (workspace: string, id: string, fields: Partial<ActionRecord> = {}): ActionRecord => ({
  id, workspace, runId: "run-1", operation: "labelIssue", method: "POST", path: "/repos/acme/infra/issues/1/labels",
  pathArgs: { owner: "acme", repo: "infra", index: "1" }, body: { labels: ["stale"], note: { nested: [1, 2] } }, risk: "medium",
  reviewerRequired: false, requestedBy: "dev-a", approvalDigest: "sha256:abc", state: "pending",
  createdAt: "2026-12-15T10:00:00.000Z", expiresAt: "2026-12-16T10:00:00.000Z", decidedBy: null, decidedAt: null, note: null,
  receipt: null, reconciliation: null, duplicateOf: [], origin: null, ...fields,
});

const schedule = (workspace: string, id: string, fields: Partial<AutomationRecord> = {}): AutomationRecord => ({
  id, workspace, owner: "dev-a", question: "Which issues are stale?", everyMinutes: 60, timezone: "UTC", status: "draft",
  nextDueAt: null, pausedReason: null, pausedAt: null, writes: [], writesApprovedBy: null, writesApprovedAt: null, ...fields,
});

const job = (workspace: string, id: string, fields: Partial<JobRecord> = {}): JobRecord => ({
  id, workspace, automationId: "auto-1", dueAt: 1_797_000_000_000, state: "running", leaseId: "lease-1", leaseUntil: 1_797_000_120_000,
  runId: null, notification: null, decidedBy: null, decidedAt: null, receipt: null, actionIds: [], refusals: [], ...fields,
});

for (const target of targets) {
  describe("store conformance: " + target.name, () => {
    let root: string;
    let drop: (() => Promise<void>) | undefined;
    let reachable = true;
    const previous = process.env.MIVU_DATABASE_URL;
    const previousSchema = process.env.MIVU_DATABASE_SCHEMA;
    const use = <T>(work: (store: Store) => Promise<T>) => withStore(root, work);

    beforeAll(async () => {
      root = mkdtempSync(join(tmpdir(), "mivu-store-"));
      if (target.schema) process.env.MIVU_DATABASE_SCHEMA = target.schema; else delete process.env.MIVU_DATABASE_SCHEMA;
      if (!target.url) { delete process.env.MIVU_DATABASE_URL; return; }
      try {
        const fresh = await freshDatabase(target.url);
        drop = fresh.drop;
        process.env.MIVU_DATABASE_URL = fresh.url;
      } catch (error) {
        if (process.env.MIVU_TEST_DATABASES_REQUIRE === "1") throw error;
        reachable = false;
        console.warn(`Skipping ${target.name}: ${(error as Error).message}`);
      }
    }, 60_000);

    afterAll(async () => {
      await closeStores();
      try { await drop?.(); } catch { /* best effort */ }
      if (previous === undefined) delete process.env.MIVU_DATABASE_URL; else process.env.MIVU_DATABASE_URL = previous;
      if (previousSchema === undefined) delete process.env.MIVU_DATABASE_SCHEMA; else process.env.MIVU_DATABASE_SCHEMA = previousSchema;
      rmSync(root, { recursive: true, force: true });
    }, 60_000);

    test("several processes starting on an empty database all succeed, and each migration applies once", async () => {
      if (!reachable) return;
      const children = Array.from({ length: 4 }, () => Bun.spawn([process.execPath, join(import.meta.dir, "store-child.ts"), root],
        { env: { ...process.env }, stdout: "pipe", stderr: "pipe" }));
      const results = await Promise.all(children.map(async (child) => ({ code: await child.exited,
        out: (await new Response(child.stdout).text()).trim(), err: await new Response(child.stderr).text() })));
      for (const result of results) expect(result, result.err).toMatchObject({ code: 0 });
      expect(new Set(results.map((result) => result.out)).size).toBe(1);
      // Opening again applies nothing new and keeps working.
      expect(await use(async (store) => (await store.destinations.list("nobody")).length)).toBe(0);
    }, 120_000);

    test("destinations: add once, list by name, rotate, remove", async () => {
      if (!reachable) return;
      await use(async ({ destinations }) => {
        expect(await destinations.insert(destination("team-a", "zeta"))).toBe(true);
        expect(await destinations.insert(destination("team-a", "alpha", { events: ["action.waiting", "skill.drafted"], allowPrivate: true })))
          .toBe(true);
        expect(await destinations.insert(destination("team-a", "zeta", { url: "https://elsewhere.example.com/" }))).toBe(false);
        const listed = await destinations.list("team-a");
        expect(listed.map(({ name }) => name)).toEqual(["alpha", "zeta"]);
        expect(listed[0]).toEqual(destination("team-a", "alpha", { events: ["action.waiting", "skill.drafted"], allowPrivate: true }));
        expect((await destinations.get("team-a", "zeta"))!.url).toBe("https://hooks.example.com/zeta");

        const expires = 1_797_000_000_123;
        await destinations.rotate("team-a", "zeta", "whsec_new", "whsec_zeta", expires);
        expect(await destinations.get("team-a", "zeta")).toMatchObject({ secret: "whsec_new", previousSecret: "whsec_zeta", previousSecretExpiresAt: expires });

        await destinations.remove("team-a", "zeta");
        expect(await destinations.get("team-a", "zeta")).toBeNull();
        expect(await destinations.get("team-b", "alpha")).toBeNull();
      });
    });

    test("workspaces are compared exactly: 'Acme' never sees 'acme'", async () => {
      if (!reachable) return;
      await use(async ({ destinations }) => {
        expect(await destinations.insert(destination("Acme", "ops", { url: "https://upper.example.com/" }))).toBe(true);
        expect(await destinations.insert(destination("acme", "ops", { url: "https://lower.example.com/" }))).toBe(true);
        expect((await destinations.get("Acme", "ops"))!.url).toBe("https://upper.example.com/");
        expect((await destinations.get("acme", "ops"))!.url).toBe("https://lower.example.com/");
        expect((await destinations.list("ACME")).length).toBe(0);
      });
    });

    test("deliveries: one per subject even when created concurrently, and only one sender wins each claim", async () => {
      if (!reachable) return;
      await use(async ({ destinations }) => {
        const ensured = await Promise.all(Array.from({ length: 8 }, () =>
          destinations.ensureDelivery("team-a", "alpha", "action.waiting", "action-1", randomUUID())));
        expect(new Set(ensured.map(({ id }) => id)).size).toBe(1);
        const first = ensured[0];
        expect(first).toMatchObject({ state: "pending", attempts: 0, nextAttemptAt: null, lastStatus: null });

        const lease = 1_797_000_030_000;
        const claims = await Promise.all(Array.from({ length: 8 }, () =>
          destinations.claimDelivery(first.id, { state: "pending", attempts: 0, nextAttemptAt: null }, { state: "retrying", nextAttemptAt: lease })));
        expect(claims.filter(Boolean).length).toBe(1);
        expect(await destinations.delivery(first.id)).toMatchObject({ state: "retrying", nextAttemptAt: lease });
        // A stale expectation (the attempt count moved on) loses.
        expect(await destinations.claimDelivery(first.id, { state: "retrying", attempts: 1, nextAttemptAt: lease }, { state: "retrying", nextAttemptAt: 1 }))
          .toBe(false);

        await destinations.recordAttempt(first.id, { state: "retrying", attempts: 1, lastStatus: 503, lastError: null,
          lastAttemptAt: "2026-12-15T10:00:00.000Z", nextAttemptAt: 1_797_000_300_000 });
        const second = await destinations.ensureDelivery("team-a", "beta", "action.waiting", "action-2", randomUUID());
        await destinations.claimDelivery(second.id, { state: "pending", attempts: 0, nextAttemptAt: null }, { state: "retrying", nextAttemptAt: 1_797_000_100_000 });
        await destinations.ensureDelivery("team-a", "beta", "notification.approved", "job-1", randomUUID());

        expect(await destinations.retrying("team-a", "action.waiting")).toEqual([
          { destination: "beta", subject: "action-2", nextAttemptAt: 1_797_000_100_000 },
          { destination: "alpha", subject: "action-1", nextAttemptAt: 1_797_000_300_000 },
        ]);
        await destinations.drop("team-a", "alpha", "action.waiting", "action-1", "action_not_pending");
        expect(await destinations.delivery(first.id)).toMatchObject({ state: "failed", lastError: "action_not_pending", nextAttemptAt: null, attempts: 1, lastStatus: 503 });
        // Dropping touches only retrying deliveries.
        await destinations.drop("team-a", "beta", "notification.approved", "job-1", "gone");
        expect((await destinations.ensureDelivery("team-a", "beta", "notification.approved", "job-1", randomUUID())).state).toBe("pending");
      });
    });

    test("schedule routes: a proposal waits for approval, a newer proposal replaces it, 'none' clears the destination", async () => {
      if (!reachable) return;
      await use(async ({ destinations }) => {
        expect(await destinations.route("team-a", "auto-1")).toBeNull();
        await Promise.all([destinations.proposeRoute("team-a", "auto-1", "alpha", "dev-a"), destinations.proposeRoute("team-a", "auto-1", "alpha", "dev-a")]);
        expect(await destinations.route("team-a", "auto-1")).toEqual({ destination: null, proposed: "alpha", proposedBy: "dev-a" });
        await destinations.approveRoute("team-a", "auto-1");
        expect(await destinations.route("team-a", "auto-1")).toEqual({ destination: "alpha", proposed: null, proposedBy: null });
        await destinations.approveRoute("team-a", "auto-1");
        expect((await destinations.route("team-a", "auto-1"))!.destination).toBe("alpha");
        await destinations.proposeRoute("team-a", "auto-1", "beta", "dev-a");
        await destinations.proposeRoute("team-a", "auto-1", "", "dev-b");
        expect(await destinations.route("team-a", "auto-1")).toEqual({ destination: "alpha", proposed: "", proposedBy: "dev-b" });
        await destinations.approveRoute("team-a", "auto-1");
        expect(await destinations.route("team-a", "auto-1")).toEqual({ destination: null, proposed: null, proposedBy: null });
        expect(await destinations.route("team-b", "auto-1")).toBeNull();
      });
    });

    test("actions: kept as stored, newest first (insertion order breaks a tie), expire, and find the same request", async () => {
      if (!reachable) return;
      await use(async ({ actions }) => {
        await actions.insert(action("team-a", "act-1"));
        await actions.insert(action("team-a", "act-2", { origin: { automationId: "auto-1", jobId: "job-1" }, body: null }));
        await actions.insert(action("team-a", "act-3", { createdAt: "2026-12-15T09:00:00.000Z", expiresAt: "2026-12-15T09:30:00.000Z" }));
        await actions.insert(action("team-b", "act-4"));
        expect(await actions.get("team-a", "act-1")).toEqual(action("team-a", "act-1"));
        expect(await actions.get("team-a", "act-2")).toEqual(action("team-a", "act-2", { origin: { automationId: "auto-1", jobId: "job-1" }, body: null }));
        expect(await actions.get("team-b", "act-1")).toBeNull();
        expect((await actions.list("team-a")).map(({ id }) => id)).toEqual(["act-2", "act-1", "act-3"]);

        await actions.expire("team-a", "2026-12-15T09:30:00.000Z");
        expect((await actions.get("team-a", "act-3"))!.state).toBe("expired");
        expect((await actions.get("team-a", "act-1"))!.state).toBe("pending");

        const request = { operation: "labelIssue", method: "POST" as const, path: "/repos/acme/infra/issues/1/labels" };
        expect((await actions.sameRequest("team-a", request, "2026-12-15T11:00:00.000Z", "2026-12-14T11:00:00.000Z")).map(({ id }) => id))
          .toEqual(["act-1", "act-2"]);
        expect(await actions.sameRequest("team-a", request, "2026-12-16T10:00:00.000Z", "2026-12-15T10:00:00.000Z")).toEqual([]);
        expect(await actions.countPending("team-a", "auto-1", "2026-12-15T11:00:00.000Z")).toBe(1);
        expect(await actions.countPending("team-a", "auto-2", "2026-12-15T11:00:00.000Z")).toBe(0);
      });
    });

    test("actions: only one of several concurrent approvals wins, and a decision respects expiry", async () => {
      if (!reachable) return;
      await use(async ({ actions }) => {
        await actions.insert(action("team-a", "act-9"));
        const at = "2026-12-15T11:00:00.000Z";
        const wins = await Promise.all(Array.from({ length: 8 }, (_, index) => actions.update("team-a", "act-9",
          { state: "pending", unexpiredAt: at }, { state: "executing", decidedBy: "lead-" + index, decidedAt: at, note: null })));
        expect(wins.filter(Boolean).length).toBe(1);
        const receipt = { status: 201, response: { id: 7, labels: ["stale"] }, error: null, approvedBy: "lead-a", at, idempotencyKey: "act-9" };
        expect(await actions.update("team-a", "act-9", { state: "executing" }, { state: "done", receipt })).toBe(true);
        expect(await actions.get("team-a", "act-9")).toMatchObject({ state: "done", receipt });
        expect(await actions.update("team-a", "act-9", { state: "executing" }, { state: "failed" })).toBe(false);

        await actions.insert(action("team-a", "act-10"));
        expect(await actions.update("team-a", "act-10", { state: "pending", unexpiredAt: "2026-12-16T10:00:00.000Z" }, { state: "rejected" })).toBe(false);
        expect(await actions.update("team-a", "act-10", { state: "pending", unexpiredAt: "2026-12-16T09:59:59.999Z" },
          { state: "rejected", decidedBy: "dev-a", decidedAt: at, note: "Wrong label." })).toBe(true);
        expect(await actions.get("team-a", "act-10")).toMatchObject({ state: "rejected", note: "Wrong label.", decidedBy: "dev-a" });
        const reconciliation = { outcome: "done" as const, by: "lead-a", at, check: { operation: "getIssue", response: { labels: [] }, error: null } };
        await actions.insert(action("team-a", "act-11", { state: "uncertain" }));
        expect(await actions.update("team-a", "act-11", { state: "uncertain" }, { state: "done", reconciliation })).toBe(true);
        expect((await actions.get("team-a", "act-11"))!.reconciliation).toEqual(reconciliation);
      });
    });

    test("actions: bodies and host answers come back exactly, whatever their keys", async () => {
      if (!reachable) return;
      await use(async ({ actions }) => {
        const body = { $ref: "#/x", "a.b": [1, 2.5, -3, 2 ** 53 - 1], nested: { $set: { "": "empty key" } }, text: "Ünïcode ✓ \u0000", none: null };
        await actions.insert(action("team-a", "act-20", { body }));
        expect((await actions.get("team-a", "act-20"))!.body).toEqual(body);
        const receipt = { status: 200, response: { $id: "7", "x.y": { $gt: 1 } }, error: null, approvedBy: "lead-a", at: "2026-12-15T11:00:00.000Z", idempotencyKey: null };
        await actions.update("team-a", "act-20", { state: "pending" }, { state: "executing" });
        expect(await actions.update("team-a", "act-20", { state: "executing" }, { state: "done", receipt })).toBe(true);
        expect((await actions.get("team-a", "act-20"))!.receipt).toEqual(receipt);
        expect((await actions.list("team-a")).find(({ id }) => id === "act-20")!.body).toEqual(body);
      });
    });

    test("documents: kept exactly per collection and workspace, newest first with cursors, replaced in place", async () => {
      if (!reachable) return;
      await use(async ({ documents }) => {
        const odd = { $set: { "a.b": [1, 2.5, null] }, text: "Ünïcode ✓", big: "x".repeat(70_000) };
        expect(await documents.insert("runs", "team-a", "r1", { n: 1 })).toBe(true);
        expect(await documents.insert("runs", "team-a", "r1", { n: 9 })).toBe(false);
        await documents.insert("runs", "team-a", "r2", odd);
        await documents.insert("runs", "team-a", "r3", { n: 3 });
        await documents.insert("runs", "team-b", "r1", { n: 4 });
        await documents.insert("facts", "team-a", "r1", { n: 5 });
        expect(await documents.get("runs", "team-a", "r2")).toMatchObject({ record: odd, version: 1 });
        expect(await documents.get("runs", "Team-A", "r1")).toBeNull();
        expect((await documents.list("runs", "team-a")).map(({ id }) => id)).toEqual(["r3", "r2", "r1"]);
        const [first] = await documents.list("runs", "team-a", { limit: 1 });
        expect((await documents.list("runs", "team-a", { after: first.cursor, limit: 1 })).map(({ id }) => id)).toEqual(["r2"]);
        await documents.put("runs", "team-a", "r1", { n: 10 });
        await documents.put("runs", "team-a", "r4", { n: 11 });
        expect(await documents.get("runs", "team-a", "r1")).toMatchObject({ record: { n: 10 }, version: 2 });
        expect((await documents.list("runs", "team-a")).map(({ id }) => id)).toEqual(["r4", "r3", "r2", "r1"]);
        expect((await documents.workspaces("runs")).sort()).toEqual(["team-a", "team-b"]);
        await documents.remove("runs", "team-a", "r4");
        expect(await documents.get("runs", "team-a", "r4")).toBeNull();
      });
    });

    test("documents: one of several concurrent updates wins, and a batch applies everything or nothing", async () => {
      if (!reachable) return;
      await use(async ({ documents }) => {
        await documents.insert("facts", "team-c", "f1", { state: "proposed" });
        const wins = await Promise.all(Array.from({ length: 8 }, (_, index) => documents.update("facts", "team-c", "f1", 1, { state: "confirmed", by: index })));
        expect(wins.filter(Boolean).length).toBe(1);
        expect((await documents.get("facts", "team-c", "f1"))!.version).toBe(2);

        await documents.insert("runs", "team-c", "run-1", { text: "Lena's address" });
        // The update's version is stale, so neither the removal nor the insert happens.
        expect(await documents.write([
          { op: "remove", collection: "runs", workspace: "team-c", id: "run-1" },
          { op: "insert", collection: "drafts", workspace: "team-c", id: "d1", record: {} },
          { op: "update", collection: "facts", workspace: "team-c", id: "f1", version: 1, record: { state: "removed" } },
        ])).toBe(false);
        expect(await documents.get("runs", "team-c", "run-1")).not.toBeNull();
        expect(await documents.get("drafts", "team-c", "d1")).toBeNull();
        expect(await documents.write([
          { op: "remove", collection: "runs", workspace: "team-c", id: "run-1" },
          { op: "put", collection: "drafts", workspace: "team-c", id: "d1", record: { erased: true } },
          { op: "update", collection: "facts", workspace: "team-c", id: "f1", version: 2, record: { state: "removed" } },
        ])).toBe(true);
        expect(await documents.get("runs", "team-c", "run-1")).toBeNull();
        expect((await documents.get("drafts", "team-c", "d1"))!.record).toEqual({ erased: true });
        expect((await documents.get("facts", "team-c", "f1"))!.record).toEqual({ state: "removed" });
        const inserts = await Promise.all(Array.from({ length: 6 }, (_, index) => documents.write([
          { op: "insert", collection: "keys", workspace: "team-c", id: "k1", record: { by: index } }])));
        expect(inserts.filter(Boolean).length).toBe(1);
      });
    });

    test("automations: schedules change only in the expected status, newest first", async () => {
      if (!reachable) return;
      await use(async ({ automations }) => {
        await automations.insertSchedule(schedule("team-a", "auto-1", { writes: ["labelIssue"] }));
        await automations.insertSchedule(schedule("team-a", "auto-2"));
        await automations.insertSchedule(schedule("team-b", "auto-3"));
        expect((await automations.schedules("team-a")).map(({ id }) => id)).toEqual(["auto-2", "auto-1"]);
        expect(await automations.schedule("team-a", "auto-1")).toEqual(schedule("team-a", "auto-1", { writes: ["labelIssue"] }));
        expect(await automations.schedule("team-b", "auto-1")).toBeNull();

        expect(await automations.updateSchedule("team-a", "auto-1", "active", { status: "paused" })).toBe(false);
        expect(await automations.updateSchedule("team-a", "auto-1", "draft", { status: "active", nextDueAt: 1_797_000_000_000,
          writesApprovedBy: "lead-a", writesApprovedAt: "2026-12-15T10:00:00.000Z" })).toBe(true);
        expect(await automations.updateSchedule("team-a", "auto-2", null, { writes: ["a", "b"], pausedReason: "Because." })).toBe(true);
        expect(await automations.schedule("team-a", "auto-2")).toMatchObject({ writes: ["a", "b"], pausedReason: "Because.", status: "draft" });
        expect(await automations.updateSchedule("team-a", "missing", null, { status: "active" })).toBe(false);

        expect(await automations.dueSchedule("team-a", 1_796_999_999_999)).toBeNull();
        expect((await automations.dueSchedule("team-a", 1_797_000_000_000))!.id).toBe("auto-1");
        expect(await automations.scheduledWorkspaces()).toEqual(["team-a"]);
      });
    });

    test("automations: of several workers claiming the same due time, one inserts the job and one advances the schedule", async () => {
      if (!reachable) return;
      await use(async ({ automations }) => {
        await automations.insertSchedule(schedule("team-a", "auto-7", { status: "active", nextDueAt: 1_797_000_000_000 }));
        const inserted = await Promise.all(Array.from({ length: 8 }, (_, index) => automations.insertJob(job("team-a", "job-" + index,
          { automationId: "auto-7", leaseId: "lease-" + index }))));
        expect(inserted.filter(Boolean).length).toBe(1);
        const advanced = await Promise.all(Array.from({ length: 8 }, () => automations.advanceSchedule("team-a", "auto-7", 1_797_000_000_000, 1_797_003_600_000)));
        expect(advanced.filter(Boolean).length).toBe(1);
        expect((await automations.schedule("team-a", "auto-7"))!.nextDueAt).toBe(1_797_003_600_000);

        const [stored] = await automations.jobs("team-a");
        expect(await automations.strandedJob("team-a", stored.leaseUntil - 1)).toBeNull();
        expect((await automations.strandedJob("team-a", stored.leaseUntil))!.id).toBe(stored.id);
        // A worker holding a stale lease cannot finish the job.
        expect(await automations.updateJob("team-a", stored.id, { states: ["running"], leaseId: "someone-else" }, { state: "failed" })).toBe(false);
        expect(await automations.updateJob("team-a", stored.id, { states: ["running"], leaseId: stored.leaseId }, { state: "waiting_approval",
          runId: "run-7", notification: "Two issues are stale.", actionIds: ["act-1"], refusals: [{ operation: "deleteRepo", reason: "write_not_allowed" }] }))
          .toBe(true);
        expect(await automations.job("team-a", stored.id)).toMatchObject({ state: "waiting_approval", runId: "run-7", notification: "Two issues are stale.",
          actionIds: ["act-1"], refusals: [{ operation: "deleteRepo", reason: "write_not_allowed" }] });
        expect(await automations.updateJob("team-a", stored.id, { states: ["approved", "uncertain"] }, { state: "delivered" })).toBe(false);
        expect(await automations.job("team-b", stored.id)).toBeNull();

        await automations.recordFixtureReceipt("team-a", stored.id, "first");
        await automations.recordFixtureReceipt("team-a", stored.id, "second");
        expect(await automations.fixtureReceipt("team-a", stored.id)).toBe("first");
        expect(await automations.fixtureReceipt("team-b", stored.id)).toBeNull();
      });
    });
  });
}

describe("store configuration", () => {
  test("reads MIVU_DATABASE_URL and refuses what it cannot use", () => {
    expect(storeConfig("/srv/app", undefined)).toMatchObject({ kind: "sqlite", file: join("/srv/app", ".mivu", "mivu.sqlite") });
    expect(storeConfig("/srv/app", "sqlite:data/mivu.db")).toMatchObject({ kind: "sqlite", file: join("/srv/app", "data/mivu.db") });
    expect(storeConfig("/srv/app", "sqlite:///var/lib/mivu.db")).toMatchObject({ kind: "sqlite", file: "/var/lib/mivu.db" });
    for (const [url, kind] of [["postgresql://u:p@db/app", "postgres"], ["mariadb://u:p@db/app", "mysql"], ["mysql://u:p@db/app", "mysql"],
      ["sqlserver://u:p@db/app", "mssql"], ["mongodb+srv://u:p@cluster.example.com/app", "mongodb"]] as const) {
      expect(storeConfig("/srv/app", url).kind).toBe(kind);
    }
    expect(() => storeConfig("/srv/app", "sqlite::memory:")).toThrow("file path");
    expect(() => storeConfig("/srv/app", "redis://cache")).toThrow("MIVU_DATABASE_URL");
  });
});
