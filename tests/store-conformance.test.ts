import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { closeStores, withStore, type Store } from "../src/store";
import { storeConfig } from "../src/store/config";
import { openKysely } from "../src/store/sql/dialects";
import type { DestinationRecord } from "../src/store/types";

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

type Target = { name: string; url: string | null };
const targets: Target[] = [{ name: "sqlite", url: null }, ...listed.map((url) => ({ name: new URL(url).protocol.replace(":", ""), url }))];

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

for (const target of targets) {
  describe("store conformance: " + target.name, () => {
    let root: string;
    let drop: (() => Promise<void>) | undefined;
    let reachable = true;
    const previous = process.env.MIVU_DATABASE_URL;
    const use = <T>(work: (store: Store) => Promise<T>) => withStore(root, work);

    beforeAll(async () => {
      root = mkdtempSync(join(tmpdir(), "mivu-store-"));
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
