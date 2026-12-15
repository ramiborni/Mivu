import type { Kysely } from "kysely";
import { tablePrefix } from "../config";
import { nextSortKey } from "../sort-key";
import type { ActionChange, ActionRecord, ActionRepository } from "../types";

type ActionRow = {
  id: string; workspace: string; run_id: string; operation: string; method: string; path: string; path_args: string;
  body: string | null; risk: string; reviewer_required: number; requested_by: string; approval_digest: string; state: string;
  created_at: string; expires_at: string; decided_by: string | null; decided_at: string | null; note: string | null;
  receipt: string | null; reconciliation: string | null; duplicate_of: string; origin_automation_id: string | null;
  origin_job_id: string | null; sort_key: string;
};
export type ActionTables = { mivu_actions: ActionRow };

const actions = `${tablePrefix}actions` as const;
const json = (value: unknown) => value === null || value === undefined ? null : JSON.stringify(value);
const parsed = <T>(value: string | null): T | null => value === null ? null : JSON.parse(value);

const toRecord = (row: ActionRow): ActionRecord => ({
  id: row.id, workspace: row.workspace, runId: row.run_id, operation: row.operation, method: row.method as ActionRecord["method"],
  path: row.path, pathArgs: JSON.parse(row.path_args), body: parsed(row.body), risk: row.risk as ActionRecord["risk"],
  reviewerRequired: Number(row.reviewer_required) === 1, requestedBy: row.requested_by, approvalDigest: row.approval_digest,
  state: row.state as ActionRecord["state"], createdAt: row.created_at, expiresAt: row.expires_at, decidedBy: row.decided_by,
  decidedAt: row.decided_at, note: row.note, receipt: parsed(row.receipt), reconciliation: parsed(row.reconciliation),
  duplicateOf: JSON.parse(row.duplicate_of),
  origin: row.origin_automation_id === null ? null : { automationId: row.origin_automation_id, jobId: row.origin_job_id! },
});

/** The columns a change touches, in their stored form. */
function changeRow(change: ActionChange) {
  const row: Partial<ActionRow> = {};
  if (change.state !== undefined) row.state = change.state;
  if (change.decidedBy !== undefined) row.decided_by = change.decidedBy;
  if (change.decidedAt !== undefined) row.decided_at = change.decidedAt;
  if (change.note !== undefined) row.note = change.note;
  if (change.receipt !== undefined) row.receipt = json(change.receipt);
  if (change.reconciliation !== undefined) row.reconciliation = json(change.reconciliation);
  return row;
}

export function sqlActions(db: Kysely<ActionTables>): ActionRepository {
  return {
    async insert(record) {
      await db.insertInto(actions).values({
        id: record.id, workspace: record.workspace, run_id: record.runId, operation: record.operation, method: record.method,
        path: record.path, path_args: JSON.stringify(record.pathArgs), body: json(record.body), risk: record.risk,
        reviewer_required: record.reviewerRequired ? 1 : 0, requested_by: record.requestedBy, approval_digest: record.approvalDigest,
        state: record.state, created_at: record.createdAt, expires_at: record.expiresAt, decided_by: record.decidedBy,
        decided_at: record.decidedAt, note: record.note, receipt: json(record.receipt), reconciliation: json(record.reconciliation),
        duplicate_of: JSON.stringify(record.duplicateOf), origin_automation_id: record.origin?.automationId ?? null,
        origin_job_id: record.origin?.jobId ?? null, sort_key: nextSortKey(),
      }).execute();
    },
    async get(workspace, id) {
      const row = await db.selectFrom(actions).selectAll().where("workspace", "=", workspace).where("id", "=", id).executeTakeFirst();
      return row ? toRecord(row) : null;
    },
    async list(workspace) {
      return (await db.selectFrom(actions).selectAll().where("workspace", "=", workspace)
        .orderBy("created_at", "desc").orderBy("sort_key", "desc").execute()).map(toRecord);
    },
    async expire(workspace, now) {
      await db.updateTable(actions).set({ state: "expired" })
        .where("workspace", "=", workspace).where("state", "=", "pending").where("expires_at", "<=", now).execute();
    },
    async sameRequest(workspace, request, now, doneSince) {
      return (await db.selectFrom(actions).selectAll()
        .where("workspace", "=", workspace).where("operation", "=", request.operation)
        .where("method", "=", request.method).where("path", "=", request.path)
        .where((eb) => eb.or([
          eb.and([eb("state", "in", ["pending", "executing"]), eb("expires_at", ">", now)]),
          eb.and([eb("state", "=", "done"), eb("decided_at", ">=", doneSince)]),
        ]))
        .orderBy("created_at").orderBy("sort_key").execute()).map(toRecord);
    },
    async update(workspace, id, expected, change) {
      let query = db.updateTable(actions).set(changeRow(change))
        .where("workspace", "=", workspace).where("id", "=", id).where("state", "=", expected.state);
      if (expected.unexpiredAt !== undefined) query = query.where("expires_at", ">", expected.unexpiredAt);
      return Number((await query.executeTakeFirst()).numUpdatedRows) === 1;
    },
    async countPending(workspace, automationId, now) {
      const row = await db.selectFrom(actions).select((eb) => eb.fn.countAll<number | string>().as("count"))
        .where("workspace", "=", workspace).where("origin_automation_id", "=", automationId)
        .where("state", "=", "pending").where("expires_at", ">", now).executeTakeFirst();
      return Number(row?.count ?? 0);
    },
  };
}
