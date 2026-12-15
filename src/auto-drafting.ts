import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { clock } from "./clock";
import { correctionsTowardDraft, draftThreshold } from "./corrections";
import { deliverEvent, dropDelivery, dueDeliveries, subscribedDestinations } from "./destinations";
import { ToolError } from "./http-tool";
import { draftFromCorrections, listDrafts, type DraftRecord } from "./skill-drafting";
import type { SkillActor } from "./skill-policy";
import { openSkillStore } from "./skill-store";

/**
 * Drafting on a threshold (#84). When a skill revision collects enough corrections, one drafting job is queued; the
 * runtime scheduler or `mivu automation tick` claims it under a lease and drafts once from all of them. The proposal
 * still needs a reviewer: nothing is promoted automatically. A job that fails is recorded and never retried, and its
 * corrections stop counting, so the same corrections are never drafted twice.
 */
export type DraftingJob = {
  id: string; workspace: string; skill: string; proposalId: string; correctionIds: string[];
  state: "queued" | "running" | "proposed" | "no_pass" | "failed";
  draftId: string | null; skillProposalId: string | null; error: string | null; message: string | null;
  createdAt: string; finishedAt: string | null;
};
type Row = Omit<DraftingJob, "correctionIds"> & { correctionIds: string; leaseId: string | null; leaseUntil: number | null };

/** The actor an automatic draft runs as: it may draft from any correction, and it is credited on the proposal. */
const mivu: SkillActor = { id: "mivu", role: "reviewer" };
/** Most corrections one automatic draft takes, oldest first; the rest wait for the next revision. */
export const maxDraftCorrections = 10;
const leaseMs = 30 * 60_000;

function open(root: string) {
  const db = new Database(join(root, ".mivu", "operations.sqlite"), { create: true });
  db.run("PRAGMA busy_timeout = 5000");
  db.run("CREATE TABLE IF NOT EXISTS drafting_jobs (id TEXT PRIMARY KEY, workspace TEXT NOT NULL, skill TEXT NOT NULL, " +
    "proposalId TEXT NOT NULL, correctionIds TEXT NOT NULL, state TEXT NOT NULL, leaseId TEXT, leaseUntil INTEGER, draftId TEXT, " +
    "skillProposalId TEXT, error TEXT, message TEXT, createdAt TEXT NOT NULL, finishedAt TEXT)");
  return db;
}

function show({ leaseId: _lease, leaseUntil: _until, ...row }: Row): DraftingJob {
  return { ...row, correctionIds: JSON.parse(row.correctionIds) };
}

/** Drafting jobs, newest first. */
export function listDraftingJobs(root: string, workspace: string): DraftingJob[] {
  const db = open(root);
  try {
    return db.query<Row, [string]>("SELECT * FROM drafting_jobs WHERE workspace = ? ORDER BY rowid DESC").all(workspace).map(show);
  } finally { db.close(); }
}

/** Workspaces with corrections or drafting jobs: the ones the scheduler checks for automatic drafting. */
export function draftingWorkspaces(root: string): string[] {
  const db = open(root);
  try {
    const hasCorrections = db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'corrections'").get()!.n;
    return db.query<{ workspace: string }, []>("SELECT workspace FROM drafting_jobs WHERE state IN ('queued', 'running')"
      + (hasCorrections ? " UNION SELECT workspace FROM corrections" : "")).all().map(({ workspace }) => workspace);
  } finally { db.close(); }
}

/** A skill has an open proposal while one is pending, or approved and not yet promoted. */
function openProposalSkills(root: string, workspace: string): Set<string> {
  const store = openSkillStore(root, workspace);
  try {
    const active = new Map(store.active().map((item) => [item.skill, item.revision]));
    return new Set(store.list().filter((proposal) => proposal.status === "pending"
      || (proposal.status === "approved" && (proposal.revision ?? 0) > (active.get(proposal.skill) ?? 0))).map(({ skill }) => skill));
  } finally { store.close(); }
}

/**
 * Queues one drafting job per active skill revision whose counted corrections reached the workspace threshold, unless the
 * threshold is 0, the skill has an open proposal, or a job for it is already queued or running. Returns the new jobs.
 */
export function queueDraftingJobs(root: string, workspace: string): DraftingJob[] {
  const threshold = draftThreshold(root, workspace);
  if (threshold === 0) return [];
  const store = openSkillStore(root, workspace);
  let active: { skill: string; proposalId: string }[];
  try { active = store.active(); } finally { store.close(); }
  const busy = openProposalSkills(root, workspace);
  const queued: DraftingJob[] = [];
  for (const revision of active) {
    if (busy.has(revision.skill)) continue;
    const counted = correctionsTowardDraft(root, workspace, revision);
    if (counted.length < threshold) continue;
    const db = open(root);
    try {
      const job = db.transaction(() => {
        const pending = db.query<{ n: number }, [string, string]>(
          "SELECT COUNT(*) AS n FROM drafting_jobs WHERE workspace = ? AND skill = ? AND state IN ('queued', 'running')").get(workspace, revision.skill)!.n;
        if (pending) return null;
        const row: Row = { id: "draftjob-" + randomUUID(), workspace, skill: revision.skill, proposalId: revision.proposalId,
          correctionIds: JSON.stringify(counted.slice(0, maxDraftCorrections).map(({ id }) => id)), state: "queued", leaseId: null, leaseUntil: null,
          draftId: null, skillProposalId: null, error: null, message: null, createdAt: new Date(clock.now()).toISOString(), finishedAt: null };
        db.run("INSERT INTO drafting_jobs (id, workspace, skill, proposalId, correctionIds, state, createdAt) VALUES (?, ?, ?, ?, ?, 'queued', ?)",
          [row.id, workspace, row.skill, row.proposalId, row.correctionIds, row.createdAt]);
        return show(row);
      }).immediate();
      if (job) queued.push(job);
    } finally { db.close(); }
  }
  return queued;
}

