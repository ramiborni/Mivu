import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { ToolError } from "./http-tool";
import { clock } from "./clock";

type Automation = {
  id: string; workspace: string; owner: string; question: string; everyMinutes: number;
  timezone: "UTC";
  /** `paused`: the schedule stopped itself (see `pausedReason`) and is not run until its owner or a reviewer resumes it. */
  status: "draft" | "active" | "paused"; nextDueAt: number | null;
  pausedReason: string | null; pausedAt: string | null;
  /** The reviewed write allowlist: operations this schedule's runs may propose. Empty means read-only. */
  writes: string[];
  /** The reviewer whose activation approved `writes`; cleared whenever the allowlist changes. */
  writesApprovedBy: string | null; writesApprovedAt: string | null;
};
type AutomationRow = Omit<Automation, "writes"> & { writes: string | null };
export type JobState = "running" | "waiting_approval" | "actions_proposed" | "failed" | "approved" | "rejected" | "delivered" | "uncertain";
/** Job states whose delivery a reviewer may reconcile. */
export const reconcilableJobStates: readonly JobState[] = ["approved", "uncertain"];
type Job = {
  id: string; workspace: string; automationId: string; dueAt: number; state: JobState;
  leaseId: string; leaseUntil: number; runId: string | null; notification: string | null;
  decidedBy: string | null; decidedAt: string | null; receipt: string | null;
  /** Pending actions the job's run proposed through the schedule's allowlist. */
  actionIds: string[];
  /** Writes the run tried that were refused, with why. Nothing was created for them. */
  refusals: JobRefusal[];
};
export type JobRefusal = { operation: string; reason: string };
type JobRow = Omit<Job, "actionIds" | "refusals"> & { actionIds: string | null; refusals: string | null };
const toAutomation = (row: AutomationRow): Automation => ({ ...row, writes: row.writes ? JSON.parse(row.writes) : [] });
const toJob = (row: JobRow): Job => ({ ...row, actionIds: row.actionIds ? JSON.parse(row.actionIds) : [],
  refusals: row.refusals ? JSON.parse(row.refusals) : [] });

/**
 * The one check for whether a schedule may run. Only active schedules run: drafts never do, and a paused
 * schedule (#41) must fail this check too. The claim query below mirrors it in SQL (`status = 'active'`).
 */
export function isRunnable(schedule: { status: string }) {
  return schedule.status === "active";
}

/** Workspaces holding at least one runnable schedule or a running job, for the runtime scheduler's sweep. */
export function scheduledWorkspaces(root: string): string[] {
  const db = new Database(join(root, ".mivu", "operations.sqlite"), { create: true });
  try {
    db.run("PRAGMA busy_timeout = 5000");
    const tables = db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('automations', 'automation_jobs')").all();
    if (tables.length < 2) return [];
    return db.query<{ workspace: string }, []>("SELECT workspace FROM automations WHERE status = 'active' " +
      "UNION SELECT workspace FROM automation_jobs WHERE state = 'running'").all().map(({ workspace }) => workspace);
  } finally {
    db.close();
  }
}

