import { Database } from "bun:sqlite";
import { join } from "node:path";
import { openHttpToolSession, ToolError } from "./http-tool";
import { isRunnable, openOperations } from "./operations";
import { loadWorkspaceActor, requireReviewer, type SkillActor } from "./skill-policy";
import { wasDenied } from "./expectations";
import { runWorkspaceAgent } from "./workspace-agent";

export type AutomationAction = "propose" | "activate" | "list" | "jobs" | "tick" | "approve" | "reject" | "deliver" | "reconcile";

function destination(root: string, operationId: string, notification?: string) {
  const db = new Database(join(root, ".mivu", "fixture-notifications.sqlite"), { create: true });
  try {
    db.run("PRAGMA busy_timeout = 5000");
    db.run("CREATE TABLE IF NOT EXISTS receipts (operationId TEXT PRIMARY KEY, notification TEXT NOT NULL)");
    if (notification !== undefined) {
      db.run("INSERT OR IGNORE INTO receipts (operationId, notification) VALUES (?, ?)", [operationId, notification]);
    }
    const saved = db.query<{ notification: string }, [string]>("SELECT notification FROM receipts WHERE operationId = ?").get(operationId);
    if (saved && notification !== undefined && saved.notification !== notification) {
      throw new ToolError("receipt_conflict", "The destination already holds a different notification for this operation.");
    }
    return saved ? operationId : null;
  } finally {
    db.close();
  }
}

/** Adds the next run time as an ISO string; null while the schedule is not runnable. */
function withNextRun<T extends { status: string; nextDueAt: number | null }>(schedule: T) {
  return { ...schedule, nextRunAt: isRunnable(schedule) && schedule.nextDueAt !== null ? new Date(schedule.nextDueAt).toISOString() : null };
}

/**
 * Claims one due job (or one whose lease expired) and runs it as the schedule's owner. The claim is a single
 * immediate transaction, so two workers or runtimes never run the same job. Returns idle when nothing is due.
 * Used by `mivu automation tick` and by the runtime scheduler.
 */
export async function runDueJob(root: string, workspace: string) {
  const store = openOperations(root, workspace);
  try {
    const job = store.claim();
    if (!job) return { status: "idle" as const };
    const schedule = store.automation(job.automationId);
    let owner: SkillActor;
    try { owner = await loadWorkspaceActor(root, workspace, schedule.owner); }
    catch (error) {
      if (!(error instanceof ToolError)) throw error;
      return { ...store.finish(job, null, null), error: error.code };
    }
    const run = await runWorkspaceAgent(root, workspace, owner, schedule.question);
    const notification = run.status === "completed" && !wasDenied(run) ? run.answer : null;
    return store.finish(job, run.id, notification);
  } finally {
    store.close();
  }
}

export async function automationAction(root: string, workspace: string, actor: SkillActor,
  action: AutomationAction, input?: string, simulateUncertain = false) {
  const store = openOperations(root, workspace);
  try {
    if (action === "list") return store.schedules().map(withNextRun);
    if (action === "jobs") return store.jobs();
    if (action === "propose") {
      const match = input?.trim().match(/^(.{3,400}?)\s+every\s+([1-9]\d{0,3})\s+minutes?\.?$/is);
      if (!match || Number(match[2]) > 1440) {
        throw new ToolError("invalid_schedule", "Use: <question> every <1–1440> minutes.");
      }
      const { definitions } = await openHttpToolSession(root);
      const draft = store.propose(actor.id, match[1].trim(), Number(match[2]));
      return { ...draft, tools: definitions.map(({ function: definition }) => definition.name),
        notification: "local fixture", approval: "workspace reviewer" };
    }
    requireReviewer(actor);
    if (action === "tick") {
      const ready = store.jobs().find((item) => item.state === "approved");
      if (ready) return automationAction(root, workspace, actor, "deliver", ready.id);
      return runDueJob(root, workspace);
    }
    if (!input) throw new ToolError("invalid_command", "Supply an automation or job ID.");
    if (action === "activate") return store.activate(input);
    if (action === "approve" || action === "reject") {
      return store.decide(input, actor.id, action === "approve" ? "approved" : "rejected");
    }
    const job = store.job(input);
    if (job.state === "delivered") return job;
    if (action === "reconcile") {
      if (!["approved", "uncertain"].includes(job.state)) throw new ToolError("job_not_reconcilable", "No delivery needs reconciliation.");
      const receipt = destination(root, job.id);
      return receipt ? store.delivered(job.id, receipt) : store.uncertain(job.id);
    }
    if (job.state !== "approved" || job.notification === null || !job.decidedBy) {
      throw new ToolError("job_delivery_denied", "The action needs an approval or reconciliation before delivery.");
    }
    requireReviewer(await loadWorkspaceActor(root, workspace, job.decidedBy));
    const schedule = store.automation(job.automationId);
    const owner = await loadWorkspaceActor(root, workspace, schedule.owner);
    if (!owner.hostTokenEnv || !Bun.env[owner.hostTokenEnv]) throw new ToolError("missing_host_identity", "The owner has no host credential.");
    // Repeat the read calls the notification was based on, so a revoked host permission blocks delivery.
    const session = await openHttpToolSession(root, owner.hostTokenEnv);
    const reads = (job.runId ? store.run(job.runId).steps ?? [] : []).filter((step) => step.status === "completed");
    for (const step of reads) await session.call(step.tool, new Map(Object.entries(step.args)));
    const receipt = destination(root, job.id, job.notification);
    return simulateUncertain || !receipt ? store.uncertain(job.id) : store.delivered(job.id, receipt);
  } finally {
    store.close();
  }
}
