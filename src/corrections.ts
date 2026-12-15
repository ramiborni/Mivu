import { randomUUID } from "node:crypto";
import { isRecord, ToolError } from "./http-tool";
import type { SkillActor, WorkspaceContext } from "./skill-policy";
import { addFact, type Fact, type FactScope } from "./memory";
import { openSkillStore } from "./skill-store";
import { clock } from "./clock";
import { collections, records } from "./records";

export const correctionLimit = 2_000;

/** The active skill a run used: the revision target when a skill is drafted from the correction. */
export type CorrectedSkill = { skill: string; proposalId: string; revision: number };

/**
 * What someone said was wrong with a run, kept as a candidate case whether or not a skill is drafted from it.
 * `source` is `run` (a correction of a finished run) or `rejection` (a reviewer's reason for rejecting a pending action).
 * `question` and `skill` are copied from the run when the correction is made, so a later draft does not depend on the
 * active skills at drafting time. `skill` is null when the run used no skill (a draft then creates a new skill), or when
 * the run used several (the first one is kept; see `skills`).
 */
export type Correction = {
  id: string; workspace: string; source: "run" | "rejection";
  runId: string; actionId: string | null; operation: string | null;
  correction: string | null; suggestedBody: unknown;
  author: string; createdAt: string; draftRequested: boolean;
  question: string | null; skill: CorrectedSkill | null; skills: CorrectedSkill[];
  /** A rejection whose reason is a rubric for the write's content: the fix case expects the operation and a judged pass. */
  judge?: boolean;
  /** Set when a person turned the correction into a proposed fact (#81): it then never counts toward automatic drafting. */
  factId?: string;
};

type RunTrace = { actor?: unknown; question?: unknown; skills?: unknown };

const corrections = (root: string) => records<Correction>(root, collections.corrections);
const readRun = (root: string, workspace: string, id: string) => records<RunTrace>(root, collections.runs).get(workspace, id);

function skillsOf(run: RunTrace | null): CorrectedSkill[] {
  if (!run || !Array.isArray(run.skills)) return [];
  return run.skills.filter((entry): entry is CorrectedSkill => isRecord(entry) && typeof entry.skill === "string")
    .map(({ skill, proposalId, revision }) => ({ skill, proposalId, revision }));
}

async function insert(root: string, run: RunTrace | null, fields: Omit<Correction, "id" | "createdAt" | "question" | "skill" | "skills">) {
  const skills = skillsOf(run);
  const record: Correction = { id: randomUUID(), ...fields, createdAt: new Date(clock.now()).toISOString(),
    question: typeof run?.question === "string" ? run.question : null, skill: skills[0] ?? null, skills };
  await corrections(root).insert(record.workspace, record.id, record);
  return record;
}

/** Checks correction text: trimmed, non-empty, at most `correctionLimit` characters. */
export function readCorrectionText(text: unknown): string {
  const value = typeof text === "string" ? text.trim() : "";
  if (!value || value.length > correctionLimit) {
    throw new ToolError("invalid_correction", `Supply a correction of 1 to ${correctionLimit} characters.`);
  }
  return value;
}

/** Records a correction of a finished run. Only the run's requester or a workspace reviewer may correct it. Drafting is always requested. */
export async function correctRun(root: string, workspace: string, actor: SkillActor, runId: string, text: string): Promise<Correction> {
  const correction = readCorrectionText(text);
  const run = await readRun(root, workspace, runId);
  if (!run) throw new ToolError("run_not_found", "No run with this ID is visible in the workspace.");
  if (run.actor !== actor.id && actor.role !== "reviewer") {
    throw new ToolError("correction_denied", "Only the run's requester or a workspace reviewer may correct this run.");
  }
  return insert(root, run, { workspace, source: "run", runId, actionId: null, operation: null, correction,
    suggestedBody: null, author: actor.id, draftRequested: true });
}

/** Records the correction a reviewer gave while rejecting a pending action. Called by the reject path after validation. */
export async function recordRejectionCorrection(root: string, workspace: string, input: {
  author: string; runId: string; actionId: string; operation: string; reason: string | null; suggestedBody: unknown; draft: boolean;
  judge?: boolean;
}): Promise<Correction> {
  return insert(root, await readRun(root, workspace, input.runId), { workspace, source: "rejection", runId: input.runId,
    actionId: input.actionId, operation: input.operation, correction: input.reason,
    suggestedBody: input.suggestedBody ?? null, author: input.author, draftRequested: input.draft, ...(input.judge ? { judge: true } : {}) });
}

/**
 * Turns a correction that is really a fact ("Omar is on leave until March") into a proposed fact, with text the person
 * writes. A reviewer may make a workspace fact or a fact about the run's requester; the requester may make a fact about
 * themselves. The fact waits for confirmation like any other, and the correction stops counting toward a draft.
 */