/**
 * Claims one queued job under a lease, so two runtimes (or a runtime and a tick) never run it twice. A job whose lease
 * ran out while running (its process stopped) is marked failed rather than run again: drafting is never retried.
 */
function claim(root: string, workspace: string): Row | null {
  const db = open(root);
  try {
    return db.transaction(() => {
      const now = clock.now();
      db.run("UPDATE drafting_jobs SET state = 'failed', error = 'drafting_interrupted', message = 'The drafting process stopped before it finished.', "
        + "finishedAt = ? WHERE workspace = ? AND state = 'running' AND leaseUntil <= ?", [new Date(now).toISOString(), workspace, now]);
      const row = db.query<Row, [string]>("SELECT * FROM drafting_jobs WHERE workspace = ? AND state = 'queued' ORDER BY rowid LIMIT 1").get(workspace);
      if (!row) return null;
      const leaseId = randomUUID();
      db.run("UPDATE drafting_jobs SET state = 'running', leaseId = ?, leaseUntil = ? WHERE id = ? AND state = 'queued'", [leaseId, now + leaseMs, row.id]);
      return { ...row, state: "running" as const, leaseId, leaseUntil: now + leaseMs };
    }).immediate();
  } finally { db.close(); }
}

function finish(root: string, job: Row, outcome: Pick<DraftingJob, "state" | "draftId" | "skillProposalId" | "error" | "message">) {
  const db = open(root);
  try {
    const finishedAt = new Date(clock.now()).toISOString();
    const change = db.run("UPDATE drafting_jobs SET state = ?, draftId = ?, skillProposalId = ?, error = ?, message = ?, finishedAt = ?, leaseUntil = NULL "
      + "WHERE id = ? AND state = 'running' AND leaseId = ?",
    [outcome.state, outcome.draftId, outcome.skillProposalId, outcome.error, outcome.message, finishedAt, job.id, job.leaseId]);
    if (!change.changes) throw new ToolError("job_lease_lost", "Another worker owns this drafting job.");
    return show({ ...job, ...outcome, finishedAt });
  } finally { db.close(); }
}

/**
 * Queues any jobs now due, then runs at most one: drafts from its corrections as Mivu, credits the proposal to
 * `mivu (N corrections)`, and announces a proposal with `skill.drafted`. Returns null when nothing was queued.
 */
export async function runDraftingJob(root: string, workspace: string): Promise<DraftingJob | null> {
  queueDraftingJobs(root, workspace);
  const job = claim(root, workspace);
  if (!job) return null;
  const correctionIds = JSON.parse(job.correctionIds) as string[];
  let record: DraftRecord;
  try {
    record = await draftFromCorrections(root, workspace, mivu, correctionIds, { proposedBy: "mivu (" + correctionIds.length + " corrections)" });
  } catch (error) {
    if (!(error instanceof ToolError)) throw error;
    return finish(root, job, { state: "failed", draftId: null, skillProposalId: null, error: error.code, message: error.message });
  }
  const done = finish(root, job, { state: record.status, draftId: record.id, skillProposalId: record.proposalId, error: null, message: null });
  if (record.proposalId) await announceDraft(root, workspace, record);
  return done;
}

/** The `skill.drafted` payload: what was proposed and how its rounds went, never the trace or tool results. */
function draftedPayload(workspace: string, record: DraftRecord) {
  return (deliveryId: string, at: string) => ({
    deliveryId, event: "skill.drafted", workspace, at,
    proposal: { id: record.proposalId, skill: record.skill, revises: record.revises?.revision ?? null },
    correctionIds: record.correctionIds ?? [record.correctionId],
    rounds: record.rounds.map((round) => ({
      passed: round.passed, violations: round.violations, size: round.size, cost: round.cost,
      cases: [round.cases.fix, ...round.cases.fixes ?? [], ...round.cases.variations].filter((item) => !!item)
        .map((item) => ({ id: item!.id, passed: item!.candidatePassed })),
      heldOut: round.cases.heldOut.map((item) => ({ id: item.id, passed: item.candidatePassed, regressed: item.regressed })),
    })),
  });
}

async function announceDraft(root: string, workspace: string, record: DraftRecord) {
  for (const name of await subscribedDestinations(root, workspace, "skill.drafted")) {
    try { await deliverEvent(root, workspace, name, "skill.drafted", record.proposalId!, draftedPayload(workspace, record)); }
    catch (error) { if (!(error instanceof ToolError)) throw error; }
  }
}

/** Resends due `skill.drafted` deliveries under their delivery ID; one whose proposal is gone is dropped. */
export async function retryDraftedNotices(root: string, workspace: string) {
  const results: Record<string, unknown>[] = [];
  const due = await dueDeliveries(root, workspace, "skill.drafted");
  for (const { destination, subject } of due) {
    const [record] = listDrafts(root, workspace, { proposalId: subject });
    if (!record) {
      await dropDelivery(root, workspace, destination, "skill.drafted", subject, "proposal_not_found");
      results.push({ proposalId: subject, destination, state: "dropped" });
      continue;
    }
    try {
      const outcome = await deliverEvent(root, workspace, destination, "skill.drafted", subject, draftedPayload(workspace, record));
      results.push({ proposalId: subject, destination, ...outcome });
    } catch (error) {
      if (!(error instanceof ToolError)) throw error;
      results.push({ proposalId: subject, destination, error: error.code });
    }
  }
  return results;
}
