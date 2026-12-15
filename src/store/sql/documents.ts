import type { Kysely, Transaction } from "kysely";
import { tablePrefix } from "../config";
import { nextSortKey } from "../sort-key";
import type { DocumentRecord, DocumentRepository, DocumentWrite } from "../types";
import { isUniqueViolation } from "./dialects";

type DocumentRow = { collection: string; workspace: string; id: string; record: string; version: number | string; sort_key: string };
export type DocumentTables = { mivu_documents: DocumentRow };

const documents = `${tablePrefix}documents` as const;
const toRecord = <T>(row: DocumentRow): DocumentRecord<T> => ({ collection: row.collection, workspace: row.workspace, id: row.id,
  record: JSON.parse(row.record), version: Number(row.version), cursor: row.sort_key });

/** Thrown inside a batch's transaction to roll it back when a precondition fails. */
class Precondition extends Error {}

type Db = Kysely<DocumentTables> | Transaction<DocumentTables>;

async function apply(db: Db, write: DocumentWrite) {
  const key = (query: any) => query.where("collection", "=", write.collection).where("workspace", "=", write.workspace).where("id", "=", write.id);
  if (write.op === "remove") return void await key(db.deleteFrom(documents)).execute();
  const record = JSON.stringify(write.record);
  if (write.op === "update") {
    const result = await key(db.updateTable(documents).set((eb) => ({ record, version: eb("version", "+", 1) })))
      .where("version", "=", write.version).executeTakeFirst();
    if (Number(result.numUpdatedRows) !== 1) throw new Precondition();
    return;
  }
  if (write.op === "put") {
    const result = await key(db.updateTable(documents).set((eb) => ({ record, version: eb("version", "+", 1) }))).executeTakeFirst();
    if (Number(result.numUpdatedRows) === 1) return;
  }
  try {
    await db.insertInto(documents).values({ collection: write.collection, workspace: write.workspace, id: write.id, record, version: 1, sort_key: nextSortKey() }).execute();
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    // A put that lost the race to insert overwrites the winner, as it would have a moment later. Inside a transaction
    // the failed insert has already aborted it on Postgres, so the batch fails instead of retrying.
    if (write.op === "put" && !db.isTransaction) return apply(db, write);
    if (write.op === "put") throw error;
    throw new Precondition();
  }
}

export function sqlDocuments(db: Kysely<DocumentTables>): DocumentRepository {
  return {
    async get(collection, workspace, id) {
      const row = await db.selectFrom(documents).selectAll().where("collection", "=", collection).where("workspace", "=", workspace)
        .where("id", "=", id).executeTakeFirst();
      return row ? toRecord(row) : null;
    },
    async list(collection, workspace, page = {}) {
      let query = db.selectFrom(documents).selectAll().where("collection", "=", collection).where("workspace", "=", workspace);
      if (page.after !== undefined) query = query.where("sort_key", "<", page.after);
      const rows = await query.orderBy("sort_key", "desc").execute();
      return (page.limit === undefined ? rows : rows.slice(0, page.limit)).map((row) => toRecord(row));
    },
    async workspaces(collection) {
      return (await db.selectFrom(documents).select("workspace").distinct().where("collection", "=", collection).execute()).map(({ workspace }) => workspace);
    },
    async insert(collection, workspace, id, record) {
      try { await apply(db, { op: "insert", collection, workspace, id, record }); return true; }
      catch (error) { if (error instanceof Precondition) return false; throw error; }
    },
    async put(collection, workspace, id, record) {
      await apply(db, { op: "put", collection, workspace, id, record });
    },
    async update(collection, workspace, id, version, record) {
      try { await apply(db, { op: "update", collection, workspace, id, version, record }); return true; }
      catch (error) { if (error instanceof Precondition) return false; throw error; }
    },
    async remove(collection, workspace, id) {
      await apply(db, { op: "remove", collection, workspace, id });
    },
    async write(writes) {
      if (!writes.length) return true;
      try {
        await db.transaction().execute(async (trx) => { for (const write of writes) await apply(trx, write); });
        return true;
      } catch (error) {
        if (error instanceof Precondition) return false;
        throw error;
      }
    },
  };
}
