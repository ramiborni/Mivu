import { Database } from "bun:sqlite";
import type { RecordedFact } from "./memory";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { LoopOutcome, Step } from "./agent-loop";
import { clock } from "./clock";
import { showCorrection, type Correction, type CorrectedSkill } from "./corrections";
import type { Expectation } from "./expectations";
import { isRecord, ToolError } from "./http-tool";
import { openModel, type Model, type ModelUsage } from "./model";
import type { SkillActor } from "./skill-policy";
import { mergeFixtures, replayCaseSet, type CaseError, type FetchedReads, type Fixture } from "./skill-replay";
import { openSkillStore } from "./skill-store";
import { heldOutCases, recordLearning, saveHeldOutReads } from "./skill-learning";

/**
 * Skill drafting from a correction: one round. The correction becomes a fix case (the corrected run's question, its
 * recorded tool results as fixtures, and an expectation from the correction); the model suggests up to 2 variations the
 * reviewer accepts or drops; the model drafts the skill the run used (or a new skill), the draft is checked against the
 * size limits and replayed; a passing draft becomes an ordinary skill proposal, anything else a no-pass record.
 *
 * Held-out cases are replayed for the report only. They never reach the drafting prompt.
 *
 * Read-through replay (#65): the fix case carries the run's requester, so a draft that makes the agent read something the
 * run did not is answered by the host, as that requester, and the read is saved into the case. Where saved reads live:
 * - fix case and variations (they share the fix case's reads): the `correction_reads` table, keyed by correction, added to
 *   the fix case whenever the correction is drafted again, and kept in the learning record of a proposal drafted from it;
 * - a retained `fix-<id>` held-out case: its row in `held_out_cases`;
 * - an operator's held-out case: its entry in the held-out file (`.mivu/held-out/<ws>.json` or `--held-out`);
 * - a `mivu skill replay --cases` file: that file.
 * Rounds run one after another and each starts from the reads earlier rounds saved; concurrent drafts merge, never overwrite.
 * A case whose read is refused, or whose host cannot be reached, errors with that reason: it is not a failed draft, and
 * drafting stops there and reports it.
 */

export const maxSkillCharacters = 16_000;
export const maxGrowth = 0.2;
const maxVariations = 2;
export const maxRounds = 3;
const budgetErrors = ["model_budget_exceeded", "model_cost_unreported"];

export type Variation = { id: string; question: string };
/** A case the previous round's draft failed: fed back into the next drafting prompt (the reflective loop, #38). */
export type FailingCase = { id: string; question: string; failures: string[]; answer: string | null; steps: Step[] };
export type CaseResult = {
  id: string; question: string; baselinePassed: boolean; candidatePassed: boolean; failures: string[];
  judged?: unknown; answer: string | null; steps: Step[];
  /** The judge gave no verdict twice: the case does not pass, and is labelled inconclusive rather than failed. */
  inconclusive?: true;
  /** The case could not be replayed (a refused read, an unreachable host): neither passed nor failed. */
  error?: CaseError;
  /**
   * The run without the draft (the current skills), as replay ran it this round: its answer, failures and verdict (#71).
   * It is a fresh model run, so it can differ from the corrected run and from a later `mivu skill replay`.
   */
  baseline?: { answer: string | null; failures: string[]; judged?: unknown };
};
/** `failures`: why the case failed with the current skills (before) and with the draft (after); empty when it passed. */
export type HeldOutResult = { id: string; baselinePassed: boolean; candidatePassed: boolean; regressed: boolean;
  failures: { before: string[]; after: string[] }; error?: CaseError };
export type Cost = { inputTokens: number; outputTokens: number; usd: number | null };
export type Round = {
  draft: string; passed: boolean; violations: string[];
  size: { before: number; after: number; change: number; growth: number | null };
  /** `fixes`: the fix cases of the other corrections when a draft comes from several (#83). */
  cases: { fix: CaseResult | null; fixes?: CaseResult[]; variations: CaseResult[]; heldOut: HeldOutResult[] };
  cost: Cost;
};
export type DraftRecord = {
  id: string; workspace: string; correctionId: string; status: "proposed" | "no_pass"; proposalId: string | null;
  /** Every correction the draft came from, `correctionId` first; absent for a draft from one correction. */
  correctionIds?: string[];
  skill: string; revises: CorrectedSkill | null; variations: { suggested: Variation[]; accepted: string[] };
  createdBy: string; createdAt: string; model: string; rounds: Round[];
  /** Set when the spending cap stopped the loop after at least one round: the rounds run so far are kept. */
  stopped?: { error: string; message: string };
};
export type DraftOptions = {
  /** Variation IDs the reviewer accepts; any other suggested variation is dropped. Default: none. */
  accept?: string[];
  /** A version 2 replay case file of held-out cases. Default `.mivu/held-out/<workspace>.json` when it exists. */
  heldOut?: string;
};

