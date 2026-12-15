import type { ClientSession, Db, MongoClient } from "mongodb";
import { ToolError } from "../../http-tool";
import { tablePrefix } from "../config";
import { nextSortKey } from "../sort-key";
import type { ActionChange, ActionRecord, ActionRepository, DocumentRecord, DocumentRepository, DocumentWrite, AutomationRecord, AutomationRepository, DeliveryRecord, DestinationRecord,
  DestinationRepository, JobRecord, ScheduleRouteRecord, Store } from "../types";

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
  {
    name: "0002_actions_and_automations",
    async up(db) {
      await db.collection(c("actions")).createIndex({ workspace: 1, state: 1 });
      await db.collection(c("actions")).createIndex({ workspace: 1, operation: 1, method: 1 });
      await db.collection(c("actions")).createIndex({ workspace: 1, "origin.automationId": 1, state: 1 });
      await db.collection(c("actions")).createIndex({ workspace: 1, createdAt: -1, sortKey: -1 });
      await db.collection(c("automations")).createIndex({ workspace: 1, status: 1, nextDueAt: 1 });
      await db.collection(c("automation_jobs")).createIndex({ workspace: 1, automationId: 1, dueAt: 1 }, { unique: true });
      await db.collection(c("automation_jobs")).createIndex({ workspace: 1, state: 1 });
      await db.collection(c("fixture_receipts")).createIndex({ workspace: 1, jobId: 1 }, { unique: true });
    },
  },
  {
    name: "0003_documents",
    async up(db) {
      await db.collection(c("documents")).createIndex({ collection: 1, workspace: 1, id: 1 }, { unique: true });
      await db.collection(c("documents")).createIndex({ collection: 1, workspace: 1, sortKey: -1 });
    },
  },
];

/**
 * Applies pending migrations under a lock document, so several processes starting at once apply each one once. A lock
 * left by a process that died expires after a minute.
 */
