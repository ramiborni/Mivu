import type { Kysely } from "kysely";
import { tablePrefix } from "../config";
import { nextSortKey } from "../sort-key";
import type { AutomationRecord, AutomationRepository, JobRecord } from "../types";
import { isUniqueViolation, type SqlKind } from "./dialects";

type AutomationRow = {
  id: string; workspace: string; owner: string; question: string; every_minutes: number; timezone: string; status: string;
  next_due_at: number | string | null; paused_reason: string | null; paused_at: string | null; writes: string;
  writes_approved_by: string | null; writes_approved_at: string | null; sort_key: string;
};
type JobRow = {
  id: string; workspace: string; automation_id: string; due_at: number | string; state: string; lease_id: string;
  lease_until: number | string; run_id: string | null; notification: string | null; decided_by: string | null;
  decided_at: string | null; receipt: string | null; action_ids: string; refusals: string; sort_key: string;
};
type ReceiptRow = { workspace: string; job_id: string; notification: string };
export type AutomationTables = { mivu_automations: AutomationRow; mivu_automation_jobs: JobRow; mivu_fixture_receipts: ReceiptRow };

const automations = `${tablePrefix}automations` as const;
const jobs = `${tablePrefix}automation_jobs` as const;
const receipts = `${tablePrefix}fixture_receipts` as const;
const epoch = (value: number | string | null) => value === null ? null : Number(value);

const toAutomation = (row: AutomationRow): AutomationRecord => ({
  id: row.id, workspace: row.workspace, owner: row.owner, question: row.question, everyMinutes: Number(row.every_minutes),
  timezone: "UTC", status: row.status as AutomationRecord["status"], nextDueAt: epoch(row.next_due_at),
  pausedReason: row.paused_reason, pausedAt: row.paused_at, writes: JSON.parse(row.writes),
  writesApprovedBy: row.writes_approved_by, writesApprovedAt: row.writes_approved_at,
});

const toJob = (row: JobRow): JobRecord => ({
  id: row.id, workspace: row.workspace, automationId: row.automation_id, dueAt: Number(row.due_at), state: row.state as JobRecord["state"],
  leaseId: row.lease_id, leaseUntil: Number(row.lease_until), runId: row.run_id, notification: row.notification,
  decidedBy: row.decided_by, decidedAt: row.decided_at, receipt: row.receipt,
  actionIds: JSON.parse(row.action_ids), refusals: JSON.parse(row.refusals),
});

function automationChange(change: Partial<AutomationRecord>) {
  const row: Partial<AutomationRow> = {};
  if (change.owner !== undefined) row.owner = change.owner;
  if (change.question !== undefined) row.question = change.question;
  if (change.everyMinutes !== undefined) row.every_minutes = change.everyMinutes;
  if (change.status !== undefined) row.status = change.status;
  if (change.nextDueAt !== undefined) row.next_due_at = change.nextDueAt;
  if (change.pausedReason !== undefined) row.paused_reason = change.pausedReason;
  if (change.pausedAt !== undefined) row.paused_at = change.pausedAt;
  if (change.writes !== undefined) row.writes = JSON.stringify(change.writes);
  if (change.writesApprovedBy !== undefined) row.writes_approved_by = change.writesApprovedBy;
  if (change.writesApprovedAt !== undefined) row.writes_approved_at = change.writesApprovedAt;
  return row;
}

function jobChange(change: Partial<JobRecord>) {
  const row: Partial<JobRow> = {};
  if (change.state !== undefined) row.state = change.state;
  if (change.leaseId !== undefined) row.lease_id = change.leaseId;
  if (change.leaseUntil !== undefined) row.lease_until = change.leaseUntil;
  if (change.runId !== undefined) row.run_id = change.runId;
  if (change.notification !== undefined) row.notification = change.notification;
  if (change.decidedBy !== undefined) row.decided_by = change.decidedBy;
  if (change.decidedAt !== undefined) row.decided_at = change.decidedAt;
  if (change.receipt !== undefined) row.receipt = change.receipt;
  if (change.actionIds !== undefined) row.action_ids = JSON.stringify(change.actionIds);
  if (change.refusals !== undefined) row.refusals = JSON.stringify(change.refusals);
  return row;
}