/** Everything one drafting round needs, gathered once per correction. #38 builds this once and calls `draftRound` per round. */
export type DraftContext = {
  root: string; workspace: string; correction: Correction; skill: string; base: { ref: CorrectedSkill; draft: string } | null;
  trace: { question: string; steps: Step[]; answer: string | null; today?: string };
  fixCase: { id: string; question: string; today?: string; requester?: string; fixtures: unknown[]; expect: Expectation; facts?: RecordedFact[] };
  variations: Variation[]; heldOut: { schemaVersion: 2; cases: unknown[] } | null;
  /** The held-out file the operator named, if any: saved reads of its cases go back into it. */
  heldOutFile?: string;
  /** The other corrections of a draft from several (#83), each with its own fix case (`fix-2`, `fix-3`, ...). */
  others?: OtherCorrection[];
};
type OtherCorrection = Pick<DraftContext, "correction" | "trace" | "fixCase">;

function open(root: string) {
  const db = new Database(join(root, ".mivu", "operations.sqlite"), { create: true });
  db.run("PRAGMA busy_timeout = 5000");
  db.run("CREATE TABLE IF NOT EXISTS agent_runs (id TEXT PRIMARY KEY, workspace TEXT NOT NULL, trace TEXT NOT NULL)");
  db.run("CREATE TABLE IF NOT EXISTS correction_variations (correctionId TEXT NOT NULL, workspace TEXT NOT NULL, record TEXT NOT NULL, PRIMARY KEY (workspace, correctionId))");
  db.run("CREATE TABLE IF NOT EXISTS correction_reads (correctionId TEXT NOT NULL, workspace TEXT NOT NULL, fixtures TEXT NOT NULL, PRIMARY KEY (workspace, correctionId))");
  db.run("CREATE TABLE IF NOT EXISTS skill_drafts (id TEXT PRIMARY KEY, workspace TEXT NOT NULL, correctionId TEXT NOT NULL, proposalId TEXT, record TEXT NOT NULL)");
  return db;
}

function withDb<T>(root: string, fn: (db: Database) => T): T {
  const db = open(root);
  try { return fn(db); } finally { db.close(); }
}

function savedReads(db: Database, workspace: string, correctionId: string): unknown[] {
  const row = db.query<{ fixtures: string }, [string, string]>(
    "SELECT fixtures FROM correction_reads WHERE workspace = ? AND correctionId = ?").get(workspace, correctionId);
  return row ? JSON.parse(row.fixtures) : [];
}

/** Saves reads performed for the fix case or a variation, merged with what another draft of this correction saved. */
function saveCorrectionReads(root: string, workspace: string, correctionId: string, reads: Fixture[]) {
  if (!reads.length) return;
  withDb(root, (db) => db.transaction(() => {
    db.run("INSERT OR REPLACE INTO correction_reads (correctionId, workspace, fixtures) VALUES (?, ?, ?)",
      [correctionId, workspace, JSON.stringify(mergeFixtures(savedReads(db, workspace, correctionId), reads))]);
  })());
}

/** Opens the workspace model with a spending tally; the cap (MIVU_MODEL_MAX_USD) covers every call made through it. */
function meteredModel(): { model: Model; cost: () => Cost } {
  const usages: (ModelUsage | null)[] = [];
  const model = openModel((usage) => usages.push(usage));
  return {
    model,
    cost: () => ({
      inputTokens: usages.reduce((sum, usage) => sum + (usage?.inputTokens ?? 0), 0),
      outputTokens: usages.reduce((sum, usage) => sum + (usage?.outputTokens ?? 0), 0),
      usd: usages.every((usage) => usage?.costUsd !== undefined)
        ? usages.reduce((sum, usage) => sum + (usage?.costUsd ?? 0), 0) : null,
    }),
  };
}

