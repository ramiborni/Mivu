import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Step } from "./agent-loop";
import { isRecord, ToolError } from "./http-tool";
import { openModel, type Model } from "./model";
import { loadWorkspaceActor, requireReviewer, type SkillActor } from "./skill-policy";
import { mergeFixtures, replayCaseSet, saveReadsToFile, type FetchedReads } from "./skill-replay";
import type { openSkillStore } from "./skill-store";

/**
 * Review gates for skill proposals drafted from a correction (the learning loop):
 *
 * - Highlighted values: scalar values from the run trace's tool results that appear verbatim in the draft. Approval is
 *   refused while any is unresolved; "remove" has the workspace model rewrite only the sentences holding the value (one
 *   call, under the spending cap), checks the value is gone, and requires a fresh replay of the fix case.
 * - Promotion gate: the latest replay of the exact draft must pass the fix case with no held-out regressions.
 * - Held-out store: after promotion the fix case joins the workspace's persistent held-out set, replayed by later proposals.
 *
 * Proposals without a learning record (written by hand) are not affected.
 */

type Store = ReturnType<typeof openSkillStore>;
export type FixCase = { id: string; question: string; today?: string; requester?: string; fixtures: unknown[]; expect: unknown; facts?: unknown[] };
export type Highlight = { id: string; value: string; source: string; decision: "keep" | "remove" | null; decidedBy: string | null };
export type Learning = {
  proposalId: string; correctionId: string; fixCase: FixCase; highlights: Highlight[];
  /** A draft from several corrections (#83): every fix case, `fixCase` first. Absent when there is only one. */
  fixCases?: FixCase[]; correctionIds?: string[];
};

/** Every fix case of a learning record: the gate and the held-out set cover all of them. */
export function fixCasesOf(record: Learning): FixCase[] {
  return record.fixCases ?? [record.fixCase];
}

/** The operator's held-out case file for a workspace, unless another file is named. */
const heldOutPath = (root: string, workspace: string) => join(root, ".mivu", "held-out", workspace + ".json");

function withDb<T>(root: string, fn: (db: Database) => T): T {
  const db = new Database(join(root, ".mivu", "operations.sqlite"), { create: true });
  try {
    db.run("PRAGMA busy_timeout = 5000");
    db.run("CREATE TABLE IF NOT EXISTS skill_learning (proposalId TEXT NOT NULL, workspace TEXT NOT NULL, record TEXT NOT NULL, PRIMARY KEY (workspace, proposalId))");
    db.run("CREATE TABLE IF NOT EXISTS held_out_cases (id TEXT NOT NULL, workspace TEXT NOT NULL, record TEXT NOT NULL, PRIMARY KEY (workspace, id))");
    return fn(db);
  } finally { db.close(); }
}

/**
 * The rule for which tool-result values are worth highlighting. Skipped as trivially short or common: booleans, null,
 * numbers with fewer than 4 digits (counts, small IDs), strings shorter than 5 characters, and single plain words under
 * 8 letters ("open", "closed", "stale"). Everything else (names, emails, dates, long IDs, sentences) is collected.
 */
export function isHighlightable(value: unknown): value is string | number {
  if (typeof value === "number") return Number.isFinite(value) && String(Math.abs(value)).replace(/\D/g, "").length >= 4;
  if (typeof value !== "string") return false;
  const text = value.trim();
  if (text.length < 5) return false;
  return !(/^[A-Za-z]+$/.test(text) && text.length < 8);
}

/** Scalar values from completed steps' results, with where each came from. First occurrence wins. */
export function traceValues(steps: Step[]): { value: string; source: string }[] {
  const found = new Map<string, string>();
  const walk = (value: unknown, path: string, origin: string) => {
    if (Array.isArray(value)) value.forEach((item, index) => walk(item, path + "[" + index + "]", origin));
    else if (isRecord(value)) for (const [key, item] of Object.entries(value)) walk(item, path + "." + key, origin);
    else if (isHighlightable(value)) {
      const text = String(value).trim();
      if (!found.has(text)) found.set(text, origin + " " + path);
    }
  };
  steps.forEach((step, index) => {
    if (step.status === "completed") walk(step.result, "result", step.tool + " (step " + (index + 1) + ")");
  });
  return [...found].map(([value, source]) => ({ value, source }));
}

