import type { Kysely } from "kysely";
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
type Open = { store: Store; close: () => Promise<void> };

function sqlStore(db: Kysely<Tables>, kind: SqlKind): Store {
  return { kind, destinations: sqlDestinations(db), actions: sqlActions(db), automations: sqlAutomations(db, kind), documents: sqlDocuments(db) };
}

async function openSql(config: Extract<StoreConfig, { kind: SqlKind }>): Promise<Open> {
  const db = await openKysely<Tables>(config);
  try {
    await migrateSql(db as Kysely<unknown>, config.kind);
  } catch (error) {
    await db.destroy();
    throw error;
  }
  return { store: sqlStore(db, config.kind), close: () => db.destroy() };
}

async function open(config: StoreConfig): Promise<Open> {
  if (config.kind === "mongodb") {
    const { openMongoStore } = await import("./mongo/index");
    const store = await openMongoStore(config.url);
    return { store, close: () => store.client.close() };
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

/** For messages: which database the project uses, without its password. */
export const storeDescription = (root: string) => describeStore(storeConfig(root));
