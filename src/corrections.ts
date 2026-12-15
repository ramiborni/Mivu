import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { isRecord, ToolError } from "./http-tool";
import type { SkillActor, WorkspaceContext } from "./skill-policy";
import { addFact, type Fact, type FactScope } from "./memory";
import { openSkillStore } from "./skill-store";
import { clock } from "./clock";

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

function open(root: string) {
  const db = new Database(join(root, ".mivu", "operations.sqlite"), { create: true });
  db.run("PRAGMA busy_timeout = 5000");
  db.run("CREATE TABLE IF NOT EXISTS corrections (id TEXT PRIMARY KEY, workspace TEXT NOT NULL, record TEXT NOT NULL)");
  db.run("CREATE TABLE IF NOT EXISTS agent_runs (id TEXT PRIMARY KEY, workspace TEXT NOT NULL, trace TEXT NOT NULL)");
  db.run("CREATE TABLE IF NOT EXISTS workspace_settings (workspace TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, " +
    "updatedBy TEXT NOT NULL, updatedAt TEXT NOT NULL, PRIMARY KEY (workspace, key))");
  return db;
}

function readRun(db: Database, workspace: string, id: string): RunTrace | null {
  const row = db.query<{ trace: string }, [string, string]>("SELECT trace FROM agent_runs WHERE workspace = ? AND id = ?").get(workspace, id);
  return row ? JSON.parse(row.trace) : null;
}

function skillsOf(run: RunTrace | null): CorrectedSkill[] {
  if (!run || !Array.isArray(run.skills)) return [];
  return run.skills.filter((entry): entry is CorrectedSkill => isRecord(entry) && typeof entry.skill === "string")
    .map(({ skill, proposalId, revision }) => ({ skill, proposalId, revision }));
}