function authorize(correction: Correction, actor: SkillActor) {
  if (correction.author !== actor.id && actor.role !== "reviewer") {
    throw new ToolError("draft_denied", "Only the correction's author or a workspace reviewer may draft from it.");
  }
  if (!correction.draftRequested) {
    throw new ToolError("draft_not_requested", "This rejection was recorded without the draft flag, so no skill is drafted from it.");
  }
  if (!correction.question) throw new ToolError("invalid_correction", "The corrected run has no question to replay.");
}

function argText(value: unknown) {
  return typeof value === "string" ? value : (typeof value === "number" && Number.isFinite(value)) || typeof value === "boolean" ? String(value) : null;
}

/** The run's recorded host responses as replay fixtures: completed reads and host errors. Proposed writes are not replayed. */
function fixturesOf(steps: Step[]) {
  const fixtures: unknown[] = [];
  for (const step of steps) {
    if (step.status === "proposed" || (step.status === "failed" && (!step.httpStatus || step.httpStatus < 400 || step.httpStatus > 599))) continue;
    const args: Record<string, string> = {};
    let scalar = true;
    for (const [key, value] of Object.entries(step.args)) {
      const text = argText(value);
      if (text === null) scalar = false; else args[key] = text;
    }
    if (!scalar) continue;
    fixtures.push(step.status === "completed" ? { tool: step.tool, args, result: step.result ?? null } : { tool: step.tool, args, status: step.httpStatus });
    if (fixtures.length === 20) break;
  }
  return fixtures;
}

/**
 * A run correction is judged against the correction text; a rejection expects no write, or the suggested body, or (with the
 * judge flag) the same operation with its content judged against the reason. A write is never decided by the judge alone.
 */
function fixExpectation(correction: Correction): Expectation {
  if (correction.source === "rejection" && correction.judge && correction.operation) {
    return { write: { operation: correction.operation }, judge: (correction.correction ?? "").slice(0, 500) };
  }
  if (correction.source === "rejection") {
    return correction.suggestedBody !== null && correction.suggestedBody !== undefined && correction.operation
      ? { write: { operation: correction.operation, body: correction.suggestedBody } } : { write: false };
  }
  return { judge: (correction.correction ?? "").slice(0, 500) };
}

async function loadContext(root: string, workspace: string, correction: Correction, heldOutFile?: string): Promise<DraftContext> {
  const { run, reads } = withDb(root, (db) => ({ run: db.query<{ trace: string }, [string, string]>(
    "SELECT trace FROM agent_runs WHERE workspace = ? AND id = ?").get(workspace, correction.runId), reads: savedReads(db, workspace, correction.id) }));
  if (!run) throw new ToolError("run_not_found", "The corrected run is no longer visible in the workspace.");
  const trace = JSON.parse(run.trace) as Partial<LoopOutcome> & { startedAt?: string; actor?: string; memory?: { facts?: RecordedFact[] } };
  // The fix case replays with the facts the corrected run had, not with today's memory (#79).
  const facts = Array.isArray(trace.memory?.facts) && trace.memory.facts.length ? { facts: trace.memory.facts } : {};
  const steps = Array.isArray(trace.steps) ? trace.steps as Step[] : [];
  const today = typeof trace.startedAt === "string" ? trace.startedAt.slice(0, 10) : undefined;
  // The revision target is fixed by the run: the first active skill it used, else a new skill named after the correction.
  let base: DraftContext["base"] = null;
  if (correction.skill) {
    const store = openSkillStore(root, workspace);
    try { base = { ref: correction.skill, draft: store.show(correction.skill.proposalId).draft }; }
    finally { store.close(); }
  }
  const question = correction.question!;
  return heldOutCases(root, workspace, heldOutFile).then((heldOut) => ({
    root, workspace, correction, base, heldOut, ...(heldOutFile ? { heldOutFile } : {}),
    skill: correction.skill?.skill ?? "correction-" + correction.id.replace(/[^a-zA-Z0-9]/g, "").slice(0, 12),
    trace: { question, steps, answer: trace.status === "completed" && typeof trace.answer === "string" ? trace.answer : null, today },
    fixCase: { id: "fix", question, ...(today ? { today } : {}), ...(typeof trace.actor === "string" ? { requester: trace.actor } : {}),
      fixtures: mergeFixtures(fixturesOf(steps), reads as Fixture[]), expect: fixExpectation(correction), ...facts },
    variations: [],
  }));
}

