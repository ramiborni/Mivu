import { sql, type Kysely } from "kysely";
import { describeStore, storeConfig, type StoreConfig } from "./config";
import { openKysely, type SqlKind } from "./sql/dialects";
import { sqlActions, type ActionTables } from "./sql/actions";
import { sqlAutomations, type AutomationTables } from "./sql/automations";
import { sqlDestinations, type DestinationTables } from "./sql/destinations";
import { sqlDocuments, type DocumentTables } from "./sql/documents";
import { migrateSql } from "./sql/migrations";
import type { Store } from "./types";

export type { Store } from "./types";
export { storeConfig, describeStore } from "./config";

type Tables = DestinationTables & ActionTables & AutomationTables & DocumentTables;
type Open = { store: Store; close: () => Promise<void>; applied: string[] };

function sqlStore(db: Kysely<Tables>, kind: SqlKind): Store {
  return { kind, destinations: sqlDestinations(db), actions: sqlActions(db), automations: sqlAutomations(db, kind), documents: sqlDocuments(db) };
}

/**
 * SQLite can answer "database is locked" at once, without waiting out its busy timeout, while another process is
 * setting up a new file (switching it to WAL, or recovering the WAL index). Migrations run in one transaction, so
 * trying again a few times is safe; other databases wait on their own locks.
 */
async function migrateWithRetry(db: Kysely<unknown>, kind: SqlKind, schema?: string) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await migrateSql(db, kind, schema);
    } catch (error) {
      if (kind !== "sqlite" || attempt >= 20 || !/database is locked/i.test((error as Error).message)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 25 * attempt));
    }
  }
}

async function openSql(config: Extract<StoreConfig, { kind: SqlKind }>): Promise<Open> {
  const connected = await openKysely<Tables>(config);
  const schema = "schema" in config ? config.schema : undefined;
  let db = connected;
  let applied: string[];
  try {
    if (schema) {
      // Created before the migration lock exists, so two first starts may race here: losing that race is fine as long
      // as the schema exists afterwards.
      const create = config.kind === "postgres" ? sql`create schema if not exists ${sql.id(schema)}`
        : sql`if schema_id(${schema}) is null exec(${"create schema " + schema})`;
      await create.execute(connected).catch(async (error) => {
        const found = await sql<{ name: string }>`select schema_name as name from information_schema.schemata where schema_name = ${schema}`.execute(connected);
        if (!found.rows.length) throw error;
      });
      db = connected.withSchema(schema);
    }
    applied = await migrateWithRetry(db as Kysely<unknown>, config.kind, schema);
  } catch (error) {
    await connected.destroy();
    throw error;
  }
  return { store: sqlStore(db, config.kind), close: () => connected.destroy(), applied };
}

async function open(config: StoreConfig): Promise<Open> {
  if (config.kind === "mongodb") {
    const { openMongoStore } = await import("./mongo/index");
    const store = await openMongoStore(config.url);
    return { store, close: () => store.client.close(), applied: store.applied };
  }
  return openSql(config);
}

/** Connections to server databases: one pool per URL for the life of the process. */
const pools = new Map<string, Promise<Open>>();

/**
 * SQLite connections, one per file, shared by every use in flight and closed when the last one ends. Sharing is what
 * keeps a process from deadlocking itself: bun:sqlite waits for a lock synchronously, so a second connection in the same
 * process would freeze the thread while the first held a transaction across an await. On one connection, Kysely queues
 * the work instead. Closing when idle lets a project folder be moved or deleted (Windows refuses to delete an open
 * file), and other processes still share the file through SQLite's own locking.
 */
const sqliteFiles = new Map<string, { opened: Promise<Open>; users: number }>();

async function withSqlite<T>(config: Extract<StoreConfig, { kind: "sqlite" }>, use: (store: Store) => Promise<T>) {
  let entry = sqliteFiles.get(config.key);
  if (!entry) {
    entry = { opened: open(config), users: 0 };
    sqliteFiles.set(config.key, entry);
  }
  entry.users++;
  try {
    return await use((await entry.opened).store);
  } finally {
    if (--entry.users === 0) {
      if (sqliteFiles.get(config.key) === entry) sqliteFiles.delete(config.key);
      await entry.opened.then((opened) => opened.close(), () => undefined);
    }
  }
}

/**
 * Runs `use` with the project's store, opening it (and bringing its schema up to date) if needed. This is the only
 * way into Mivu's data: no module opens a database itself.
 */
export async function withStore<T>(root: string, use: (store: Store) => Promise<T>): Promise<T> {
  const config = storeConfig(root);
  if (config.kind === "sqlite") return withSqlite(config, use);
  let pending = pools.get(config.key);
  if (!pending) {
    pending = open(config);
    pools.set(config.key, pending);
    // A failed connection is not kept, so the next use tries again.
    pending.catch(() => { if (pools.get(config.key) === pending) pools.delete(config.key); });
  }
  return use((await pending).store);
}

/** Closes every pooled connection: at shutdown, and between tests. */
export async function closeStores() {
  const opened = [...pools.values()];
  pools.clear();
  await Promise.allSettled(opened.map(async (pending) => (await pending).close()));
}

/**
 * Brings the project's database up to date on its own connection, for `mivu migrate`: the same migrations every start
 * applies, under the same lock. Returns the database (without its password) and the migrations applied now.
 */
export async function migrateStore(root: string) {
  const config = storeConfig(root);
  const opened = await open(config);
  try {
    return { database: describeStore(config), applied: opened.applied };
  } finally {
    await opened.close();
  }
}

/** For messages: which database the project uses, without its password. */
export const storeDescription = (root: string) => describeStore(storeConfig(root));