function insert(db: Database, run: RunTrace | null, fields: Omit<Correction, "id" | "createdAt" | "question" | "skill" | "skills">) {
  const skills = skillsOf(run);
  const record: Correction = { id: randomUUID(), ...fields, createdAt: new Date(clock.now()).toISOString(),
    question: typeof run?.question === "string" ? run.question : null, skill: skills[0] ?? null, skills };
  db.run("INSERT INTO corrections (id, workspace, record) VALUES (?, ?, ?)", [record.id, record.workspace, JSON.stringify(record)]);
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
export function correctRun(root: string, workspace: string, actor: SkillActor, runId: string, text: string): Correction {
  const correction = readCorrectionText(text);
  const db = open(root);
  try {
    const run = readRun(db, workspace, runId);
    if (!run) throw new ToolError("run_not_found", "No run with this ID is visible in the workspace.");
    if (run.actor !== actor.id && actor.role !== "reviewer") {
      throw new ToolError("correction_denied", "Only the run's requester or a workspace reviewer may correct this run.");
    }
    return insert(db, run, { workspace, source: "run", runId, actionId: null, operation: null, correction,
      suggestedBody: null, author: actor.id, draftRequested: true });
  } finally { db.close(); }
}

/** Records the correction a reviewer gave while rejecting a pending action. Called by the reject path after validation. */
export function recordRejectionCorrection(root: string, workspace: string, input: {
  author: string; runId: string; actionId: string; operation: string; reason: string | null; suggestedBody: unknown; draft: boolean;
  judge?: boolean;
}): Correction {
  const db = open(root);
  try {
    return insert(db, readRun(db, workspace, input.runId), { workspace, source: "rejection", runId: input.runId,
      actionId: input.actionId, operation: input.operation, correction: input.reason,
      suggestedBody: input.suggestedBody ?? null, author: input.author, draftRequested: input.draft, ...(input.judge ? { judge: true } : {}) });
  } finally { db.close(); }
}

/**
 * Turns a correction that is really a fact ("Omar is on leave until March") into a proposed fact, with text the person
 * writes. A reviewer may make a workspace fact or a fact about the run's requester; the requester may make a fact about
 * themselves. The fact waits for confirmation like any other, and the correction stops counting toward a draft.
 */
export function correctionToFact(context: WorkspaceContext, correctionId: string, input: { scope: FactScope; text: string }): { correction: Correction; fact: Fact } {
  const { root, workspace, actor } = context;
  const db = open(root);
  let correction: Correction;
  let requester: string | null;
  try {
    const row = db.query<{ record: string }, [string, string]>("SELECT record FROM corrections WHERE workspace = ? AND id = ?").get(workspace, correctionId);
    if (!row) throw new ToolError("correction_not_found", "No correction with this ID is visible in the workspace.");
    correction = JSON.parse(row.record);
    const run = readRun(db, workspace, correction.runId);
    requester = typeof run?.actor === "string" ? run.actor : null;
  } finally { db.close(); }
  if (correction.factId) throw new ToolError("correction_already_fact", "This correction was already turned into fact " + correction.factId + ".");
  const reviewer = actor.role === "reviewer";
  if (input.scope === "workspace" ? !reviewer : !(reviewer || requester === actor.id)) {
    throw new ToolError("correction_denied", input.scope === "workspace"
      ? "Only a workspace reviewer may turn a correction into a workspace fact."
      : "Only the run's requester or a workspace reviewer may turn this correction into a fact.");
  }
  if (input.scope === "user" && !requester) throw new ToolError("correction_denied", "The corrected run has no requester to make a user fact about.");
  const fact = addFact(context, { scope: input.scope, text: input.text, ...(input.scope === "user" ? { user: requester! } : {}),
    source: { kind: "correction", correctionId } });
  const updated = { ...correction, factId: fact.id };
  const write = open(root);
  try { write.run("UPDATE corrections SET record = ? WHERE workspace = ? AND id = ?", [JSON.stringify(updated), workspace, correctionId]); }
  finally { write.close(); }
  return { correction: updated, fact };
}

export function listCorrections(root: string, workspace: string): Correction[] {
  const db = open(root);
  try {
    return db.query<{ record: string }, [string]>("SELECT record FROM corrections WHERE workspace = ? ORDER BY rowid DESC")
      .all(workspace).map(({ record }) => JSON.parse(record));
  } finally { db.close(); }
}

export function showCorrection(root: string, workspace: string, id: string): Correction {
  const db = open(root);
  try {
    const row = db.query<{ record: string }, [string, string]>("SELECT record FROM corrections WHERE workspace = ? AND id = ?").get(workspace, id);
    if (!row) throw new ToolError("correction_not_found", "No correction with this ID is visible in the workspace.");
    return JSON.parse(row.record);
  } finally { db.close(); }
}

/** Progress toward an automatic draft: corrections counted so far and the workspace's threshold (0: automatic drafting is off). */
export type DraftProgress = { corrections: number; threshold: number };
export type SkillHealth = { skill: string; proposalId: string; revision: number; runs: number; corrections: number; towardDraft: DraftProgress };

/** Corrections a skill revision needs before Mivu drafts from them on its own (#82). */
export const defaultDraftThreshold = 3;
export const maxDraftThreshold = 20;

/** The workspace's automatic drafting threshold; 0 means automatic drafting is off. */
export function draftThreshold(root: string, workspace: string): number {
  const db = open(root);
  try {
    const row = db.query<{ value: string }, [string]>("SELECT value FROM workspace_settings WHERE workspace = ? AND key = 'draftThreshold'").get(workspace);
    return row ? Number(row.value) : defaultDraftThreshold;
  } finally { db.close(); }
}

/** A reviewer sets the threshold: a whole number from 0 (off) to 20. */
export function setDraftThreshold({ root, workspace, actor }: WorkspaceContext, value: unknown): { threshold: number; updatedBy: string } {
  if (actor.role !== "reviewer") throw new ToolError("skill_review_denied", "A workspace reviewer must set the drafting threshold.");
  const threshold = typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value) : value;
  if (typeof threshold !== "number" || !Number.isInteger(threshold) || threshold < 0 || threshold > maxDraftThreshold) {
    throw new ToolError("invalid_threshold", `Supply a whole number from 0 (off) to ${maxDraftThreshold}.`);
  }
  const db = open(root);
  try {
    db.run("INSERT INTO workspace_settings (workspace, key, value, updatedBy, updatedAt) VALUES (?, 'draftThreshold', ?, ?, ?) " +
      "ON CONFLICT (workspace, key) DO UPDATE SET value = excluded.value, updatedBy = excluded.updatedBy, updatedAt = excluded.updatedAt",
    [workspace, String(threshold), actor.id, new Date(clock.now()).toISOString()]);
    return { threshold, updatedBy: actor.id };
  } finally { db.close(); }
}