function text(message: Record<string, unknown>) {
  const content = typeof message.content === "string" ? message.content.trim() : "";
  return content.replace(/^```[a-z]*\s*\n?|\n?\s*```$/g, "").trim();
}

/** Asks the model for up to 2 rewordings of the fix case's question, stored for the reviewer to accept or drop. */
async function suggest(context: DraftContext, model: Model): Promise<Variation[]> {
  const message = await model.complete({ messages: [
    { role: "system", content: "You suggest test questions for a workspace skill. Reply with only a JSON object: "
      + "{\"variations\": [\"question\", ...]} with at most " + maxVariations + " questions that ask for the same thing in other words "
      + "and are answerable from the same tool results." },
    { role: "user", content: "Question:\n" + context.fixCase.question + "\n\nCorrection:\n" + (context.correction.correction ?? "(none)") },
  ] });
  let parsed: unknown;
  try { parsed = JSON.parse(text(message)); } catch { parsed = null; }
  const list = isRecord(parsed) && Array.isArray(parsed.variations) ? parsed.variations : [];
  return list.filter((item): item is string => typeof item === "string" && item.trim().length > 0 && item.length <= 1_000)
    .slice(0, maxVariations).map((question, index) => ({ id: "v" + (index + 1), question: question.trim() }));
}

/** The drafting prompt. It sees the correction, the run's trace, the fix case and accepted variations, and earlier failures: never held-out cases. */
function draftMessages(context: DraftContext, accepted: Variation[], failures: FailingCase[], previous: string | null) {
  const current = previous ?? context.base?.draft ?? null;
  const limit = context.base ? Math.min(maxSkillCharacters, Math.floor(context.base.draft.length * (1 + maxGrowth))) : maxSkillCharacters;
  const lines = [
    "Correction (" + context.correction.source + "):\n" + (context.correction.correction ?? "(no reason given)"),
    ...(context.correction.suggestedBody != null
      ? ["The write " + context.correction.operation + " should have had this body:\n" + JSON.stringify(context.correction.suggestedBody)] : []),
    "Run question:\n" + context.trace.question,
    "Run steps:\n" + JSON.stringify(context.trace.steps.map((step) => ({ tool: step.tool, args: step.args, status: step.status,
      ...(step.status === "completed" ? { result: step.result } : step.status === "failed" ? { error: step.error } : {}) }))).slice(0, 8_000),
    "Run answer:\n" + (context.trace.answer ?? "(none)"),
    ...(context.others ?? []).map((other, index) => "Correction " + (index + 2) + " (" + other.correction.source + "):\n"
      + (other.correction.correction ?? "(no reason given)") + "\nIts run question:\n" + other.trace.question
      + "\nIts run answer:\n" + (other.trace.answer ?? "(none)")),
    "Test cases the skill must pass:\n" + [context.fixCase, ...accepted].map((item) => "- " + item.question).join("\n")
      + "\nExpectation: " + JSON.stringify(context.fixCase.expect)
      + (context.others ?? []).map((other) => "\n- " + other.fixCase.question + "\nExpectation: " + JSON.stringify(other.fixCase.expect)).join(""),
    ...(failures.length ? ["The previous draft failed these cases:\n" + JSON.stringify(failures).slice(0, 8_000)] : []),
    current ? "Current text of skill \"" + context.skill + "\" (revise it):\n" + current : "Write a new skill \"" + context.skill + "\".",
    "Limit: at most " + limit + " characters.",
  ];
  return [
    { role: "system", content: "You write a Mivu workspace skill: short Markdown instructions the agent follows on every request. "
      + "Fix the behaviour the correction describes without changing unrelated behaviour. Do not copy customer data from the tool results. "
      + "Reply with only the full Markdown text of the skill." },
    { role: "user", content: lines.join("\n\n") },
  ];
}

function sizeOf(context: DraftContext, draft: string): { size: Round["size"]; violations: string[] } {
  const before = context.base?.draft.length ?? 0;
  const growth = before ? (draft.length - before) / before : null;
  const violations: string[] = [];
  if (!draft) violations.push("empty draft");
  if (draft.length > maxSkillCharacters) violations.push("draft exceeds " + maxSkillCharacters + " characters");
  if (growth !== null && growth > maxGrowth) violations.push("draft grows more than 20% over the skill it revises");
  return { size: { before, after: draft.length, change: draft.length - before, growth }, violations };
}

