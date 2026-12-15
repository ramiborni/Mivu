import { retryDueDeliveries, runDueJob } from "./automation";
import { clock } from "./clock";
import { scheduledWorkspaces } from "./operations";
import { draftingWorkspaces, runDraftingJob } from "./auto-drafting";
import { eventWorkspaces } from "./events";

export const defaultSchedulerIntervalMs = 15_000;

/**
 * Runs due schedules inside the runtime. Every `intervalMs` it sweeps each workspace with runnable schedules and
 * runs due jobs until none is left. Jobs are claimed through the same leases as `mivu automation tick`, so several
 * runtimes (or a runtime and a tick) never run the same job. Time decisions read the installed clock at claim time.
 */
export function startScheduler(root: string, intervalMs = defaultSchedulerIntervalMs) {
  let stopped = false;
  let sweeping: Promise<void> | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;

  async function sweep() {
    const scheduled = new Set(await scheduledWorkspaces(root));
    for (const workspace of new Set([...scheduled, ...await draftingWorkspaces(root), ...await eventWorkspaces(root)])) {
      // Webhook deliveries whose stored retry time has come (#44).
      try { await retryDueDeliveries(root, workspace); }
      catch (error) {
        console.error(JSON.stringify({ error: "scheduler_retry_failed", workspace, at: new Date(clock.now()).toISOString(),
          message: error instanceof Error ? error.message : String(error) }));
      }
      while (!stopped && scheduled.has(workspace)) {
        try {
          const result = await runDueJob(root, workspace);
          if ("status" in result && result.status === "idle") break;
        } catch (error) {
          console.error(JSON.stringify({ error: "scheduler_job_failed", workspace, at: new Date(clock.now()).toISOString(),
            message: error instanceof Error ? error.message : String(error) }));
          break;
        }
      }
      // Automatic drafting (#84): queue what reached the threshold and run queued jobs, one at a time.
      while (!stopped) {
        try { if (!await runDraftingJob(root, workspace)) break; }
        catch (error) {
          console.error(JSON.stringify({ error: "scheduler_drafting_failed", workspace, at: new Date(clock.now()).toISOString(),
            message: error instanceof Error ? error.message : String(error) }));
          break;
        }
      }
      if (stopped) return;
    }
  }

  function schedule() {
    if (stopped) return;
    timer = setTimeout(() => {
      sweeping = sweep().finally(() => { sweeping = null; schedule(); });
    }, intervalMs);
  }
  schedule();

  return {
    /** Stops the loop; resolves once any job in progress has finished. */
    async stop() {
      stopped = true;
      clearTimeout(timer);
      await sweeping;
    },
  };
}
