import { openHttpToolSession, ToolError } from "./http-tool";
import { automations, isRunnable, reconcilableJobStates, showRun, type JobRefusal } from "./operations";
import { retryDraftedNotices, runDraftingJob } from "./auto-drafting";
import { loadWorkspaceActor, requireReviewer, type SkillActor } from "./skill-policy";
import { wasDenied } from "./expectations";
import { runWorkspaceAgent } from "./workspace-agent";
import { approveScheduleDestination, deliverEvent, proposeScheduleDestination, retryingDeliveries, scheduleDestination } from "./destinations";
import { proposeAction, retryWaitingNotices, writeToolDefinitions } from "./pending-actions";
import { clock } from "./clock";
import { stringArguments } from "./agent-loop";
import { withStore } from "./store";
import { retryExportedEvents } from "./events";

export type AutomationAction = "propose" | "allow" | "activate" | "list" | "jobs" | "tick" | "resume" | "approve" | "reject" | "deliver" | "reconcile" | "route" | "run";
export type AutomationOptions = {
  writes?: string[]; routeTo?: string | null;
  /** Fixture delivery only: record the delivery as uncertain instead of delivered, to exercise reconcile. */
  simulateUncertain?: boolean;
};

/** Checks a proposed allowlist against the approved write operations, returning it sorted without repeats. */
async function reviewedWrites(root: string, writes: string[] = []) {
  const known = new Set((await writeToolDefinitions(root)).map(({ function: definition }) => definition.name));
  const unknown = writes.filter((name) => !known.has(name));
  if (unknown.length) throw new ToolError("invalid_schedule", "Not an approved write operation: " + unknown.join(", ") + ".");
  return [...new Set(writes)].sort();
}

/** At most this many pending actions are created by one automation run; further writes are recorded as over the cap. */
export const maxActionsPerRun = 5;
/** A schedule pauses itself when this many of its actions are waiting for a decision. */
export const maxWaitingActions = 20;

/** How many of the schedule's actions wait for a decision (pending and not expired). */
function waitingActions(root: string, workspace: string, automationId: string) {
  return withStore(root, ({ actions }) => actions.countPending(workspace, automationId, new Date(clock.now()).toISOString()));
}
const pauseReason = (count: number) => count + " of this schedule's actions are waiting for a decision (limit " + maxWaitingActions + ").";

/**
 * Decides what a write proposed by an automation run becomes. A write on the schedule's reviewed allowlist is stored as
 * a pending action under the 0.2 rules, requested by the owner and linked to the schedule and job. A write off the
 * allowlist, a duplicate of an action pending or done in the last 24 hours, a write past the per-run cap, or one made
 * while the schedule has too many waiting actions is not stored: it is recorded on the job, the model is told it was
 * skipped, and the run goes on.
 */
function automationWrites(root: string, workspace: string, owner: SkillActor, allowed: ReadonlySet<string>,
  origin: { automationId: string; jobId: string }) {
  const actionIds: string[] = [];
  const refusals: JobRefusal[] = [];
  return {
    actionIds, refusals, allowedWrites: allowed,
    async propose(runId: string, operation: string, args: Record<string, unknown>) {
      const skip = (reason: string, message: string) => { refusals.push({ operation, reason }); return { skipped: reason, message }; };
      if (!allowed.has(operation)) return skip("write_not_allowed", "The schedule's reviewed allowlist does not include this write.");
      if (actionIds.length >= maxActionsPerRun) return skip("over_cap", "This run already proposed " + maxActionsPerRun + " actions, the most one run may.");
      if (await waitingActions(root, workspace, origin.automationId) >= maxWaitingActions) {
        return skip("schedule_paused", "The schedule has " + maxWaitingActions + " actions waiting for a decision.");
      }
      try {
        const action = await proposeAction(root, workspace, owner, runId, operation, args, clock.now(), { origin, skipDuplicates: true });
        actionIds.push(action.id);
        return action.id;
      } catch (error) {
        if (error instanceof ToolError && error.code === "skipped_duplicate") return skip("skipped_duplicate", error.message);
        throw error;
      }
    },
  };
}

/** The steps of a recorded run, whose completed reads a delivery repeats. */
async function recordedSteps(root: string, workspace: string, runId: string) {
  return (await showRun(root, workspace, runId)).steps ?? [];
}

/** Adds the next run time as an ISO string; null while the schedule is not runnable. */
function withNextRun<T extends { status: string; nextDueAt: number | null }>(schedule: T) {
  return { ...schedule, nextRunAt: isRunnable(schedule) && schedule.nextDueAt !== null ? new Date(schedule.nextDueAt).toISOString() : null };
}

/**
 * Claims one due job (or one whose lease expired) and runs it as the schedule's owner. Only one worker can insert a
 * schedule's job for a due time or take over a lease, so two workers or runtimes never run the same job. Returns idle
 * when nothing is due.
 * Used by `mivu automation tick` and by the runtime scheduler.
 */