function result(row: any): CaseResult {
  if (row.caseError) {
    return { id: row.id, question: row.question, baselinePassed: false, candidatePassed: false, failures: [], answer: null, steps: [], error: row.caseError };
  }
  return { id: row.id, question: row.question, baselinePassed: row.baselinePassed, candidatePassed: row.candidatePassed,
    failures: row.candidate.failures, ...(row.candidate.judged !== undefined ? { judged: row.candidate.judged } : {}),
    answer: row.candidate.status === "completed" ? row.candidate.answer : null, steps: row.candidate.steps,
    ...(row.candidateInconclusive ? { inconclusive: true as const } : {}),
    baseline: { answer: row.baseline.status === "completed" ? row.baseline.answer : null, failures: row.baseline.failures,
      ...(row.baseline.judged !== undefined ? { judged: row.baseline.judged } : {}) } };
}

function stopOnBudget(report: { cases: any[] }) {
  for (const row of report.cases) for (const side of [row.baseline, row.candidate]) {
    if (side.status === "failed" && (side.error === "model_budget_exceeded" || side.error === "model_cost_unreported")) {
      throw new ToolError(side.error, side.message ?? "This run reached its MIVU_MODEL_MAX_USD spending cap.");
    }
  }
}

/**
 * One drafting round: draft (or revise `previous`), check the size limits, replay on the fix case and accepted variations,
 * then on held-out cases for the report. Does not store anything. Throws the model's budget error when the cap is hit.
 */
export async function draftRound(context: DraftContext, input: {
  model: Model; cost: () => Cost; accepted: Variation[]; failures?: FailingCase[]; previous?: string | null;
}): Promise<Round> {
  const draft = text(await input.model.complete({ messages: draftMessages(context, input.accepted, input.failures ?? [], input.previous ?? null) }));
  const { size, violations } = sizeOf(context, draft);
  const cases: Round["cases"] = { fix: null, variations: [], heldOut: [] };
  if (!violations.length) {
    const revision = { id: "draft", skill: context.skill, baseRevision: context.base?.ref.revision ?? 0, revision: null, draft };
    const others = context.others ?? [];
    const replay = await replayCaseSet(context.root, context.workspace, revision, { schemaVersion: 2, cases: [
      context.fixCase, ...others.map((other) => other.fixCase),
      ...input.accepted.map((item) => ({ ...context.fixCase, id: item.id, question: item.question })),
    ] }, input.model);
    stopOnBudget(replay);
    // Reads saved by a fix case stay with it; a variation's reads join the first fix case, which the variations share.
    const fetched = replay.fetched as FetchedReads;
    for (const other of others) {
      const reads = fetched[other.fixCase.id] ?? [];
      other.fixCase.fixtures = mergeFixtures(other.fixCase.fixtures, reads);
      saveCorrectionReads(context.root, context.workspace, other.correction.id, reads);
    }
    const otherIds = new Set(others.map((other) => other.fixCase.id));
    const reads = Object.entries(fetched).filter(([id]) => !otherIds.has(id)).flatMap(([, items]) => items);
    context.fixCase.fixtures = mergeFixtures(context.fixCase.fixtures, reads);
    saveCorrectionReads(context.root, context.workspace, context.correction.id, reads);
    cases.fix = result(replay.cases[0]);
    if (others.length) cases.fixes = replay.cases.slice(1, 1 + others.length).map(result);
    cases.variations = replay.cases.slice(1 + others.length).map(result);
    if (context.heldOut) {
      const held = await replayCaseSet(context.root, context.workspace, revision, context.heldOut, input.model, { requireRequester: true });
      stopOnBudget(held);
      // Each held-out case keeps its own reads; none reach the fix case or the drafting prompt.
      const fetched = held.fetched as FetchedReads;
      for (const entry of context.heldOut.cases) {
        if (isRecord(entry) && typeof entry.id === "string" && fetched[entry.id] && Array.isArray(entry.fixtures)) {
          entry.fixtures = mergeFixtures(entry.fixtures, fetched[entry.id]);
        }
      }
      await saveHeldOutReads(context.root, context.workspace, fetched, context.heldOutFile);
      cases.heldOut = held.cases.map((row: any) => ({ id: row.id, baselinePassed: row.baselinePassed, candidatePassed: row.candidatePassed,
        regressed: row.baselinePassed && !row.candidatePassed && !row.caseError,
        failures: { before: row.baseline.failures ?? [], after: row.candidate.failures ?? [] }, ...(row.caseError ? { error: row.caseError } : {}) }));
    }
  }
  const passed = !violations.length && !!cases.fix?.candidatePassed && (cases.fixes ?? []).every((item) => item.candidatePassed)
    && cases.variations.every((item) => item.candidatePassed);
  return { draft, passed, violations, size, cases, cost: input.cost() };
}

