import { Database } from "bun:sqlite";
import { join } from "node:path";
import { openHttpToolSession, ToolError } from "./http-tool";
import { openOperations } from "./operations";
import { loadWorkspaceActor, requireReviewer, type SkillActor } from "./skill-policy";
import { wasDenied } from "./expectations";
import { runWorkspaceAgent } from "./workspace-agent";
import { approveScheduleDestination, deliverEvent, proposeScheduleDestination, retryingDeliveries, scheduleDestination } from "./destinations";
import { proposeAction, writeToolDefinitions } from "./pending-actions";
import type { JobRefusal } from "./operations";
import { clock } from "./clock";

export type AutomationAction = "propose" | "allow" | "activate" | "list" | "jobs" | "tick" | "approve" | "reject" | "deliver" | "reconcile" | "route";
export type AutomationOptions = { writes?: string[]; routeTo?: string | null };

/** Checks a proposed allowlist against the approved write operations, returning it sorted without repeats. */
async function reviewedWrites(root: string, writes: string[] = []) {
  const known = new Set((await writeToolDefinitions(root)).map(({ function: definition }) => definition.name));
  const unknown = writes.filter((name) => !known.has(name));
  if (unknown.length) throw new ToolError("invalid_schedule", "Not an approved write operation: " + unknown.join(", ") + ".");
  return [...new Set(writes)].sort();
}

/**
 * Decides what a write proposed by an automation run becomes. A write on the schedule's reviewed allowlist is stored as
 * a pending action under the 0.2 rules, requested by the owner and linked to the schedule and job; anything else is
 * refused, recorded, and fails the run.
 */
function automationWrites(root: string, workspace: string, owner: SkillActor, allowed: ReadonlySet<string>,
  origin: { automationId: string; jobId: string }) {
  const actionIds: string[] = [];
  const refusals: JobRefusal[] = [];
  return {
    actionIds, refusals, allowedWrites: allowed,
    async propose(runId: string, operation: string, args: Record<string, unknown>) {
      if (!allowed.has(operation)) {
        refusals.push({ operation, reason: "write_not_allowed" });
        throw new ToolError("write_not_allowed", "The schedule's reviewed allowlist does not include this write.");
      }
      // #41: duplicate skipping, the per-run cap and pausing the schedule decide here, before anything is stored.
      const action = await proposeAction(root, workspace, owner, runId, operation, args, clock.now(), { origin });
      actionIds.push(action.id);
      return action.id;
    },
  };
}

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