async function migrateMongo(db: Db): Promise<string[]> {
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
    const now: string[] = [];
    for (const migration of migrations) {
      if (done.has(migration.name)) continue;
      await migration.up(db);
      await applied.insertOne({ _id: migration.name, appliedAt: new Date().toISOString() });
      now.push(migration.name);
    }
    return now;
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
 * The body, receipt and reconciliation hold JSON written by the model and the host, whose keys may start with `$` or
 * contain dots, which MongoDB refuses or reads as paths. They are kept as JSON text, as in SQL, and parsed when read.
 */
type Opaque = "body" | "receipt" | "reconciliation";
type ActionDoc = Omit<ActionRecord, "id" | Opaque> & { _id: string; sortKey: string } & { [K in Opaque]: string | null };
const text = (value: unknown) => value === null || value === undefined ? null : JSON.stringify(value);
const fromText = (value: string | null) => value === null ? null : JSON.parse(value);
const toAction = ({ _id, sortKey, body, receipt, reconciliation, ...doc }: ActionDoc): ActionRecord =>
  ({ id: _id, ...doc, body: fromText(body), receipt: fromText(receipt), reconciliation: fromText(reconciliation) });
/** A change in its stored form: the opaque fields as text. */
function actionChange(change: ActionChange) {
  const { body, receipt, reconciliation, ...rest } = change as ActionChange & { body?: unknown };
  return { ...rest, ...(receipt !== undefined ? { receipt: text(receipt) } : {}), ...(reconciliation !== undefined ? { reconciliation: text(reconciliation) } : {}) };
}

function mongoActions(db: Db): ActionRepository {
  const actions = db.collection<ActionDoc>(c("actions"));
  return {
    async insert({ id, body, receipt, reconciliation, ...record }) {
      await actions.insertOne({ _id: id, ...record, body: text(body), receipt: text(receipt), reconciliation: text(reconciliation), sortKey: nextSortKey() });
    },
    async get(workspace, id) {
      const doc = await actions.findOne({ _id: id, workspace });
      return doc ? toAction(doc) : null;
    },
    async list(workspace) {
      return (await actions.find({ workspace }).sort({ createdAt: -1, sortKey: -1 }).toArray()).map(toAction);
    },
    async expire(workspace, now) {
      await actions.updateMany({ workspace, state: "pending", expiresAt: { $lte: now } }, { $set: { state: "expired" } });
    },
    async sameRequest(workspace, request, now, doneSince) {
      return (await actions.find({ workspace, operation: request.operation, method: request.method, path: request.path, $or: [
        { state: { $in: ["pending", "executing"] }, expiresAt: { $gt: now } },
        { state: "done", decidedAt: { $gte: doneSince } },
      ] }).sort({ createdAt: 1, sortKey: 1 }).toArray()).map(toAction);
    },
    async update(workspace, id, expected, change) {
      const filter = { _id: id, workspace, state: expected.state, ...(expected.unexpiredAt !== undefined ? { expiresAt: { $gt: expected.unexpiredAt } } : {}) };
      return (await actions.updateOne(filter, { $set: actionChange(change) })).matchedCount === 1;
    },
    async countPending(workspace, automationId, now) {
      return actions.countDocuments({ workspace, "origin.automationId": automationId, state: "pending", expiresAt: { $gt: now } });
    },
  };
}

type AutomationDoc = Omit<AutomationRecord, "id"> & { _id: string; sortKey: string };
type JobDoc = Omit<JobRecord, "id"> & { _id: string; sortKey: string };
const toAutomation = ({ _id, sortKey, ...doc }: AutomationDoc): AutomationRecord => ({ id: _id, ...doc });
const toJob = ({ _id, sortKey, ...doc }: JobDoc): JobRecord => ({ id: _id, ...doc });

function mongoAutomations(db: Db): AutomationRepository {
  const automations = db.collection<AutomationDoc>(c("automations"));
  const jobs = db.collection<JobDoc>(c("automation_jobs"));
  const receipts = db.collection<{ workspace: string; jobId: string; notification: string }>(c("fixture_receipts"));
  return {
    async insertSchedule({ id, ...record }) {
      await automations.insertOne({ _id: id, ...record, sortKey: nextSortKey() });
    },
    async schedule(workspace, id) {
      const doc = await automations.findOne({ _id: id, workspace });
      return doc ? toAutomation(doc) : null;
    },
    async schedules(workspace) {
      return (await automations.find({ workspace }).sort({ sortKey: -1 }).toArray()).map(toAutomation);
    },
    async updateSchedule(workspace, id, status, change) {
      return (await automations.updateOne({ _id: id, workspace, ...(status !== null ? { status } : {}) }, { $set: change })).matchedCount === 1;
    },
    async dueSchedule(workspace, now) {
      const [doc] = await automations.find({ workspace, status: "active", nextDueAt: { $ne: null, $lte: now } })
        .sort({ nextDueAt: 1, _id: 1 }).limit(1).toArray();
      return doc ? toAutomation(doc) : null;
    },
    async advanceSchedule(workspace, id, from, to) {
      return (await automations.updateOne({ _id: id, workspace, status: "active", nextDueAt: from }, { $set: { nextDueAt: to } })).matchedCount === 1;
    },

    async insertJob({ id, ...record }) {
      try {
        await jobs.insertOne({ _id: id, ...record, sortKey: nextSortKey() });
        return true;
      } catch (error) {
        if (duplicate(error)) return false;
        throw error;
      }
    },
    async job(workspace, id) {
      const doc = await jobs.findOne({ _id: id, workspace });
      return doc ? toJob(doc) : null;
    },
    async jobs(workspace) {
      return (await jobs.find({ workspace }).sort({ sortKey: -1 }).toArray()).map(toJob);
    },
    async strandedJob(workspace, now) {
      const [doc] = await jobs.find({ workspace, state: "running", leaseUntil: { $lte: now } }).sort({ dueAt: 1, _id: 1 }).limit(1).toArray();
      return doc ? toJob(doc) : null;
    },
    async updateJob(workspace, id, expected, change) {
      const filter = { _id: id, workspace, state: { $in: expected.states }, ...(expected.leaseId !== undefined ? { leaseId: expected.leaseId } : {}) };
      return (await jobs.updateOne(filter, { $set: change })).matchedCount === 1;
    },
    async scheduledWorkspaces() {
      const active = await automations.distinct("workspace", { status: "active" });
      const running = await jobs.distinct("workspace", { state: "running" });
      return [...new Set([...active, ...running])];
    },

    async fixtureReceipt(workspace, jobId) {
      return (await receipts.findOne({ workspace, jobId }))?.notification ?? null;
    },
    async recordFixtureReceipt(workspace, jobId, notification) {
      try { await receipts.insertOne({ workspace, jobId, notification }); }
      catch (error) { if (!duplicate(error)) throw error; }
    },
  };
}

/** A document's record is JSON text, so keys starting with `$` or holding dots are kept exactly. */
type Doc = { collection: string; workspace: string; id: string; record: string; version: number; sortKey: string };
const toDocument = <T>(doc: Doc): DocumentRecord<T> => ({ collection: doc.collection, workspace: doc.workspace, id: doc.id,
  record: JSON.parse(doc.record), version: doc.version, cursor: doc.sortKey });
class Precondition extends Error {}

function mongoDocuments(client: MongoClient, db: Db): DocumentRepository {
  const documents = db.collection<Doc>(c("documents"));
  async function apply(write: DocumentWrite, session?: ClientSession) {
    const key = { collection: write.collection, workspace: write.workspace, id: write.id };
    if (write.op === "remove") return void await documents.deleteOne(key, { session });
    const record = JSON.stringify(write.record);
    if (write.op === "update") {
      const result = await documents.updateOne({ ...key, version: write.version }, { $set: { record }, $inc: { version: 1 } }, { session });
      if (result.matchedCount !== 1) throw new Precondition();
      return;
    }
    if (write.op === "put") {
      await documents.updateOne(key, { $set: { record }, $inc: { version: 1 }, $setOnInsert: { sortKey: nextSortKey() } }, { upsert: true, session });
      return;
    }
    try { await documents.insertOne({ ...key, record, version: 1, sortKey: nextSortKey() }, { session }); }
    catch (error) { if (duplicate(error)) throw new Precondition(); throw error; }
  }
  const attempt = async (work: () => Promise<void>) => {
    try { await work(); return true; } catch (error) { if (error instanceof Precondition) return false; throw error; }
  };
  return {
    async get(collection, workspace, id) {
      const doc = await documents.findOne({ collection, workspace, id });
      return doc ? toDocument(doc) : null;
    },
    async list(collection, workspace, page = {}) {
      const cursor = documents.find({ collection, workspace, ...(page.after !== undefined ? { sortKey: { $lt: page.after } } : {}) }).sort({ sortKey: -1 });
      if (page.limit !== undefined) cursor.limit(page.limit);
      return (await cursor.toArray()).map((doc) => toDocument(doc));
    },
    async workspaces(collection) {
      return documents.distinct("workspace", { collection });
    },
    insert: (collection, workspace, id, record) => attempt(() => apply({ op: "insert", collection, workspace, id, record })),
    async put(collection, workspace, id, record) { await apply({ op: "put", collection, workspace, id, record }); },
    update: (collection, workspace, id, version, record) => attempt(() => apply({ op: "update", collection, workspace, id, version, record })),
    async remove(collection, workspace, id) { await apply({ op: "remove", collection, workspace, id }); },
    async write(writes) {
      if (!writes.length) return true;
      const session = client.startSession();
      try {
        return await attempt(() => session.withTransaction(async () => { for (const write of writes) await apply(write, session); }).then(() => undefined));
      } finally { await session.endSession(); }
    },
  };
}

/**
 * Connects to MongoDB 6 or later and applies migrations. The database is the URL's path, or `mivu` when it has none.
 * Later areas need multi-document transactions, so the deployment must be a replica set (a single-node one is enough).
 */
export async function openMongoStore(url: string): Promise<Store & { client: MongoClient; applied: string[] }> {
  const { MongoClient } = await import("mongodb");
  const client = new MongoClient(url, { serverSelectionTimeoutMS: 10_000 });
  await client.connect();
  let name = "mivu";
  try { name = decodeURIComponent(new URL(url).pathname.replace(/^\//, "")) || name; } catch { /* keep the default */ }
  const db = client.db(name);
  let applied: string[];
  try {
    applied = await migrateMongo(db);
  } catch (error) {
    await client.close();
    throw error;
  }
  return { kind: "mongodb", client, applied, destinations: mongoDestinations(db), actions: mongoActions(db), automations: mongoAutomations(db),
    documents: mongoDocuments(client, db) };
}
