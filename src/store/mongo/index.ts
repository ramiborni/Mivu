import type { Db, MongoClient } from "mongodb";
import { ToolError } from "../../http-tool";
import { tablePrefix } from "../config";
import type { DeliveryRecord, DestinationRecord, DestinationRepository, ScheduleRouteRecord, Store } from "../types";

const c = (name: string) => tablePrefix + name;
const duplicate = (error: unknown) => (error as { code?: unknown } | null)?.code === 11000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Every schema change, in order, as for SQL. MongoDB needs no columns, only collections and their indexes. */
const migrations: { name: string; up: (db: Db) => Promise<void> }[] = [
  {
    name: "0001_destinations",
    async up(db) {
      await db.collection(c("webhook_destinations")).createIndex({ workspace: 1, name: 1 }, { unique: true });
      await db.collection(c("webhook_deliveries")).createIndex({ workspace: 1, destination: 1, event: 1, subject: 1 }, { unique: true });
      await db.collection(c("webhook_deliveries")).createIndex({ workspace: 1, event: 1, state: 1 });
      await db.collection(c("schedule_routes")).createIndex({ workspace: 1, automationId: 1 }, { unique: true });
    },
  },
];

/**
 * Applies pending migrations under a lock document, so several processes starting at once apply each one once. A lock
 * left by a process that died expires after a minute.
 */
async function migrateMongo(db: Db) {
  const locks = db.collection<{ _id: string; until: number }>(c("migrations_lock"));
  const applied = db.collection<{ _id: string; appliedAt: string }>(c("migrations"));
  const deadline = Date.now() + 120_000;
  for (;;) {
    try {
      await locks.insertOne({ _id: "lock", until: Date.now() + 60_000 });
      break;
    } catch (error) {
      if (!duplicate(error)) throw error;
      await locks.deleteOne({ _id: "lock", until: { $lt: Date.now() } });
      if (Date.now() > deadline) throw new ToolError("store_migration_failed", "Another process holds the migration lock.");
      await sleep(100);
    }
  }
  try {
    const done = new Set((await applied.find().toArray()).map(({ _id }) => _id));
    for (const migration of migrations) {
      if (done.has(migration.name)) continue;
      await migration.up(db);
      await applied.insertOne({ _id: migration.name, appliedAt: new Date().toISOString() });
    }
  } finally {
    await locks.deleteOne({ _id: "lock" });
  }
}

type DestinationDoc = DestinationRecord & { _id?: unknown };
type DeliveryDoc = Omit<DeliveryRecord, "id"> & { _id: string };
type RouteDoc = ScheduleRouteRecord & { workspace: string; automationId: string };

const toDestination = ({ _id, ...doc }: DestinationDoc): DestinationRecord => doc;
const toDelivery = ({ _id, ...doc }: DeliveryDoc): DeliveryRecord => ({ id: _id, ...doc });

function mongoDestinations(db: Db): DestinationRepository {
  const destinations = db.collection<DestinationDoc>(c("webhook_destinations"));
  const deliveries = db.collection<DeliveryDoc>(c("webhook_deliveries"));
  const routes = db.collection<RouteDoc>(c("schedule_routes"));
  const findDelivery = (workspace: string, destination: string, event: string, subject: string) =>
    deliveries.findOne({ workspace, destination, event, subject });
  return {
    async list(workspace) {
      return (await destinations.find({ workspace }).sort({ name: 1 }).toArray()).map(toDestination);
    },
    async get(workspace, name) {
      const doc = await destinations.findOne({ workspace, name });
      return doc ? toDestination(doc) : null;
    },
    async insert(record) {
      try {
        await destinations.insertOne({ ...record });
        return true;
      } catch (error) {
        if (duplicate(error)) return false;
        throw error;
      }
    },
    async remove(workspace, name) {
      await destinations.deleteOne({ workspace, name });
    },
    async rotate(workspace, name, secret, previousSecret, previousSecretExpiresAt) {
      await destinations.updateOne({ workspace, name }, { $set: { secret, previousSecret, previousSecretExpiresAt } });
    },

    async ensureDelivery(workspace, destination, event, subject, id) {
      const existing = await findDelivery(workspace, destination, event, subject);
      if (existing) return toDelivery(existing);
      try {
        await deliveries.insertOne({ _id: id, workspace, destination, event, subject, state: "pending", attempts: 0,
          lastStatus: null, lastError: null, lastAttemptAt: null, nextAttemptAt: null });
      } catch (error) {
        if (!duplicate(error)) throw error;
      }
      return toDelivery((await findDelivery(workspace, destination, event, subject))!);
    },
    async delivery(id) {
      const doc = await deliveries.findOne({ _id: id });
      return doc ? toDelivery(doc) : null;
    },
    async claimDelivery(id, expected, next) {
      const result = await deliveries.updateOne(
        { _id: id, state: expected.state, attempts: expected.attempts, nextAttemptAt: expected.nextAttemptAt },
        { $set: { state: next.state, nextAttemptAt: next.nextAttemptAt } });
      return result.matchedCount === 1;
    },
    async recordAttempt(id, fields) {
      await deliveries.updateOne({ _id: id }, { $set: fields });
    },
    async retrying(workspace, event) {
      return (await deliveries.find({ workspace, event, state: "retrying" }).sort({ nextAttemptAt: 1, _id: 1 }).toArray())
        .map(({ destination, subject, nextAttemptAt }) => ({ destination, subject, nextAttemptAt }));
    },
    async drop(workspace, destination, event, subject, reason) {
      await deliveries.updateOne({ workspace, destination, event, subject, state: "retrying" },
        { $set: { state: "failed", lastError: reason, nextAttemptAt: null } });
    },

    async route(workspace, automationId) {
      const doc = await routes.findOne({ workspace, automationId });
      return doc ? { destination: doc.destination, proposed: doc.proposed, proposedBy: doc.proposedBy } : null;
    },
    async proposeRoute(workspace, automationId, proposed, proposedBy) {
      const upsert = () => routes.updateOne({ workspace, automationId },
        { $set: { proposed, proposedBy }, $setOnInsert: { destination: null } }, { upsert: true });
      // Two first proposals at once can both try to insert; the loser's retry updates the winner's document.
      try { await upsert(); }
      catch (error) { if (!duplicate(error)) throw error; await upsert(); }
    },
    async approveRoute(workspace, automationId) {
      const doc = await routes.findOne({ workspace, automationId });
      if (!doc || doc.proposed === null) return;
      await routes.updateOne({ workspace, automationId, proposed: doc.proposed },
        { $set: { destination: doc.proposed === "" ? null : doc.proposed, proposed: null, proposedBy: null } });
    },
  };
}

/**
 * Connects to MongoDB 6 or later and applies migrations. The database is the URL's path, or `mivu` when it has none.
 * Later areas need multi-document transactions, so the deployment must be a replica set (a single-node one is enough).
 */
export async function openMongoStore(url: string): Promise<Store & { client: MongoClient }> {
  const { MongoClient } = await import("mongodb");
  const client = new MongoClient(url, { serverSelectionTimeoutMS: 10_000 });
  await client.connect();
  let name = "mivu";
  try { name = decodeURIComponent(new URL(url).pathname.replace(/^\//, "")) || name; } catch { /* keep the default */ }
  const db = client.db(name);
  try {
    await migrateMongo(db);
  } catch (error) {
    await client.close();
    throw error;
  }
  return { kind: "mongodb", client, destinations: mongoDestinations(db) };
}
