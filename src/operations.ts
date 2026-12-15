import { randomUUID } from "node:crypto";
import { ToolError } from "./http-tool";
import { publish } from "./events";
import { clock } from "./clock";
import { withStore, type Store } from "./store";
import { collections, records } from "./records";
import type { Step } from "./agent-loop";

import type { AutomationRecord, JobRecord, JobRefusal, JobState } from "./store/types";
export type { JobRefusal, JobState } from "./store/types";

/** Job states whose delivery a reviewer may reconcile. */
export const reconcilableJobStates: readonly JobState[] = ["approved", "uncertain"];

/** How long a claimed job is held before another worker may take it over. */
const leaseMs = 120_000;
/** A claim that loses a race (another worker took the job or moved the schedule) looks again, at most this often. */
const claimAttempts = 5;

/**
 * The one check for whether a schedule may run. Only active schedules run: drafts never do, and a paused
 * schedule (#41) must fail this check too. The store's due-schedule query mirrors it (`status = active`).
 */
export function isRunnable(schedule: { status: string }) {
  return schedule.status === "active";
}

/** Workspaces holding at least one runnable schedule or a running job, for the runtime scheduler's sweep. */
export function scheduledWorkspaces(root: string): Promise<string[]> {
  return withStore(root, ({ automations }) => automations.scheduledWorkspaces());
}

/** The schedule's first due time after `now`, on its grid from `dueAt`. */
function nextDue(schedule: AutomationRecord, dueAt: number, now: number) {
  const interval = schedule.everyMinutes * 60_000;
  return dueAt + (Math.floor((now - dueAt) / interval) + 1) * interval;
}

const newJob = (workspace: string, automationId: string, dueAt: number, now: number): JobRecord => ({
  id: randomUUID(), workspace, automationId, dueAt, state: "running", leaseId: randomUUID(), leaseUntil: now + leaseMs,
  runId: null, notification: null, decidedBy: null, decidedAt: null, receipt: null, actionIds: [], refusals: [],
});

/**
 * A workspace's schedules and jobs. Each call is its own short use of the store, and every change that two workers
 * could race on is a compare-and-set: the loser sees the winner's result or an error, never a half-applied change.
 */