/** Records the fix case and the highlighted values of a proposal drafted from a correction. */
export function recordLearning(root: string, workspace: string, input: { proposalId: string; correctionId: string; draft: string; steps: Step[];
  fixCase: FixCase; more?: { correctionId: string; steps: Step[]; fixCase: FixCase }[] }) {
  const more = input.more ?? [];
  const highlights: Highlight[] = traceValues([...input.steps, ...more.flatMap((item) => item.steps)]).filter(({ value }) => input.draft.includes(value))
    .map(({ value, source }, index) => ({ id: "h" + (index + 1), value, source, decision: null, decidedBy: null }));
  const record: Learning = { proposalId: input.proposalId, correctionId: input.correctionId, fixCase: input.fixCase, highlights,
    ...(more.length ? { fixCases: [input.fixCase, ...more.map((item) => item.fixCase)],
      correctionIds: [input.correctionId, ...more.map((item) => item.correctionId)] } : {}) };
  withDb(root, (db) => db.run("INSERT OR REPLACE INTO skill_learning (proposalId, workspace, record) VALUES (?, ?, ?)",
    [input.proposalId, workspace, JSON.stringify(record)]));
  return record;
}

export function learningOf(root: string, workspace: string, proposalId: string): Learning | null {
  const row = withDb(root, (db) => db.query<{ record: string }, [string, string]>(
    "SELECT record FROM skill_learning WHERE workspace = ? AND proposalId = ?").get(workspace, proposalId));
  return row ? JSON.parse(row.record) as Learning : null;
}

function save(root: string, workspace: string, record: Learning) {
  withDb(root, (db) => db.run("UPDATE skill_learning SET record = ? WHERE workspace = ? AND proposalId = ?",
    [JSON.stringify(record), workspace, record.proposalId]));
}

/** The rewrite prompt for removing a value: only the sentences holding it change, so no debris like `"Dear ," ()` is left. */
function redactionMessages(draft: string, value: string) {
  return [
    { role: "system", content: "You remove a customer value from a Mivu workspace skill. Rewrite only the sentences that contain the value "
      + "so they read naturally without it, and keep every other line exactly as it is. Reply with only the full Markdown text of the skill." },
    { role: "user", content: "Value to remove:\n" + value + "\n\nSkill:\n" + draft },
  ];
}

/** A reviewer keeps or removes a highlighted value. Remove has the model rewrite the affected sentences without it. */
export async function resolveHighlight(root: string, workspace: string, store: Store, actor: SkillActor, proposalId: string,
  highlightId: string, decision: string, model?: Model) {
  requireReviewer(actor);
  if (decision !== "keep" && decision !== "remove") throw new ToolError("invalid_request", "Resolve a highlight with keep or remove.");
  const proposal = store.show(proposalId);
  const record = learningOf(root, workspace, proposalId);
  const highlight = record?.highlights.find((item) => item.id === highlightId);
  if (!record || !highlight) throw new ToolError("highlight_not_found", "No highlighted value with this ID is on the proposal.");
  if (proposal.status !== "pending") throw new ToolError("skill_already_decided", "Highlights can be resolved only on a pending proposal.");
  if (highlight.decision === decision) return record;
  if (highlight.decision === "remove") throw new ToolError("highlight_already_resolved", "The value was already removed from the draft.");
  if (decision === "remove") {
    const message = await (model ?? openModel()).complete({ messages: redactionMessages(proposal.draft, highlight.value) });
    const draft = (typeof message.content === "string" ? message.content : "").trim().replace(/^```[a-z]*\s*\n?|\n?\s*```$/g, "").trim();
    if (!draft) throw new ToolError("invalid_skill_draft", "Removing the value would leave an empty draft.");
    if (draft.length > 16_000) throw new ToolError("invalid_skill_draft", "The rewritten draft exceeds 16000 characters.");
    if (draft.includes(highlight.value)) {
      throw new ToolError("highlight_still_present", "The model's rewrite still contains the value; the draft is unchanged. Try again or edit the draft by hand.");
    }
    store.reviseDraft(proposalId, draft);
  }
  highlight.decision = decision;
  highlight.decidedBy = actor.id;
  save(root, workspace, record);
  return record;
}

function sha(text: string) {
  return createHash("sha256").update(text).digest("hex");
}

type Report = ReturnType<Store["replays"]>[number];
function latestExactReplay(store: Store, proposalId: string): Report | undefined {
  const proposal = store.show(proposalId);
  return store.replays(proposalId).find((report) => report.draftSha256 === sha(proposal.draft));
}

