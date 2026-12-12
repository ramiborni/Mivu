import { Database } from "bun:sqlite";
import { join } from "node:path";
import { openHttpToolSession, ToolError } from "./http-tool";
import { openOperations } from "./operations";
import { loadWorkspaceActor, requireReviewer, type SkillActor } from "./skill-policy";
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

export async function automationAction(root: string, workspace: string, actor: SkillActor,
  action: AutomationAction, input?: string, simulateUncertain = false) {
  const store = openOperations(root, workspace);
  try {
    if (action === "list") return store.schedules();
    if (action === "jobs") return store.jobs();
    if (action === "propose") {
      const match = input?.trim().match(/^Report order ([A-Za-z0-9][A-Za-z0-9_-]{0,63}) every ([1-9]\d{0,3}) minutes?\.?$/i);
      if (!match || Number(match[2]) > 1440) {
        throw new ToolError("invalid_schedule", "Use: Report order <id> every <1–1440> minutes.");
      }
      const draft = store.propose(actor.id, match[1], Number(match[2]));
      return { ...draft, tools: ["getOrderStatus"], notification: "local fixture", approval: "workspace reviewer" };
    }
    requireReviewer(actor);
    if (action === "tick") {
      const ready = store.jobs().find((item) => item.state === "approved");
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
      const run = await runWorkspaceAgent(root, workspace, owner, "Report this order's status.", schedule.orderId);
      const notification = run.status === "completed" && run.answer.outcome === "answered"
        ? "Order " + schedule.orderId + ": " + run.answer.label : null;
      return store.finish(job, run.id, notification);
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
    const session = await openHttpToolSession(root, owner.hostTokenEnv);
    await session.call("getOrderStatus", new Map([["workspaceId", workspace], ["orderId", schedule.orderId]]));
    const receipt = destination(root, job.id, job.notification);
    return simulateUncertain || !receipt ? store.uncertain(job.id) : store.delivered(job.id, receipt);
  } finally {
    store.close();
  }
}