export async function automationAction(root: string, workspace: string, actor: SkillActor,
  action: AutomationAction, input?: string, simulateUncertain = false, options: AutomationOptions = {}) {
  const store = openOperations(root, workspace);
  try {
    if (action === "list") {
      return store.schedules().map((schedule) => {
        const route = scheduleDestination(root, workspace, schedule.id);
        return { ...schedule, destination: route.destination, proposedDestination: route.proposed };
      });
    }
    if (action === "jobs") return store.jobs();
    if (action === "propose") {
      const match = input?.trim().match(/^(.{3,400}?)\s+every\s+([1-9]\d{0,3})\s+minutes?\.?$/is);
      if (!match || Number(match[2]) > 1440) {
        throw new ToolError("invalid_schedule", "Use: <question> every <1–1440> minutes.");
      }
      const { definitions } = await openHttpToolSession(root);
      const draft = store.propose(actor.id, match[1].trim(), Number(match[2]), await reviewedWrites(root, options.writes));
      return { ...draft, tools: definitions.map(({ function: definition }) => definition.name),
        notification: "local fixture", approval: "workspace reviewer" };
    }
    if (action === "route") {
      if (!input || options.routeTo === undefined) throw new ToolError("invalid_command", "Supply an automation ID and a destination.");
      store.automation(input);
      return proposeScheduleDestination(root, workspace, actor, input, options.routeTo);
    }
    if (action === "allow") {
      if (!input) throw new ToolError("invalid_command", "Supply an automation ID.");
      if (store.automation(input).owner !== actor.id) requireReviewer(actor);
      return store.allow(input, await reviewedWrites(root, options.writes));
    }
    requireReviewer(actor);
    if (action === "tick") {
      // An approved job whose webhook is waiting for its next retry is left to `retryDueDeliveries`.
      const waiting = new Set(retryingDeliveries(root, workspace, "notification.approved").waiting);
      const ready = store.jobs().find((item) => item.state === "approved" && !waiting.has(item.id));
      if (ready) return automationAction(root, workspace, actor, "deliver", ready.id);
      const job = store.claim();
      if (!job) return { status: "idle" };
      const schedule = store.automation(job.automationId);
      let owner: SkillActor;
      try { owner = await loadWorkspaceActor(root, workspace, schedule.owner); }
      catch (error) {
        if (!(error instanceof ToolError)) throw error;
        return { ...store.finish(job, null, null), error: error.code };
      }
      const writes = automationWrites(root, workspace, owner, new Set(schedule.writesApprovedBy ? schedule.writes : []),
        { automationId: schedule.id, jobId: job.id });
      const run = await runWorkspaceAgent(root, workspace, owner, schedule.question, { automation: writes });
      const notification = run.status === "completed" && !wasDenied(run) ? run.answer : null;
      return store.finish(job, run.id, notification, writes);
    }
    if (!input) throw new ToolError("invalid_command", "Supply an automation or job ID.");
    if (action === "activate") {
      const schedule = store.activate(input, actor.id);
      return { ...schedule, destination: approveScheduleDestination(root, workspace, actor, input).destination };
    }
    if (action === "approve" || action === "reject") {
      return store.decide(input, actor.id, action === "approve" ? "approved" : "rejected");
    }
    const job = store.job(input);
    if (job.state === "delivered") return job;
    const route = scheduleDestination(root, workspace, job.automationId).destination;
    const sendWebhook = async () => {
      const schedule = store.automation(job.automationId);
      // The payload carries what the receiver needs and never the trace or tool results.
      const outcome = await deliverEvent(root, workspace, route!, "notification.approved", job.id, (deliveryId, at) => ({
        deliveryId, event: "notification.approved", workspace, at, automation: { id: schedule.id, question: schedule.question },
        job: { id: job.id }, notification: job.notification, approvedBy: job.decidedBy, proposedActionIds: job.actionIds,
      }), { reconcile: action === "reconcile" });
      if (outcome.state === "delivered") return store.delivered(job.id, outcome.deliveryId);
      // A retryable outcome stays approved until its stored retry is due; once attempts run out it is uncertain.
      if (outcome.state === "retrying") {
        return { ...store.job(job.id), delivery: { deliveryId: outcome.deliveryId, state: outcome.state, attempts: outcome.attempts,
          nextAttemptAt: outcome.nextAttemptAt, status: outcome.status, error: outcome.error } };
      }
      if (outcome.state === "uncertain") return store.uncertain(job.id);
      throw new ToolError("destination_rejected", "The destination refused the delivery.", outcome.status ?? undefined);
    };
    if (action === "reconcile" && route) {
      if (!["approved", "uncertain"].includes(job.state)) throw new ToolError("job_not_reconcilable", "No delivery needs reconciliation.");
      // A webhook reconcile re-sends under the same delivery ID, so a receiver that already has it discards the copy.
      return await sendWebhook();
    }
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
    if (route) return await sendWebhook();
    const receipt = destination(root, job.id, job.notification);
    return simulateUncertain || !receipt ? store.uncertain(job.id) : store.delivered(job.id, receipt);
  } finally {
    store.close();
  }
}

/**
 * Sends every webhook delivery whose stored retry time has come, once each, under its existing delivery ID. Called by
 * the runtime scheduler on each pass (and safe to call at any time); it never waits for a retry in-process.
 */
export async function retryDueDeliveries(root: string, workspace: string, actor: SkillActor) {
  requireReviewer(actor);
  const results: Record<string, unknown>[] = [];
  for (const id of retryingDeliveries(root, workspace, "notification.approved").due) {
    try { results.push(await automationAction(root, workspace, actor, "deliver", id) as Record<string, unknown>); }
    catch (error) {
      if (!(error instanceof ToolError)) throw error;
      results.push({ id, error: error.code });
    }
  }
  return results;
}