/** Refuses approval while a highlight is unresolved, or after a removal until a fresh replay passes the fix case. */
export function checkApproval(root: string, workspace: string, store: Store, proposalId: string) {
  const record = learningOf(root, workspace, proposalId);
  if (!record) return;
  const open = record.highlights.filter((item) => !item.decision);
  if (open.length) {
    throw new ToolError("highlights_unresolved", "Resolve each highlighted value with keep or remove before approval: "
      + open.map((item) => item.id + " " + JSON.stringify(item.value)).join(", ") + ".");
  }
  if (record.highlights.some((item) => item.decision === "remove")) {
    const rows = latestExactReplay(store, proposalId)?.cases ?? [];
    if (!fixCasesOf(record).every((fix) => rows.find((row) => row.id === fix.id)?.candidatePassed)) {
      throw new ToolError("skill_replay_required", "A value was removed: replay the edited draft (mivu skill replay <id>) and pass every fix case before approval.");
    }
  }
}

/** The workspace's held-out cases: the operator's file (`.mivu/held-out/<ws>.json` by default) plus retained fix cases. */
export async function heldOutCases(root: string, workspace: string, file?: string): Promise<{ schemaVersion: 2; cases: unknown[] } | null> {
  const path = file ?? heldOutPath(root, workspace);
  let cases: unknown[] = [];
  if (file || existsSync(path)) {
    const data = await Bun.file(path).json().catch(() => {
      throw new ToolError("invalid_replay_cases", "Unable to read the held-out cases JSON file.");
    });
    if (!isRecord(data) || !Array.isArray(data.cases)) throw new ToolError("invalid_replay_cases", "Provide a version 2 held-out case file.");
    cases = data.cases;
    for (const item of cases) {
      const requester = isRecord(item) ? item.requester : undefined;
      if (typeof requester !== "string") continue;
      try { await loadWorkspaceActor(root, workspace, requester); }
      catch { throw new ToolError("invalid_replay_cases", "Held-out case " + String((item as { id?: unknown }).id) + " names requester "
        + requester + ", who is not a member of workspace " + workspace + "."); }
    }
  }
  const ids = new Set(cases.map((item) => isRecord(item) ? item.id : null));
  const stored = withDb(root, (db) => db.query<{ record: string }, [string]>("SELECT record FROM held_out_cases WHERE workspace = ? ORDER BY rowid")
    .all(workspace)).map(({ record }) => JSON.parse(record) as FixCase).filter((item) => !ids.has(item.id));
  const all = [...cases, ...stored].slice(-29); // A replay holds at most 30 cases; the fix case takes one.
  return all.length ? { schemaVersion: 2, cases: all } : null;
}

/**
 * Saves reads a replay performed for held-out cases into each case where it lives: a retained fix case (`fix-<id>`) in the
 * held-out table, an operator's case in its held-out file. A case the file shadows is saved into the file. Reads of one
 * case never go into another.
 */
export async function saveHeldOutReads(root: string, workspace: string, fetched: FetchedReads, file?: string) {
  const ids = Object.keys(fetched);
  if (!ids.length) return;
  const path = file ?? heldOutPath(root, workspace);
  const inFile = new Set<string>();
  if (existsSync(path)) {
    const data = await Bun.file(path).json().catch(() => null);
    if (isRecord(data) && Array.isArray(data.cases)) for (const item of data.cases) if (isRecord(item) && typeof item.id === "string") inFile.add(item.id);
  }
  withDb(root, (db) => db.transaction(() => {
    for (const id of ids.filter((item) => !inFile.has(item))) {
      const row = db.query<{ record: string }, [string, string]>("SELECT record FROM held_out_cases WHERE workspace = ? AND id = ?").get(workspace, id);
      if (!row) continue;
      const record = JSON.parse(row.record) as FixCase;
      record.fixtures = mergeFixtures(record.fixtures, fetched[id]);
      db.run("UPDATE held_out_cases SET record = ? WHERE workspace = ? AND id = ?", [JSON.stringify(record), workspace, id]);
    }
  })());
  const forFile = Object.fromEntries(Object.entries(fetched).filter(([id]) => inFile.has(id)));
  if (Object.keys(forFile).length) await saveReadsToFile(path, forFile);
}

/** Saves reads a replay performed for a proposal's fix cases into its learning record. */
export function saveFixCaseReads(root: string, workspace: string, proposalId: string, fetched: FetchedReads) {
  if (!Object.values(fetched).some((reads) => reads?.length)) return;
  withDb(root, (db) => db.transaction(() => {
    const row = db.query<{ record: string }, [string, string]>("SELECT record FROM skill_learning WHERE workspace = ? AND proposalId = ?").get(workspace, proposalId);
    if (!row) return;
    const record = JSON.parse(row.record) as Learning;
    for (const fix of fixCasesOf(record)) if (fetched[fix.id]?.length) fix.fixtures = mergeFixtures(fix.fixtures, fetched[fix.id]);
    if (record.fixCases) record.fixCase = record.fixCases[0];
    db.run("UPDATE skill_learning SET record = ? WHERE workspace = ? AND proposalId = ?", [JSON.stringify(record), workspace, proposalId]);
  })());
}