export function sqlAutomations(db: Kysely<AutomationTables>, kind: SqlKind): AutomationRepository {
  /** The first row only: SQL Server writes this as TOP, the others as LIMIT. */
  const first = <Q extends { top(n: number): Q; limit(n: number): Q }>(query: Q) => kind === "mssql" ? query.top(1) : query.limit(1);
  return {
    async insertSchedule(record) {
      await db.insertInto(automations).values({
        id: record.id, workspace: record.workspace, owner: record.owner, question: record.question, every_minutes: record.everyMinutes,
        timezone: record.timezone, status: record.status, next_due_at: record.nextDueAt, paused_reason: record.pausedReason,
        paused_at: record.pausedAt, writes: JSON.stringify(record.writes), writes_approved_by: record.writesApprovedBy,
        writes_approved_at: record.writesApprovedAt, sort_key: nextSortKey(),
      }).execute();
    },
    async schedule(workspace, id) {
      const row = await db.selectFrom(automations).selectAll().where("workspace", "=", workspace).where("id", "=", id).executeTakeFirst();
      return row ? toAutomation(row) : null;
    },
    async schedules(workspace) {
      return (await db.selectFrom(automations).selectAll().where("workspace", "=", workspace).orderBy("sort_key", "desc").execute()).map(toAutomation);
    },
    async updateSchedule(workspace, id, status, change) {
      let query = db.updateTable(automations).set(automationChange(change)).where("workspace", "=", workspace).where("id", "=", id);
      if (status !== null) query = query.where("status", "=", status);
      return Number((await query.executeTakeFirst()).numUpdatedRows) === 1;
    },
    async dueSchedule(workspace, now) {
      const query = db.selectFrom(automations).selectAll().where("workspace", "=", workspace).where("status", "=", "active")
        .where("next_due_at", "<=", now).orderBy("next_due_at").orderBy("id");
      const row = await first(query).executeTakeFirst();
      return row ? toAutomation(row) : null;
    },
    async advanceSchedule(workspace, id, from, to) {
      const result = await db.updateTable(automations).set({ next_due_at: to }).where("workspace", "=", workspace).where("id", "=", id)
        .where("status", "=", "active").where("next_due_at", "=", from).executeTakeFirst();
      return Number(result.numUpdatedRows) === 1;
    },

    async insertJob(record) {
      try {
        await db.insertInto(jobs).values({
          id: record.id, workspace: record.workspace, automation_id: record.automationId, due_at: record.dueAt, state: record.state,
          lease_id: record.leaseId, lease_until: record.leaseUntil, run_id: record.runId, notification: record.notification,
          decided_by: record.decidedBy, decided_at: record.decidedAt, receipt: record.receipt,
          action_ids: JSON.stringify(record.actionIds), refusals: JSON.stringify(record.refusals), sort_key: nextSortKey(),
        }).execute();
        return true;
      } catch (error) {
        if (isUniqueViolation(error)) return false;
        throw error;
      }
    },
    async job(workspace, id) {
      const row = await db.selectFrom(jobs).selectAll().where("workspace", "=", workspace).where("id", "=", id).executeTakeFirst();
      return row ? toJob(row) : null;
    },
    async jobs(workspace) {
      return (await db.selectFrom(jobs).selectAll().where("workspace", "=", workspace).orderBy("sort_key", "desc").execute()).map(toJob);
    },
    async strandedJob(workspace, now) {
      const query = db.selectFrom(jobs).selectAll().where("workspace", "=", workspace).where("state", "=", "running")
        .where("lease_until", "<=", now).orderBy("due_at").orderBy("id");
      const row = await first(query).executeTakeFirst();
      return row ? toJob(row) : null;
    },
    async updateJob(workspace, id, expected, change) {
      let query = db.updateTable(jobs).set(jobChange(change)).where("workspace", "=", workspace).where("id", "=", id)
        .where("state", "in", expected.states);
      if (expected.leaseId !== undefined) query = query.where("lease_id", "=", expected.leaseId);
      return Number((await query.executeTakeFirst()).numUpdatedRows) === 1;
    },
    async scheduledWorkspaces() {
      const active = await db.selectFrom(automations).select("workspace").distinct().where("status", "=", "active").execute();
      const running = await db.selectFrom(jobs).select("workspace").distinct().where("state", "=", "running").execute();
      return [...new Set([...active, ...running].map(({ workspace }) => workspace))];
    },

    async fixtureReceipt(workspace, jobId) {
      const row = await db.selectFrom(receipts).select("notification").where("workspace", "=", workspace).where("job_id", "=", jobId).executeTakeFirst();
      return row?.notification ?? null;
    },
    async recordFixtureReceipt(workspace, jobId, notification) {
      try { await db.insertInto(receipts).values({ workspace, job_id: jobId, notification }).execute(); }
      catch (error) { if (!isUniqueViolation(error)) throw error; }
    },
  };
}