export function openOperations(root: string, workspace: string) {
  const db = new Database(join(root, ".mivu", "operations.sqlite"), { create: true });
  db.run("PRAGMA busy_timeout = 5000");
  db.run("CREATE TABLE IF NOT EXISTS agent_runs (id TEXT PRIMARY KEY, workspace TEXT NOT NULL, trace TEXT NOT NULL)");
  db.run("CREATE TABLE IF NOT EXISTS automations (id TEXT PRIMARY KEY, workspace TEXT NOT NULL, owner TEXT NOT NULL, " +
    "question TEXT NOT NULL, everyMinutes INTEGER NOT NULL, timezone TEXT NOT NULL DEFAULT 'UTC', " +
    "status TEXT NOT NULL DEFAULT 'draft', nextDueAt INTEGER)");
  // Prototype databases stored an order ID; keep them readable as a question column.
  const columns = db.query<{ name: string }, []>("PRAGMA table_info(automations)").all().map(({ name }) => name);
  if (columns.includes("orderId") && !columns.includes("question")) {
    db.run("ALTER TABLE automations RENAME COLUMN orderId TO question");
  }
  db.run("CREATE TABLE IF NOT EXISTS automation_jobs (id TEXT PRIMARY KEY, workspace TEXT NOT NULL, " +
    "automationId TEXT NOT NULL, dueAt INTEGER NOT NULL, state TEXT NOT NULL, leaseId TEXT NOT NULL, " +
    "leaseUntil INTEGER NOT NULL, runId TEXT, notification TEXT, decidedBy TEXT, decidedAt TEXT, receipt TEXT, " +
    "UNIQUE(workspace, automationId, dueAt))");
  // Columns added in 0.3 are nullable, so older databases gain them in place.
  const addColumns = (table: string, wanted: string[]) => {
    const have = db.query<{ name: string }, []>("PRAGMA table_info(" + table + ")").all().map(({ name }) => name);
    for (const name of wanted) if (!have.includes(name)) db.run("ALTER TABLE " + table + " ADD COLUMN " + name + " TEXT");
  };
  addColumns("automations", ["writes", "writesApprovedBy", "writesApprovedAt", "pausedReason", "pausedAt"]);
  addColumns("automation_jobs", ["actionIds", "refusals"]);

  function automation(id: string) {
    const row = db.query<AutomationRow, [string, string]>("SELECT * FROM automations WHERE workspace = ? AND id = ?").get(workspace, id);
    if (!row) throw new ToolError("automation_not_found", "No automation with this ID is visible in the workspace.");
    return toAutomation(row);
  }

  function job(id: string) {
    const row = db.query<JobRow, [string, string]>("SELECT * FROM automation_jobs WHERE workspace = ? AND id = ?").get(workspace, id);
    if (!row) throw new ToolError("job_not_found", "No job with this ID is visible in the workspace.");
    return toJob(row);
  }

  const claim = db.transaction(() => {
    const now = clock.now();
    const leaseId = randomUUID();
    const leaseUntil = now + 120_000;
    const stranded = db.query<JobRow, [string, number]>(
      "SELECT * FROM automation_jobs WHERE workspace = ? AND state = 'running' AND leaseUntil <= ? ORDER BY dueAt LIMIT 1",
    ).get(workspace, now);
    if (stranded) {
      db.run("UPDATE automation_jobs SET leaseId = ?, leaseUntil = ? WHERE workspace = ? AND id = ?",
        [leaseId, leaseUntil, workspace, stranded.id]);
      return job(stranded.id);
    }
    // Runnable schedules only: keep this in step with isRunnable (paused schedules must not match).
    const due = db.query<AutomationRow, [string, number]>(
      "SELECT * FROM automations WHERE workspace = ? AND status = 'active' AND nextDueAt <= ? ORDER BY nextDueAt LIMIT 1",
    ).get(workspace, now);
    if (!due || due.nextDueAt === null) return null;
    const id = randomUUID();
    const interval = due.everyMinutes * 60_000;
    const next = due.nextDueAt + (Math.floor((now - due.nextDueAt) / interval) + 1) * interval;
    db.run("UPDATE automations SET nextDueAt = ? WHERE workspace = ? AND id = ?", [next, workspace, due.id]);
    db.run("INSERT INTO automation_jobs (id, workspace, automationId, dueAt, state, leaseId, leaseUntil) " +
      "VALUES (?, ?, ?, ?, 'running', ?, ?)", [id, workspace, due.id, due.nextDueAt, leaseId, leaseUntil]);
    return job(id);
  });

  /** Starts one job for an active schedule now, under the same lease as a scheduled job. The next due time is unchanged. */
  const claimNow = db.transaction((automationId: string) => {
    if (automation(automationId).status !== "active") {
      throw new ToolError("automation_not_active", "Only an active schedule can run; this one is a draft or paused.");
    }
    const now = clock.now();
    const id = randomUUID();
    db.run("INSERT INTO automation_jobs (id, workspace, automationId, dueAt, state, leaseId, leaseUntil) " +
      "VALUES (?, ?, ?, ?, 'running', ?, ?)", [id, workspace, automationId, now, randomUUID(), now + 120_000]);
    return job(id);
  });

  const decide = db.transaction((id: string, actor: string, state: "approved" | "rejected") => {
    const current = job(id);
    if (current.state === state || (state === "approved" && ["uncertain", "delivered"].includes(current.state))) return current;
    if (current.state !== "waiting_approval") throw new ToolError("job_not_waiting", "The job has no pending action to review.");
    db.run("UPDATE automation_jobs SET state = ?, decidedBy = ?, decidedAt = ? WHERE workspace = ? AND id = ?",
      [state, actor, new Date(clock.now()).toISOString(), workspace, id]);
    return job(id);
  });

  return {
    close: () => db.close(),
    saveRun(id: string, trace: object) {
      db.run("INSERT INTO agent_runs (id, workspace, trace) VALUES (?, ?, ?)", [id, workspace, JSON.stringify(trace)]);
    },
    runs: () => db.query<{ trace: string }, [string]>("SELECT trace FROM agent_runs WHERE workspace = ? ORDER BY rowid DESC")
      .all(workspace).map(({ trace }) => JSON.parse(trace)),
    run(id: string) {
      const row = db.query<{ trace: string }, [string, string]>("SELECT trace FROM agent_runs WHERE workspace = ? AND id = ?")
        .get(workspace, id);
      if (!row) throw new ToolError("run_not_found", "No run with this ID is visible in the workspace.");
      return JSON.parse(row.trace) as { steps?: { tool: string; args: Record<string, string>; status: string }[] };
    },
    propose(owner: string, question: string, everyMinutes: number, writes: string[] = []) {
      const id = randomUUID();
      db.run("INSERT INTO automations (id, workspace, owner, question, everyMinutes, writes) VALUES (?, ?, ?, ?, ?, ?)",
        [id, workspace, owner, question, everyMinutes, JSON.stringify(writes)]);
      return automation(id);
    },
    /** Activation is the review: the activating reviewer approves the schedule's write allowlist as it stands. */
    activate(id: string, reviewer: string | null = null) {
      automation(id);
      db.run("UPDATE automations SET status = 'active', nextDueAt = ?, writesApprovedBy = ?, writesApprovedAt = ? " +
        "WHERE workspace = ? AND id = ? AND status = 'draft'",
      [clock.now(), reviewer, new Date(clock.now()).toISOString(), workspace, id]);
      return automation(id);
    },
    /** Replaces the write allowlist. The schedule returns to draft and stops running until a reviewer activates it again. */
    allow(id: string, writes: string[]) {
      automation(id);
      db.run("UPDATE automations SET writes = ?, status = 'draft', nextDueAt = NULL, writesApprovedBy = NULL, writesApprovedAt = NULL " +
        "WHERE workspace = ? AND id = ?", [JSON.stringify(writes), workspace, id]);
      return automation(id);
    },
    /** Stops an active schedule from running, recording why. */
    pause(id: string, reason: string) {
      db.run("UPDATE automations SET status = 'paused', nextDueAt = NULL, pausedReason = ?, pausedAt = ? WHERE workspace = ? AND id = ? AND status = 'active'",
        [reason, new Date(clock.now()).toISOString(), workspace, id]);
      return automation(id);
    },
    /** Returns a paused schedule to active, due now. The allowlist approval stands. */
    resume(id: string) {
      if (automation(id).status !== "paused") throw new ToolError("automation_not_paused", "The schedule is not paused.");
      db.run("UPDATE automations SET status = 'active', nextDueAt = ?, pausedReason = NULL, pausedAt = NULL WHERE workspace = ? AND id = ?",
        [clock.now(), workspace, id]);
      return automation(id);
    },
    schedules: () => db.query<AutomationRow, [string]>("SELECT * FROM automations WHERE workspace = ? ORDER BY rowid DESC").all(workspace).map(toAutomation),
    jobs: () => db.query<JobRow, [string]>("SELECT * FROM automation_jobs WHERE workspace = ? ORDER BY rowid DESC").all(workspace).map(toJob),
    automation,
    job,
    claim: claim.immediate,
    claimNow: claimNow.immediate,
    finish(current: Job, runId: string | null, notification: string | null,
      writes: { actionIds: string[]; refusals: JobRefusal[] } = { actionIds: [], refusals: [] }) {
      // A job that proposed actions still waits for its answer to be approved as a notification (#55).
      const state = notification !== null ? "waiting_approval" : writes.actionIds.length ? "actions_proposed" : "failed";
      const change = db.run("UPDATE automation_jobs SET state = ?, runId = ?, notification = ?, actionIds = ?, refusals = ? " +
        "WHERE workspace = ? AND id = ? AND state = 'running' AND leaseId = ?",
      [state, runId, notification, JSON.stringify(writes.actionIds), JSON.stringify(writes.refusals), workspace, current.id, current.leaseId]);
      if (!change.changes) throw new ToolError("job_lease_lost", "Another worker owns this job.");
      return job(current.id);
    },
    decide: decide.immediate,
    delivered(id: string, receipt: string) {
      db.run("UPDATE automation_jobs SET state = 'delivered', receipt = ? WHERE workspace = ? AND id = ? AND state IN ('approved','uncertain')",
        [receipt, workspace, id]);
      return job(id);
    },
    uncertain(id: string) {
      db.run("UPDATE automation_jobs SET state = 'uncertain' WHERE workspace = ? AND id = ? AND state = 'approved'", [workspace, id]);
      return job(id);
    },
  };
}