export async function runDueJob(root: string, workspace: string, automationId?: string) {
  const store = automations(root, workspace);
  const job = automationId ? await store.claimNow(automationId) : await store.claim();
  if (!job) return { status: "idle" as const };
  const schedule = await store.automation(job.automationId);
  let owner: SkillActor;
  try { owner = await loadWorkspaceActor(root, workspace, schedule.owner); }
  catch (error) {
    if (!(error instanceof ToolError)) throw error;
    return { ...await store.finish(job, null, null), error: error.code };
  }
  // A schedule with too many waiting actions pauses instead of running (#41).
  const waiting = await waitingActions(root, workspace, schedule.id);
  if (waiting >= maxWaitingActions) {
    await store.pause(schedule.id, pauseReason(waiting));
    return store.finish(job, null, null, { actionIds: [], refusals: [{ operation: "*", reason: "schedule_paused" }] });
  }
  // Writes go through the schedule's reviewed allowlist (#40), the same path for tick and the scheduler.
  const writes = automationWrites(root, workspace, owner, new Set(schedule.writesApprovedBy ? schedule.writes : []),
    { automationId: schedule.id, jobId: job.id });
  const run = await runWorkspaceAgent(root, workspace, owner, schedule.question, { automation: writes });
  const notification = run.status === "completed" && !wasDenied(run) ? run.answer : null;
  const finished = await store.finish(job, run.id, notification, writes);
  const after = await waitingActions(root, workspace, schedule.id);
  if (after >= maxWaitingActions) await store.pause(schedule.id, pauseReason(after));
  return finished;
}

