import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { ToolError } from "./http-tool";
import { clock } from "./clock";

type Automation = {
  id: string; workspace: string; owner: string; question: string; everyMinutes: number;
  timezone: "UTC"; status: "draft" | "active"; nextDueAt: number | null;
};
type JobState = "running" | "waiting_approval" | "failed" | "approved" | "rejected" | "delivered" | "uncertain";
type Job = {
  id: string; workspace: string; automationId: string; dueAt: number; state: JobState;
  leaseId: string; leaseUntil: number; runId: string | null; notification: string | null;
  decidedBy: string | null; decidedAt: string | null; receipt: string | null;
};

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

  function automation(id: string) {
    const row = db.query<Automation, [string, string]>("SELECT * FROM automations WHERE workspace = ? AND id = ?").get(workspace, id);
    if (!row) throw new ToolError("automation_not_found", "No automation with this ID is visible in the workspace.");
    return row;
  }

  function job(id: string) {
    const row = db.query<Job, [string, string]>("SELECT * FROM automation_jobs WHERE workspace = ? AND id = ?").get(workspace, id);
    if (!row) throw new ToolError("job_not_found", "No job with this ID is visible in the workspace.");
    return row;
  }

  const claim = db.transaction(() => {
    const now = clock.now();
    const leaseId = randomUUID();
    const leaseUntil = now + 120_000;
    const stranded = db.query<Job, [string, number]>(
      "SELECT * FROM automation_jobs WHERE workspace = ? AND state = 'running' AND leaseUntil <= ? ORDER BY dueAt LIMIT 1",
    ).get(workspace, now);
    if (stranded) {
      db.run("UPDATE automation_jobs SET leaseId = ?, leaseUntil = ? WHERE workspace = ? AND id = ?",
        [leaseId, leaseUntil, workspace, stranded.id]);
      return job(stranded.id);
    }
    // Runnable schedules only: keep this in step with isRunnable (paused schedules must not match).
    const due = db.query<Automation, [string, number]>(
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
    propose(owner: string, question: string, everyMinutes: number) {
      const id = randomUUID();
      db.run("INSERT INTO automations (id, workspace, owner, question, everyMinutes) VALUES (?, ?, ?, ?, ?)",
        [id, workspace, owner, question, everyMinutes]);
      return automation(id);
    },
    activate(id: string) {
      automation(id);
      db.run("UPDATE automations SET status = 'active', nextDueAt = ? WHERE workspace = ? AND id = ? AND status = 'draft'",
        [clock.now(), workspace, id]);
      return automation(id);
    },
    schedules: () => db.query<Automation, [string]>("SELECT * FROM automations WHERE workspace = ? ORDER BY rowid DESC").all(workspace),
    jobs: () => db.query<Job, [string]>("SELECT * FROM automation_jobs WHERE workspace = ? ORDER BY rowid DESC").all(workspace),
    automation,
    job,
    claim: claim.immediate,
    finish(current: Job, runId: string | null, notification: string | null) {
      const state = notification === null ? "failed" : "waiting_approval";
      const change = db.run("UPDATE automation_jobs SET state = ?, runId = ?, notification = ? " +
        "WHERE workspace = ? AND id = ? AND state = 'running' AND leaseId = ?",
      [state, runId, notification, workspace, current.id, current.leaseId]);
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