export async function correctionToFact(context: WorkspaceContext, correctionId: string, input: { scope: FactScope; text: string }): Promise<{ correction: Correction; fact: Fact }> {
  const { root, workspace, actor } = context;
  const correction = await showCorrection(root, workspace, correctionId);
  const run = await readRun(root, workspace, correction.runId);
  const requester = typeof run?.actor === "string" ? run.actor : null;
  if (correction.factId) throw new ToolError("correction_already_fact", "This correction was already turned into fact " + correction.factId + ".");
  const reviewer = actor.role === "reviewer";
  if (input.scope === "workspace" ? !reviewer : !(reviewer || requester === actor.id)) {
    throw new ToolError("correction_denied", input.scope === "workspace"
      ? "Only a workspace reviewer may turn a correction into a workspace fact."
      : "Only the run's requester or a workspace reviewer may turn this correction into a fact.");
  }
  if (input.scope === "user" && !requester) throw new ToolError("correction_denied", "The corrected run has no requester to make a user fact about.");
  const fact = await addFact(context, { scope: input.scope, text: input.text, ...(input.scope === "user" ? { user: requester! } : {}),
    source: { kind: "correction", correctionId } });
  const updated = (await corrections(root).change(workspace, correctionId, (current) => ({ ...current, factId: fact.id })))!;
  return { correction: updated, fact };
}

/** The workspace's corrections, newest first. */
export const listCorrections = (root: string, workspace: string): Promise<Correction[]> => corrections(root).list(workspace);

export async function showCorrection(root: string, workspace: string, id: string): Promise<Correction> {
  const correction = await corrections(root).get(workspace, id);
  if (!correction) throw new ToolError("correction_not_found", "No correction with this ID is visible in the workspace.");
  return correction;
}

/** Progress toward an automatic draft: corrections counted so far and the workspace's threshold (0: automatic drafting is off). */
export type DraftProgress = { corrections: number; threshold: number };
export type SkillHealth = { skill: string; proposalId: string; revision: number; runs: number; corrections: number; towardDraft: DraftProgress };

/** Corrections a skill revision needs before Mivu drafts from them on its own (#82). */
export const defaultDraftThreshold = 3;
export const maxDraftThreshold = 20;

/** A workspace setting as stored: its value, and who set it when. */
export type WorkspaceSetting = { value: unknown; updatedBy: string; updatedAt: string };
const settings = (root: string) => records<WorkspaceSetting>(root, collections.settings);

/** The workspace's automatic drafting threshold; 0 means automatic drafting is off. */
export async function draftThreshold(root: string, workspace: string): Promise<number> {
  const stored = await settings(root).get(workspace, "draftThreshold");
  return stored ? Number(stored.value) : defaultDraftThreshold;
}

/** A reviewer sets the threshold: a whole number from 0 (off) to 20. */
export async function setDraftThreshold({ root, workspace, actor }: WorkspaceContext, value: unknown): Promise<{ threshold: number; updatedBy: string }> {
  if (actor.role !== "reviewer") throw new ToolError("skill_review_denied", "A workspace reviewer must set the drafting threshold.");
  const threshold = typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value) : value;
  if (typeof threshold !== "number" || !Number.isInteger(threshold) || threshold < 0 || threshold > maxDraftThreshold) {
    throw new ToolError("invalid_threshold", `Supply a whole number from 0 (off) to ${maxDraftThreshold}.`);
  }
  await settings(root).put(workspace, "draftThreshold", { value: threshold, updatedBy: actor.id, updatedAt: new Date(clock.now()).toISOString() });
  return { threshold, updatedBy: actor.id };
}

/** Correction IDs a draft (made by hand or automatically) or an automatic drafting job (#84, even a failed one) already took. */
async function draftedCorrections(root: string, workspace: string): Promise<Set<string>> {
  const drafts = await records<{ correctionId: string; correctionIds?: string[] }>(root, collections.drafts).list(workspace);
  const jobs = await records<{ correctionIds: string[] }>(root, collections.draftingJobs).list(workspace);
  return new Set([...drafts.flatMap((draft) => draft.correctionIds ?? [draft.correctionId]), ...jobs.flatMap((job) => job.correctionIds)]);
}

/**
 * The corrections that count toward an automatic draft of one skill revision, oldest first: made against that exact
 * revision (a run using several skills counts toward the first), not used by any draft, and not turned into a fact.
 * Promoting a new revision starts the count again; corrections on runs that used no skill never count.
 */
export async function correctionsTowardDraft(root: string, workspace: string, revision: { skill: string; proposalId: string }): Promise<Correction[]> {
  const drafted = await draftedCorrections(root, workspace);
  return (await listCorrections(root, workspace)).reverse()
    .filter((item) => item.skill?.skill === revision.skill && item.skill.proposalId === revision.proposalId
      && item.draftRequested && !item.factId && !drafted.has(item.id));
}

/** Per active skill: how many runs used it (any revision) and how many corrections were made against runs that used it. */
export async function skillHealth(root: string, workspace: string): Promise<SkillHealth[]> {
  const active = await openSkillStore(root, workspace).active();
  if (!active.length) return [];
  const runs = (await records<RunTrace>(root, collections.runs).list(workspace)).map((run) => new Set(skillsOf(run).map(({ skill }) => skill)));
  const used = (await listCorrections(root, workspace)).map((item) => new Set(item.skills.map(({ skill }) => skill)));
  const threshold = await draftThreshold(root, workspace);
  return Promise.all(active.map(async ({ skill, proposalId, revision }) => ({ skill, proposalId, revision,
    runs: runs.filter((names) => names.has(skill)).length, corrections: used.filter((names) => names.has(skill)).length,
    towardDraft: { corrections: (await correctionsTowardDraft(root, workspace, { skill, proposalId })).length, threshold } })));
}