/** Correction IDs a draft (made by hand or automatically) or an automatic drafting job (#84, even a failed one) already took. */
function draftedCorrections(db: Database, workspace: string): Set<string> {
  const tables = new Set(db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('skill_drafts', 'drafting_jobs')")
    .all().map(({ name }) => name));
  const drafted = tables.has("skill_drafts") ? db.query<{ record: string }, [string]>("SELECT record FROM skill_drafts WHERE workspace = ?").all(workspace)
    .flatMap(({ record }) => { const draft = JSON.parse(record) as { correctionId: string; correctionIds?: string[] };
      return draft.correctionIds ?? [draft.correctionId]; }) : [];
  const jobs = tables.has("drafting_jobs") ? db.query<{ correctionIds: string }, [string]>("SELECT correctionIds FROM drafting_jobs WHERE workspace = ?")
    .all(workspace).flatMap(({ correctionIds }) => JSON.parse(correctionIds) as string[]) : [];
  return new Set([...drafted, ...jobs]);
}

/**
 * The corrections that count toward an automatic draft of one skill revision, oldest first: made against that exact
 * revision (a run using several skills counts toward the first), not used by any draft, and not turned into a fact.
 * Promoting a new revision starts the count again; corrections on runs that used no skill never count.
 */
export function correctionsTowardDraft(root: string, workspace: string, revision: { skill: string; proposalId: string }): Correction[] {
  const db = open(root);
  try {
    const drafted = draftedCorrections(db, workspace);
    return db.query<{ record: string }, [string]>("SELECT record FROM corrections WHERE workspace = ? ORDER BY rowid").all(workspace)
      .map(({ record }) => JSON.parse(record) as Correction)
      .filter((item) => item.skill?.skill === revision.skill && item.skill.proposalId === revision.proposalId
        && item.draftRequested && !item.factId && !drafted.has(item.id));
  } finally { db.close(); }
}

/** Per active skill: how many runs used it (any revision) and how many corrections were made against runs that used it. */
export function skillHealth(root: string, workspace: string): SkillHealth[] {
  const store = openSkillStore(root, workspace);
  let active: { skill: string; proposalId: string; revision: number }[];
  try { active = store.active(); }
  finally { store.close(); }
  if (!active.length) return [];
  const db = open(root);
  try {
    const runs = db.query<{ trace: string }, [string]>("SELECT trace FROM agent_runs WHERE workspace = ?").all(workspace)
      .map(({ trace }) => new Set(skillsOf(JSON.parse(trace)).map(({ skill }) => skill)));
    const corrections = db.query<{ record: string }, [string]>("SELECT record FROM corrections WHERE workspace = ?").all(workspace)
      .map(({ record }) => new Set((JSON.parse(record) as Correction).skills.map(({ skill }) => skill)));
    const threshold = draftThreshold(root, workspace);
    return active.map(({ skill, proposalId, revision }) => ({ skill, proposalId, revision,
      runs: runs.filter((used) => used.has(skill)).length, corrections: corrections.filter((used) => used.has(skill)).length,
      towardDraft: { corrections: correctionsTowardDraft(root, workspace, { skill, proposalId }).length, threshold } }));
  } finally { db.close(); }
}