export async function automationAction(root: string, workspace: string, actor: SkillActor,
  action: AutomationAction, input?: string, options: AutomationOptions = {}) {
  const store = automations(root, workspace);
  if (action === "list") {
    return Promise.all((await store.schedules()).map(withNextRun).map(async (schedule) => {
      const route = await scheduleDestination(root, workspace, schedule.id);
      return { ...schedule, destination: route.destination, proposedDestination: route.proposed };
    }));
  }
  if (action === "jobs") return store.jobs();
  if (action === "propose") {
    const match = input?.trim().match(/^(.{3,400}?)\s+every\s+([1-9]\d{0,3})\s+minutes?\.?$/is);
    if (!match || Number(match[2]) > 1440) {
      throw new ToolError("invalid_schedule", "Use: <question> every <1–1440> minutes.");
    }
    const { definitions } = await openHttpToolSession(root);
    const draft = await store.propose(actor.id, match[1].trim(), Number(match[2]), await reviewedWrites(root, options.writes));
    return { ...draft, tools: definitions.map(({ function: definition }) => definition.name),
      notification: "local fixture", approval: "workspace reviewer" };
  }
  if (action === "route") {
    if (!input || options.routeTo === undefined) throw new ToolError("invalid_command", "Supply an automation ID and a destination.");
    await store.automation(input);
    return proposeScheduleDestination(root, workspace, actor, input, options.routeTo);
  }
  if (action === "allow") {
    if (!input) throw new ToolError("invalid_command", "Supply an automation ID.");
    if ((await store.automation(input)).owner !== actor.id) requireReviewer(actor);
    return store.allow(input, await reviewedWrites(root, options.writes));
  }
  if (action === "resume") {
    if (!input) throw new ToolError("invalid_command", "Supply an automation ID.");
    if ((await store.automation(input)).owner !== actor.id) requireReviewer(actor);
    return store.resume(input);
  }
  if (action === "run") {
    // Runs one job now under the schedule's rules; the scheduler's next due time is unchanged.
    if (!input) throw new ToolError("invalid_command", "Supply an automation ID.");
    if ((await store.automation(input)).owner !== actor.id) requireReviewer(actor);
    return runDueJob(root, workspace, input);
  }
  requireReviewer(actor);
  if (action === "tick") {
    // Due delivery retries (job and action.waiting) go first, as in the runtime scheduler, so they are sent without the server.
    const retries = await retryDueDeliveries(root, workspace);
    // An approved job whose webhook is waiting for its next retry is left to `retryDueDeliveries`.
    const waiting = new Set((await retryingDeliveries(root, workspace, "notification.approved")).waiting);
    const ready = (await store.jobs()).find((item) => item.state === "approved" && !waiting.has(item.id));
    const result: Record<string, unknown> = ready
      ? await automationAction(root, workspace, actor, "deliver", ready.id) as Record<string, unknown>
      : await runDueJob(root, workspace);
    // One automatic drafting job per tick, after the schedule's work (#84).
    const drafting = await runDraftingJob(root, workspace);
    return { ...result, ...(retries.length ? { retries } : {}), ...(drafting ? { drafting } : {}) };
  }
  if (!input) throw new ToolError("invalid_command", "Supply an automation or job ID.");
  if (action === "activate") {
    const schedule = await store.activate(input, actor.id);
    return { ...schedule, destination: (await approveScheduleDestination(root, workspace, actor, input)).destination };
  }
  if (action === "approve" || action === "reject") {
    return store.decide(input, actor.id, action === "approve" ? "approved" : "rejected");
  }
  const job = await store.job(input);
  if (job.state === "delivered") return job;
  const route = (await scheduleDestination(root, workspace, job.automationId)).destination;
  const sendWebhook = async () => {
    const schedule = await store.automation(job.automationId);
    // The payload carries what the receiver needs and never the trace or tool results.
    const outcome = await deliverEvent(root, workspace, route!, "notification.approved", job.id, (deliveryId, at) => ({
      deliveryId, event: "notification.approved", workspace, at, automation: { id: schedule.id, question: schedule.question },
      job: { id: job.id }, notification: job.notification, approvedBy: job.decidedBy, proposedActionIds: job.actionIds,
    }), { reconcile: action === "reconcile" });
    if (outcome.state === "delivered") return store.delivered(job.id, outcome.deliveryId);
    // A retryable outcome stays approved until its stored retry is due; once attempts run out it is uncertain.
    if (outcome.state === "retrying") {
      return { ...await store.job(job.id), delivery: { deliveryId: outcome.deliveryId, state: outcome.state, attempts: outcome.attempts,
        nextAttemptAt: outcome.nextAttemptAt, status: outcome.status, error: outcome.error } };
    }
    if (outcome.state === "uncertain") return store.uncertain(job.id);
    throw new ToolError("destination_rejected", "The destination refused the delivery.", outcome.status ?? undefined);
  };
  if (action === "reconcile") {
    if (!reconcilableJobStates.includes(job.state)) throw new ToolError("job_not_reconcilable", "No delivery needs reconciliation.");
    // A webhook reconcile re-sends under the same delivery ID, so a receiver that already has it discards the copy.
    if (route) return await sendWebhook();
    // The local fixture destination is keyed by job: holding the notification means it was delivered.
    return await store.fixtureReceipt(job.id) !== null ? store.delivered(job.id, job.id) : store.uncertain(job.id);
  }
  if (job.state !== "approved" || job.notification === null || !job.decidedBy) {
    throw new ToolError("job_delivery_denied", "The action needs an approval or reconciliation before delivery.");
  }
  requireReviewer(await loadWorkspaceActor(root, workspace, job.decidedBy));
  const schedule = await store.automation(job.automationId);
  const owner = await loadWorkspaceActor(root, workspace, schedule.owner);
  if (!owner.hostTokenEnv || !Bun.env[owner.hostTokenEnv]) throw new ToolError("missing_host_identity", "The owner has no host credential.");
  // Repeat the read calls the notification was based on, so a revoked host permission blocks delivery.
  const session = await openHttpToolSession(root, owner.hostTokenEnv);
  const reads = (job.runId ? await recordedSteps(root, workspace, job.runId) : []).filter((step) => step.status === "completed");
  // The same arguments the recorded call sent, converted as the agent loop converted them.
  for (const step of reads) await session.call(step.tool, stringArguments(step.args) ?? new Map());
  if (route) return await sendWebhook();
  await store.recordFixtureReceipt(job.id, job.notification);
  return options.simulateUncertain ? store.uncertain(job.id) : store.delivered(job.id, job.id);
}

/**
 * Sends every webhook delivery whose stored retry time has come, once each, under its existing delivery ID. Called by
 * the runtime scheduler on each pass (and safe to call at any time); it never waits for a retry in-process. Each retry
 * acts for the reviewer who approved the job and repeats its read checks, as the first attempt did.
 */
export async function retryDueDeliveries(root: string, workspace: string) {
  const results: Record<string, unknown>[] = [];
  for (const id of (await retryingDeliveries(root, workspace, "notification.approved")).due) {
    try {
      // The retry acts for the reviewer who approved the job, as the first attempt did.
      const approver = (await automations(root, workspace).job(id)).decidedBy;
      if (!approver) throw new ToolError("job_delivery_denied", "The job has no approver.");
      const actor = await loadWorkspaceActor(root, workspace, approver);
      results.push(await automationAction(root, workspace, actor, "deliver", id) as Record<string, unknown>);
    }
    catch (error) {
      if (!(error instanceof ToolError)) throw error;
      results.push({ id, error: error.code });
    }
  }
  // action.waiting deliveries have no job; they retry on the same schedule (#44, #45), as do skill.drafted ones (#84).
  results.push(...await retryWaitingNotices(root, workspace));
  results.push(...await retryDraftedNotices(root, workspace));
  // Exported changes (runs, actions, skill decisions, facts…) retry the same way.
  results.push(...await retryExportedEvents(root, workspace));
  return results;
}
