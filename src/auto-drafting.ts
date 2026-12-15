import { randomUUID } from "node:crypto";
import { clock } from "./clock";
import { collections, records, serialized } from "./records";
import type { DocumentWrite } from "./store/types";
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
type Row = DraftingJob & { leaseId: string | null; leaseUntil: number | null };
/** The actor an automatic draft runs as: it may draft from any correction, and it is credited on the proposal. */
const mivu: SkillActor = { id: "mivu", role: "reviewer" };
/** Most corrections one automatic draft takes, oldest first; the rest wait for the next revision. */
export const maxDraftCorrections = 10;
const leaseMs = 30 * 60_000;

const jobs = (root: string) => records<Row>(root, collections.draftingJobs);
const show = ({ leaseId: _lease, leaseUntil: _until, ...job }: Row): DraftingJob => job;

/** Drafting jobs, newest first. */
export async function listDraftingJobs(root: string, workspace: string): Promise<DraftingJob[]> {
  return (await jobs(root).list(workspace)).map(show);
}

/** Workspaces with corrections or open drafting jobs: the ones the scheduler checks for automatic drafting. */
export async function draftingWorkspaces(root: string): Promise<string[]> {
  const withCorrections = await records(root, collections.corrections).workspaces();
  const withJobs = [];
  for (const workspace of await jobs(root).workspaces()) {
    if ((await jobs(root).list(workspace)).some((job) => job.state === "queued" || job.state === "running")) withJobs.push(workspace);
  }
  return [...new Set([...withJobs, ...withCorrections])];
}

/** A skill has an open proposal while one is pending, or approved and not yet promoted. */
async function openProposalSkills(root: string, workspace: string): Promise<Set<string>> {
  const store = openSkillStore(root, workspace);
  const active = new Map((await store.active()).map((item) => [item.skill, item.revision]));
  return new Set((await store.list()).filter((proposal) => proposal.status === "pending"
    || (proposal.status === "approved" && (proposal.revision ?? 0) > (active.get(proposal.skill) ?? 0))).map(({ skill }) => skill));
}

/**
 * Queues one drafting job per active skill revision whose counted corrections reached the workspace threshold, unless the
 * threshold is 0, the skill has an open proposal, or a job for it is already queued or running. Returns the new jobs.
 */
export async function queueDraftingJobs(root: string, workspace: string): Promise<DraftingJob[]> {
  const threshold = await draftThreshold(root, workspace);
  if (threshold === 0) return [];
  const active = await openSkillStore(root, workspace).active();
  const busy = await openProposalSkills(root, workspace);
  const queued: DraftingJob[] = [];
  for (const revision of active) {
    if (busy.has(revision.skill)) continue;
    const counted = await correctionsTowardDraft(root, workspace, revision);
    if (counted.length < threshold) continue;
    const job = await serialized(root, workspace, collections.draftingJobs, async (documents) => {
      const pending = (await documents.list<Row>(collections.draftingJobs, workspace))
        .some(({ record }) => record.skill === revision.skill && (record.state === "queued" || record.state === "running"));
      if (pending) return { writes: [], result: null };
      const row: Row = { id: "draftjob-" + randomUUID(), workspace, skill: revision.skill, proposalId: revision.proposalId,
        correctionIds: counted.slice(0, maxDraftCorrections).map(({ id }) => id), state: "queued", leaseId: null, leaseUntil: null,
        draftId: null, skillProposalId: null, error: null, message: null, createdAt: new Date(clock.now()).toISOString(), finishedAt: null };
      return { writes: [{ op: "insert", collection: collections.draftingJobs, workspace, id: row.id, record: row }], result: show(row) };
    });
    if (job) queued.push(job);
  }
  return queued;
}

/**
 * Claims one queued job under a lease, so two runtimes (or a runtime and a tick) never run it twice. A job whose lease
 * ran out while running (its process stopped) is marked failed rather than run again: drafting is never retried.
 */
function claim(root: string, workspace: string): Promise<Row | null> {
  return serialized(root, workspace, collections.draftingJobs, async (documents) => {
    const now = clock.now();
    const all = await documents.list<Row>(collections.draftingJobs, workspace);
    const writes: DocumentWrite[] = all.filter(({ record }) => record.state === "running" && (record.leaseUntil ?? 0) <= now)
      .map(({ id, version, record }) => ({ op: "update", collection: collections.draftingJobs, workspace, id, version, record: { ...record,
        state: "failed", error: "drafting_interrupted", message: "The drafting process stopped before it finished.", finishedAt: new Date(now).toISOString() } }));
    const next = all.filter(({ record }) => record.state === "queued").at(-1);
    if (!next) return { writes, result: null };
    const running: Row = { ...next.record, state: "running", leaseId: randomUUID(), leaseUntil: now + leaseMs };
    writes.push({ op: "update", collection: collections.draftingJobs, workspace, id: next.id, version: next.version, record: running });
    return { writes, result: running };
  });
}

async function finish(root: string, job: Row, outcome: Pick<DraftingJob, "state" | "draftId" | "skillProposalId" | "error" | "message">) {
  const finishedAt = new Date(clock.now()).toISOString();
  const done = await jobs(root).change(job.workspace, job.id, (current) => {
    if (current.state !== "running" || current.leaseId !== job.leaseId) throw new ToolError("job_lease_lost", "Another worker owns this drafting job.");
    return { ...current, ...outcome, finishedAt, leaseUntil: null };
  });
  if (!done) throw new ToolError("job_lease_lost", "Another worker owns this drafting job.");
  return show(done);
}

/**
 * Queues any jobs now due, then runs at most one: drafts from its corrections as Mivu, credits the proposal to
 * `mivu (N corrections)`, and announces a proposal with `skill.drafted`. Returns null when nothing was queued.
 */
export async function runDraftingJob(root: string, workspace: string): Promise<DraftingJob | null> {
  await queueDraftingJobs(root, workspace);
  const job = await claim(root, workspace);
  if (!job) return null;
  const { correctionIds } = job;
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
    const [record] = await listDrafts(root, workspace, { proposalId: subject });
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