export function automations(root: string, workspace: string) {
  const use = <T>(work: (repository: Store["automations"]) => Promise<T>) => withStore(root, ({ automations }) => work(automations));

  async function automation(id: string) {
    const found = await use((repository) => repository.schedule(workspace, id));
    if (!found) throw new ToolError("automation_not_found", "No automation with this ID is visible in the workspace.");
    return found;
  }

  async function job(id: string) {
    const found = await use((repository) => repository.job(workspace, id));
    if (!found) throw new ToolError("job_not_found", "No job with this ID is visible in the workspace.");
    return found;
  }

  /** Applies a schedule change and returns the schedule; `status` limits the change to a schedule in that status. */
  async function changeSchedule(id: string, status: AutomationRecord["status"] | null, change: Partial<AutomationRecord>) {
    await automation(id);
    const changed = await use((repository) => repository.updateSchedule(workspace, id, status, change));
    return { changed, schedule: await automation(id) };
  }

  /**
   * Claims one job: a running job whose lease ended (taken over under a new lease), else the schedule due soonest. A due
   * schedule is claimed by inserting its job for that due time, which only one worker can do, then moving the schedule
   * on; a worker that finds the job already there moves the schedule on itself, so a crash between the two steps never
   * stops the schedule (the job it left is taken over once its lease ends).
   */
  async function claim(): Promise<JobRecord | null> {
    for (let attempt = 0; attempt < claimAttempts; attempt++) {
      const now = clock.now();
      const taken = await use(async (repository) => {
        const stranded = await repository.strandedJob(workspace, now);
        if (stranded) {
          const leaseId = randomUUID();
          const won = await repository.updateJob(workspace, stranded.id, { states: ["running"], leaseId: stranded.leaseId },
            { leaseId, leaseUntil: now + leaseMs });
          return won ? repository.job(workspace, stranded.id) : undefined;
        }
        const due = await repository.dueSchedule(workspace, now);
        if (!due || due.nextDueAt === null) return null;
        const record = newJob(workspace, due.id, due.nextDueAt, now);
        const inserted = await repository.insertJob(record);
        await repository.advanceSchedule(workspace, due.id, due.nextDueAt, nextDue(due, due.nextDueAt, now));
        return inserted ? repository.job(workspace, record.id) : undefined;
      });
      if (taken !== undefined) return taken;
    }
    return null;
  }

  return {
    automation,
    job,
    claim,
    schedules: () => use((repository) => repository.schedules(workspace)),
    jobs: () => use((repository) => repository.jobs(workspace)),
    async propose(owner: string, question: string, everyMinutes: number, writes: string[] = []) {
      const record: AutomationRecord = { id: randomUUID(), workspace, owner, question, everyMinutes, timezone: "UTC", status: "draft",
        nextDueAt: null, pausedReason: null, pausedAt: null, writes, writesApprovedBy: null, writesApprovedAt: null };
      await use((repository) => repository.insertSchedule(record));
      return automation(record.id);
    },
    /** Activation is the review: the activating reviewer approves the schedule's write allowlist as it stands. */
    async activate(id: string, reviewer: string | null = null) {
      const now = clock.now();
      return (await changeSchedule(id, "draft", { status: "active", nextDueAt: now, writesApprovedBy: reviewer,
        writesApprovedAt: new Date(now).toISOString() })).schedule;
    },
    /** Replaces the write allowlist. The schedule returns to draft and stops running until a reviewer activates it again. */
    async allow(id: string, writes: string[]) {
      return (await changeSchedule(id, null, { writes, status: "draft", nextDueAt: null, writesApprovedBy: null, writesApprovedAt: null })).schedule;
    },
    /** Stops an active schedule from running, recording why. */
    async pause(id: string, reason: string) {
      return (await changeSchedule(id, "active", { status: "paused", nextDueAt: null, pausedReason: reason,
        pausedAt: new Date(clock.now()).toISOString() })).schedule;
    },
    /** Returns a paused schedule to active, due now. The allowlist approval stands. */
    async resume(id: string) {
      const { changed, schedule } = await changeSchedule(id, "paused", { status: "active", nextDueAt: clock.now(), pausedReason: null, pausedAt: null });
      if (!changed) throw new ToolError("automation_not_paused", "The schedule is not paused.");
      return schedule;
    },
    /** Starts one job for an active schedule now, under the same lease as a scheduled job. The next due time is unchanged. */
    async claimNow(automationId: string) {
      if (!isRunnable(await automation(automationId))) {
        throw new ToolError("automation_not_active", "Only an active schedule can run; this one is a draft or paused.");
      }
      const now = clock.now();
      const record = newJob(workspace, automationId, now, now);
      if (!await use((repository) => repository.insertJob(record))) {
        throw new ToolError("job_conflict", "A job for this schedule started at the same moment; try again.");
      }
      return job(record.id);
    },
    async finish(current: JobRecord, runId: string | null, notification: string | null,
      writes: { actionIds: string[]; refusals: JobRefusal[] } = { actionIds: [], refusals: [] }) {
      // A job that proposed actions still waits for its answer to be approved as a notification (#55).
      const state: JobState = notification !== null ? "waiting_approval" : writes.actionIds.length ? "actions_proposed" : "failed";
      const finished = await use((repository) => repository.updateJob(workspace, current.id, { states: ["running"], leaseId: current.leaseId },
        { state, runId, notification, actionIds: [...writes.actionIds], refusals: [...writes.refusals] }));
      if (!finished) throw new ToolError("job_lease_lost", "Another worker owns this job.");
      return job(current.id);
    },
    /** Approves or rejects a job's notification. Repeating the same decision returns the job as it is. */
    async decide(id: string, actor: string, state: "approved" | "rejected") {
      const settled = (current: JobRecord) => current.state === state || (state === "approved" && ["uncertain", "delivered"].includes(current.state));
      const current = await job(id);
      if (settled(current)) return current;
      if (current.state !== "waiting_approval") throw new ToolError("job_not_waiting", "The job has no pending action to review.");
      const decided = await use((repository) => repository.updateJob(workspace, id, { states: ["waiting_approval"] },
        { state, decidedBy: actor, decidedAt: new Date(clock.now()).toISOString() }));
      const after = await job(id);
      if (!decided && !settled(after)) throw new ToolError("job_not_waiting", "The job was decided otherwise meanwhile.");
      return after;
    },
    async delivered(id: string, receipt: string) {
      await use((repository) => repository.updateJob(workspace, id, { states: ["approved", "uncertain"] }, { state: "delivered", receipt }));
      return job(id);
    },
    async uncertain(id: string) {
      await use((repository) => repository.updateJob(workspace, id, { states: ["approved"] }, { state: "uncertain" }));
      return job(id);
    },
    /** The local fixture destination: the notification it holds for a job, if any. */
    fixtureReceipt: (jobId: string) => use((repository) => repository.fixtureReceipt(workspace, jobId)),
    /** Stores a notification in the local fixture destination; a different one already there is a conflict. */
    async recordFixtureReceipt(jobId: string, notification: string) {
      const saved = await use(async (repository) => {
        await repository.recordFixtureReceipt(workspace, jobId, notification);
        return repository.fixtureReceipt(workspace, jobId);
      });
      if (saved !== notification) throw new ToolError("receipt_conflict", "The destination already holds a different notification for this operation.");
    },
  };
}

/** A run as recorded: its trace, whose shape `workspace-agent` defines. */
export type RecordedRun = { id: string; actor?: string; question?: string; status?: string; answer?: string; startedAt?: string;
  steps?: Step[]; memory?: unknown; [key: string]: unknown };

const runs = (root: string) => records<RecordedRun>(root, collections.runs);

/** Stores a finished run's trace under its ID. */
export async function saveRun(root: string, workspace: string, trace: RecordedRun) {
  await runs(root).insert(workspace, trace.id, trace);
  await publish(root, workspace, "run.recorded", trace.id, { run: trace });
}

/**
 * One page of the workspace's runs, newest first: at most `limit` (default 50, at most 200), continuing after the
 * cursor an earlier page returned. `next` is the cursor for the following page, or null on the last one.
 */
export async function listRunsPage(root: string, workspace: string, page: { after?: string; limit?: number } = {}) {
  const limit = Math.min(Math.max(1, Math.trunc(page.limit ?? 50)), 200);
  const entries = await runs(root).page(workspace, { ...(page.after ? { after: page.after } : {}), limit: limit + 1 });
  return { runs: entries.slice(0, limit).map(({ record }) => record), next: entries.length > limit ? entries[limit - 1].cursor : null };
}

/** The workspace's runs, newest first. */
export const listRuns = (root: string, workspace: string): Promise<RecordedRun[]> => runs(root).list(workspace);

export async function showRun(root: string, workspace: string, id: string): Promise<RecordedRun> {
  const run = await runs(root).get(workspace, id);
  if (!run) throw new ToolError("run_not_found", "No run with this ID is visible in the workspace.");
  return run;
}