/** The fix and variation cases a round failed, as input for the next round. Held-out cases are never included. */
export function failingCases(round: Round): FailingCase[] {
  return [round.cases.fix, ...round.cases.fixes ?? [], ...round.cases.variations].filter((item): item is CaseResult => !!item && !item.candidatePassed && !item.error)
    .map(({ id, question, failures, answer, steps }) => ({ id, question, failures, answer, steps }));
}

/** Suggests (once) and returns the variations for a correction. Stored, so the reviewer accepts or drops a fixed list. */
export async function suggestVariations(root: string, workspace: string, actor: SkillActor, correctionId: string, model?: Model) {
  const correction = showCorrection(root, workspace, correctionId);
  authorize(correction, actor);
  const stored = withDb(root, (db) => db.query<{ record: string }, [string, string]>(
    "SELECT record FROM correction_variations WHERE workspace = ? AND correctionId = ?").get(workspace, correctionId));
  if (stored) return JSON.parse(stored.record) as { correctionId: string; variations: Variation[] };
  const context = await loadContext(root, workspace, correction);
  const variations = await suggest(context, model ?? openModel());
  const record = { correctionId, variations };
  withDb(root, (db) => db.run("INSERT OR IGNORE INTO correction_variations (correctionId, workspace, record) VALUES (?, ?, ?)",
    [correctionId, workspace, JSON.stringify(record)]));
  return record;
}

/**
 * Drafts a skill from a correction in up to 3 rounds and records the outcome: a skill proposal (status `proposed`) when the
 * draft passes the fix case and every accepted variation within the size limits, else a `no_pass` record.
 */
export async function draftFromCorrection(root: string, workspace: string, actor: SkillActor, correctionId: string,
  options: DraftOptions = {}): Promise<DraftRecord> {
  return draftFromCorrections(root, workspace, actor, [correctionId], options);
}

/**
 * Drafts one skill from one or more corrections (#83). Several corrections must be on the same skill revision; each
 * becomes a fix case (`fix`, `fix-2`, ...) that every round must pass, no variations are suggested, and the proposal's
 * promotion gate and held-out set cover all of them. One correction drafts exactly as in 0.3.
 */