/** Replays a correction-born proposal's exact draft on its fix case and the held-out set, and stores the report. */
export async function replayLearned(root: string, workspace: string, store: Store, proposalId: string) {
  const record = learningOf(root, workspace, proposalId);
  if (!record) throw new ToolError("invalid_command", "Supply --cases: this proposal was not drafted from a correction.");
  const proposal = store.show(proposalId);
  const held = await heldOutCases(root, workspace);
  const fixes = fixCasesOf(record);
  const report = await replayCaseSet(root, workspace, proposal, { schemaVersion: 2, cases: [...fixes, ...(held?.cases ?? [])] }, openModel(),
    { requireRequester: true });
  const fixIds = new Set(fixes.map(({ id }) => id));
  const fetched = report.fetched as FetchedReads;
  const heldReads = Object.fromEntries(Object.entries(fetched).filter(([id]) => !fixIds.has(id)));
  saveFixCaseReads(root, workspace, proposalId, Object.fromEntries(Object.entries(fetched).filter(([id]) => fixIds.has(id))));
  await saveHeldOutReads(root, workspace, heldReads);
  store.saveReplay(report as never);
  return report;
}

/**
 * Refuses promotion of a correction-born proposal unless the latest replay of its exact draft covered the fix case and
 * every current held-out case, passed the fix case, and regressed none. The failing cases are named.
 */
export async function checkPromotion(root: string, workspace: string, store: Store, proposalId: string) {
  const record = learningOf(root, workspace, proposalId);
  if (!record) return;
  const replay = latestExactReplay(store, proposalId);
  const held = (await heldOutCases(root, workspace))?.cases.map((item) => (item as { id: string }).id) ?? [];
  const ids = new Set(replay?.cases.map((row) => row.id) ?? []);
  const fixIds = fixCasesOf(record).map(({ id }) => id);
  const missing = [...fixIds, ...held].filter((id) => !ids.has(id));
  if (!replay || missing.length) {
    throw new ToolError("skill_replay_required", "Replay the exact draft on its fix case and held-out cases (mivu skill replay <id>) before promotion"
      + (replay ? "; not replayed: " + missing.join(", ") : "") + ".");
  }
  const failing = replay.cases.filter((row) => fixIds.includes(row.id) ? !row.candidatePassed : held.includes(row.id) && row.baselinePassed && !row.candidatePassed)
    .map((row) => fixIds.includes(row.id) ? "fix case " + row.id + " fails" : "held-out case " + row.id + " regresses");
  if (failing.length) throw new ToolError("skill_promotion_refused", "Promotion refused: " + failing.join(", ") + ".");
}

/** After promotion every fix case joins the held-out set, under an ID unique to the proposal (and to the case, when several). */
export function retainFixCase(root: string, workspace: string, proposalId: string) {
  const record = learningOf(root, workspace, proposalId);
  if (!record) return;
  const base = "fix-" + proposalId.replace(/[^A-Za-z0-9]/g, "").slice(0, 12);
  withDb(root, (db) => fixCasesOf(record).forEach((fix, index) => db.run("INSERT OR IGNORE INTO held_out_cases (id, workspace, record) VALUES (?, ?, ?)",
    [index ? base + "-" + (index + 1) : base, workspace, JSON.stringify({ ...fix, id: index ? base + "-" + (index + 1) : base })])));
}

/** Approve with the highlight gate. */
export function approveOrReject(root: string, workspace: string, store: Store, proposalId: string, decision: "approved" | "rejected", actor: string, note: string | null) {
  if (decision === "approved") checkApproval(root, workspace, store, proposalId);
  return store.decide(proposalId, decision, actor, note);
}

/** Promote with the gate (rollback is never gated); the fix case is retained after a promotion. */
export async function deployGated(root: string, workspace: string, store: Store, proposalId: string, actor: string, rollback: boolean) {
  if (!rollback) await checkPromotion(root, workspace, store, proposalId);
  const result = store.deploy(proposalId, actor, rollback);
  if (!rollback) retainFixCase(root, workspace, proposalId);
  return result;
}