export async function draftFromCorrections(root: string, workspace: string, actor: SkillActor, correctionIds: string[],
  options: DraftOptions & { proposedBy?: string } = {}): Promise<DraftRecord> {
  if (!correctionIds.length || new Set(correctionIds).size !== correctionIds.length) {
    throw new ToolError("invalid_request", "Supply one or more different correction IDs.");
  }
  const [correctionId] = correctionIds;
  const corrections = correctionIds.map((id) => showCorrection(root, workspace, id));
  // Before any model call: a rejection without the draft flag never reaches the model.
  for (const item of corrections) authorize(item, actor);
  const [correction, ...rest] = corrections;
  if (rest.length && (options.accept?.length || rest.some((item) => !item.skill || !correction.skill
    || item.skill.skill !== correction.skill.skill || item.skill.proposalId !== correction.skill.proposalId))) {
    throw new ToolError("invalid_request", "A draft from several corrections needs them all on the same skill revision, with no variations.");
  }
  const context = await loadContext(root, workspace, correction, options.heldOut);
  const others: OtherCorrection[] = [];
  for (const [index, item] of rest.entries()) {
    const other = await loadContext(root, workspace, item);
    others.push({ correction: item, trace: other.trace, fixCase: { ...other.fixCase, id: "fix-" + (index + 2) } });
  }
  if (others.length) context.others = others;
  const { model, cost } = meteredModel();
  const { variations } = rest.length ? { variations: [] as Variation[] } : await suggestVariations(root, workspace, actor, correctionId, model);
  const unknown = (options.accept ?? []).filter((id) => !variations.some((item) => item.id === id));
  if (unknown.length) throw new ToolError("invalid_request", "Accept only suggested variation IDs: " + unknown.join(", ") + " is not one.");
  const accepted = variations.filter((item) => options.accept?.includes(item.id));
  // The improve loop: one draft per round; a failing round's draft and failing cases (never held-out) go into the next.
  const rounds: Round[] = [];
  let stopped: DraftRecord["stopped"];
  const cap = Number(Bun.env.MIVU_MODEL_MAX_USD?.trim() || NaN);
  while (rounds.length < maxRounds && !rounds.at(-1)?.passed) {
    const previous = rounds.at(-1);
    if (previous && Number.isFinite(cap) && (previous.cost.usd ?? 0) >= cap) {
      stopped = { error: "model_budget_exceeded", message: "This run reached its MIVU_MODEL_MAX_USD spending cap." };
      break;
    }
    try {
      const round = await draftRound({ ...context, variations }, { model, cost, accepted,
        ...(previous ? { previous: previous.draft, failures: failingCases(previous) } : {}) });
      rounds.push(round);
      // A case that could not be replayed stops drafting: a new draft would meet the same host or refusal.
      const blocked = [round.cases.fix, ...round.cases.variations].find((item) => item?.error)?.error;
      if (blocked) { stopped = blocked; break; }
    } catch (error) {
      // A cap hit in round 1 stores nothing; a later one keeps the rounds already run.
      if (!previous || !(error instanceof ToolError) || !budgetErrors.includes(error.code)) throw error;
      stopped = { error: error.code, message: error.message };
    }
  }
  const round = rounds.at(-1)!;
  let proposalId: string | null = null;
  if (round.passed) {
    const store = openSkillStore(root, workspace);
    try {
      const summary = rest.length
        ? "Drafted from " + corrections.length + " corrections: " + corrections.map((item) => item.id + ": " + (item.correction ?? "rejected " + item.operation)).join("; ")
        : "Drafted from correction " + correction.id + ": " + (correction.correction ?? "rejected " + correction.operation);
      proposalId = store.propose(context.skill, round.draft, summary.slice(0, 4_000), options.proposedBy ?? actor.id).id;
    } finally { store.close(); }
    recordLearning(root, workspace, { proposalId, correctionId, draft: round.draft, steps: context.trace.steps, fixCase: context.fixCase,
      ...(others.length ? { more: others.map((other) => ({ correctionId: other.correction.id, steps: other.trace.steps, fixCase: other.fixCase })) } : {}) });
  }
  const record: DraftRecord = {
    id: randomUUID(), workspace, correctionId, ...(rest.length ? { correctionIds } : {}), status: round.passed ? "proposed" : "no_pass", proposalId,
    skill: context.skill, revises: context.base?.ref ?? null, variations: { suggested: variations, accepted: accepted.map(({ id }) => id) },
    createdBy: actor.id, createdAt: new Date(clock.now()).toISOString(), model: model.model, rounds,
    ...(stopped ? { stopped } : {}),
  };
  withDb(root, (db) => db.run("INSERT INTO skill_drafts (id, workspace, correctionId, proposalId, record) VALUES (?, ?, ?, ?, ?)",
    [record.id, workspace, correctionId, proposalId, JSON.stringify(record)]));
  return record;
}

/** Drafting records, newest first: all of a correction's, or the one that produced a proposal. */
export function listDrafts(root: string, workspace: string, filter: { correctionId?: string; proposalId?: string } = {}): DraftRecord[] {
  return withDb(root, (db) => db.query<{ record: string }, [string]>("SELECT record FROM skill_drafts WHERE workspace = ? ORDER BY rowid DESC")
    .all(workspace).map(({ record }) => JSON.parse(record) as DraftRecord)
    .filter((record) => (!filter.correctionId || (record.correctionIds ?? [record.correctionId]).includes(filter.correctionId))
      && (!filter.proposalId || record.proposalId === filter.proposalId)));
}

/**
 * Drafts right after a correction is recorded ("Correct this" always drafts). The correction is already stored, so a
 * drafting failure (budget, model error) is reported next to it instead of being thrown and lost.
 */
export async function draftAfterCorrection(root: string, workspace: string, actor: SkillActor, correctionId: string):
  Promise<{ draft: DraftRecord } | { draft: null; draftError: { error: string; message: string } }> {
  try { return { draft: await draftFromCorrection(root, workspace, actor, correctionId) }; }
  catch (error) {
    return { draft: null, draftError: error instanceof ToolError ? { error: error.code, message: error.message }
      : { error: "drafting_failed", message: error instanceof Error ? error.message : String(error) } };
  }
}
