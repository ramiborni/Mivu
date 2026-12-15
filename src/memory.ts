import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { ToolError } from "./http-tool";
import type { SkillActor, WorkspaceContext } from "./skill-policy";
import type { Step } from "./agent-loop";
import { traceValues } from "./skill-learning";
import { clock } from "./clock";

/**
 * Memory: short facts about a user or about the workspace, kept apart from skills (#78).
 *
 * A fact changes what the agent knows, never what it may do: the host still decides every call. Because it changes
 * behaviour, a fact is used only once it is confirmed: a workspace fact by a reviewer, a user fact by that user. Every
 * change is kept in the fact's history. A user's facts are visible to that user and to reviewers, never to other members.
 */
export const factTextLimit = 280;
export type FactScope = "user" | "workspace";
export type FactState = "proposed" | "confirmed" | "rejected" | "removed";
export type FactSource = { kind: "person" } | { kind: "model"; runId: string } | { kind: "correction"; correctionId: string };
export type FactEvent = { event: "added" | "confirmed" | "rejected" | "edited" | "removed"; actor: string; at: string; text?: string };
/** A value the model copied from a tool result into a fact it proposed: kept or removed before the fact is confirmed. */
export type FactHighlight = { id: string; value: string; source: string; decision: "keep" | "remove" | null; decidedBy: string | null };
export type Fact = {
  id: string; scope: FactScope; userId: string | null; text: string; state: FactState; source: FactSource;
  createdBy: string; createdAt: string; updatedAt: string;
  /** Only on facts the model proposed, when they repeat values from the run's tool results. */
  highlights?: FactHighlight[];
};
type Stored = Fact & { history: FactEvent[] };

/** Limits set by the developer deploying Mivu; the defaults apply when a variable is unset. */
export function memoryLimits() {
  const read = (name: string, fallback: number) => {
    const value = Bun.env[name]?.trim();
    if (!value) return fallback;
    const number = Number(value);
    if (!Number.isInteger(number) || number < 0) throw new ToolError("invalid_memory_limit", name + " must be a whole number of 0 or more.");
    return number;
  };
  return {
    userFacts: read("MIVU_MEMORY_MAX_USER_FACTS", 100),
    workspaceFacts: read("MIVU_MEMORY_MAX_WORKSPACE_FACTS", 300),
    proposed: read("MIVU_MEMORY_MAX_PROPOSED", 50),
    /** Per scope (user, workspace): how many confirmed facts, and how many characters of them, one prompt carries. */
    promptFacts: read("MIVU_MEMORY_PROMPT_FACTS", 25),
    promptChars: read("MIVU_MEMORY_PROMPT_CHARS", 2_000),
  };
}

function open(root: string) {
  const db = new Database(join(root, ".mivu", "operations.sqlite"), { create: true });
  db.run("PRAGMA busy_timeout = 5000");
  db.run("CREATE TABLE IF NOT EXISTS memory_facts (id TEXT PRIMARY KEY, workspace TEXT NOT NULL, scope TEXT NOT NULL, " +
    "userId TEXT, state TEXT NOT NULL, record TEXT NOT NULL)");
  db.run("CREATE INDEX IF NOT EXISTS memory_facts_scope ON memory_facts (workspace, scope, userId, state)");
  return db;
}

function withDb<T>(root: string, fn: (db: Database) => T): T {
  const db = open(root);
  try { return db.transaction(() => fn(db)).immediate(); } finally { db.close(); }
}

/** Checks fact text: trimmed, one line, 1 to 280 characters. */
export function readFactText(text: unknown): string {
  const value = typeof text === "string" ? text.trim() : "";
  // eslint-disable-next-line no-control-regex
  if (!value || value.length > factTextLimit || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new ToolError("invalid_fact", `Supply a fact of 1 to ${factTextLimit} characters on one line.`);
  }
  return value;
}

const now = () => new Date(clock.now()).toISOString();
const show = ({ history: _history, ...fact }: Stored): Fact => fact;
const sameText = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
/** Newest first: by last change, then by insertion order. */
const newestFirst = (rows: { record: string }[]) => rows.map(({ record }) => JSON.parse(record) as Stored)
  .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

/** Who may confirm (and therefore add confirmed, or edit without new review) a fact. */
function mayConfirm(actor: SkillActor, fact: Pick<Fact, "scope" | "userId">) {
  return fact.scope === "workspace" ? actor.role === "reviewer" : fact.userId === actor.id;
}
function maySee(actor: SkillActor, fact: Pick<Fact, "scope" | "userId">) {
  return fact.scope === "workspace" || fact.userId === actor.id || actor.role === "reviewer";
}
/** Who may edit or remove: the user for their own facts, and reviewers for any fact. */
function mayChange(actor: SkillActor, fact: Pick<Fact, "scope" | "userId">) {
  return actor.role === "reviewer" || (fact.scope === "user" && fact.userId === actor.id);
}

function load(db: Database, workspace: string, id: string): Stored {
  const row = db.query<{ record: string }, [string, string]>("SELECT record FROM memory_facts WHERE workspace = ? AND id = ?").get(workspace, id);
  if (!row) throw new ToolError("fact_not_found", "No fact with this ID is visible in the workspace.");
  return JSON.parse(row.record);
}
function visible(db: Database, actor: SkillActor, workspace: string, id: string): Stored {
  const fact = load(db, workspace, id);
  if (!maySee(actor, fact)) throw new ToolError("fact_not_found", "No fact with this ID is visible in the workspace.");
  return fact;
}
function save(db: Database, workspace: string, fact: Stored) {
  db.run("INSERT INTO memory_facts (id, workspace, scope, userId, state, record) VALUES (?, ?, ?, ?, ?, ?) " +
    "ON CONFLICT (id) DO UPDATE SET state = excluded.state, record = excluded.record",
  [fact.id, workspace, fact.scope, fact.userId, fact.state, JSON.stringify(fact)]);
}
function count(db: Database, workspace: string, where: string, ...args: string[]) {
  return db.query<{ n: number }, string[]>("SELECT COUNT(*) AS n FROM memory_facts WHERE workspace = ? AND " + where).get(workspace, ...args)!.n;
}

/** Refuses a state change that would pass a limit. Nothing is ever evicted to make room. */
function checkLimit(db: Database, workspace: string, fact: Pick<Fact, "scope" | "userId">, state: "proposed" | "confirmed") {
  const limits = memoryLimits();
  if (state === "proposed") {
    if (count(db, workspace, "state = 'proposed'") >= limits.proposed) {
      throw new ToolError("memory_limit_reached", `The workspace already has ${limits.proposed} facts waiting for confirmation.`);
    }
    return;
  }
  const [used, limit] = fact.scope === "user"
    ? [count(db, workspace, "scope = 'user' AND userId = ? AND state = 'confirmed'", fact.userId!), limits.userFacts]
    : [count(db, workspace, "scope = 'workspace' AND state = 'confirmed'"), limits.workspaceFacts];
  if (used >= limit) {
    throw new ToolError("memory_limit_reached", fact.scope === "user"
      ? `This user already has ${limit} confirmed facts. Remove one first.` : `The workspace already has ${limit} confirmed facts. Remove one first.`);
  }
}

function refuseDuplicate(db: Database, workspace: string, fact: Pick<Fact, "scope" | "userId" | "text">, except?: string) {
  const rows = db.query<{ id: string; record: string }, [string, string, string | null]>(
    "SELECT id, record FROM memory_facts WHERE workspace = ? AND scope = ? AND userId IS ? AND state IN ('proposed', 'confirmed')")
    .all(workspace, fact.scope, fact.userId);
  const match = rows.find((row) => row.id !== except && sameText((JSON.parse(row.record) as Fact).text, fact.text));
  if (match) throw new ToolError("fact_duplicate", "The same fact is already stored or waiting for confirmation (" + match.id + ").");
}

export type AddFact = { scope: FactScope; text: string; user?: string; source?: FactSource; highlights?: { value: string; source: string }[] };

/**
 * Adds a fact. A user fact is about `user` (default: the actor); a member may add facts only about themselves, a
 * reviewer about anyone. The fact is confirmed at once when the actor may confirm it, and proposed otherwise.
 */
export function addFact({ root, workspace, actor }: WorkspaceContext, input: AddFact): Fact {
  if (input.scope !== "user" && input.scope !== "workspace") throw new ToolError("invalid_fact", "The scope is user or workspace.");
  const text = readFactText(input.text);
  const userId = input.scope === "user" ? input.user ?? actor.id : null;
  if (input.scope === "workspace" && input.user !== undefined) throw new ToolError("invalid_fact", "A workspace fact is not about one user.");
  if (userId !== null && userId !== actor.id && actor.role !== "reviewer") {
    throw new ToolError("fact_denied", "Only a reviewer may add a fact about another user.");
  }
  const target = { scope: input.scope, userId };
  const source = input.source ?? { kind: "person" as const };
  // A fact the model proposes always waits for confirmation, whoever ran the model.
  const state = source.kind === "person" && mayConfirm(actor, target) ? "confirmed" : "proposed";
  return withDb(root, (db) => {
    refuseDuplicate(db, workspace, { ...target, text });
    checkLimit(db, workspace, target, state);
    const at = now();
    const highlights = (input.highlights ?? []).filter((item) => text.includes(item.value))
      .map((item, index) => ({ id: "h" + (index + 1), ...item, decision: null, decidedBy: null }));
    const fact: Stored = { id: "fact-" + randomUUID(), ...target, text, state, source, createdBy: actor.id, createdAt: at, updatedAt: at,
      ...(highlights.length ? { highlights } : {}),
      history: [{ event: "added", actor: actor.id, at, text }, ...(state === "confirmed" ? [{ event: "confirmed" as const, actor: actor.id, at }] : [])] };
    save(db, workspace, fact);
    return show(fact);
  });
}

/** Confirms or rejects a proposed fact: a reviewer for workspace facts, the user for their own. */
export function decideFact({ root, workspace, actor }: WorkspaceContext, id: string, decision: "confirmed" | "rejected"): Fact {
  return withDb(root, (db) => {
    const fact = visible(db, actor, workspace, id);
    if (!mayConfirm(actor, fact)) {
      throw new ToolError("fact_denied", fact.scope === "workspace" ? "A workspace reviewer must decide on a workspace fact." : "Only the user this fact is about may decide on it.");
    }
    if (fact.state !== "proposed") throw new ToolError("fact_not_proposed", "Only a proposed fact can be confirmed or rejected.");
    const open = (fact.highlights ?? []).filter((item) => !item.decision);
    if (decision === "confirmed" && open.length) {
      throw new ToolError("highlights_unresolved", "Keep or remove each highlighted value before confirming: "
        + open.map((item) => item.id + " " + JSON.stringify(item.value)).join(", ") + ".");
    }
    if (decision === "confirmed") checkLimit(db, workspace, fact, "confirmed");
    const at = now();
    const next: Stored = { ...fact, state: decision, updatedAt: at, history: [...fact.history, { event: decision, actor: actor.id, at }] };
    save(db, workspace, next);
    return show(next);
  });
}

/**
 * Changes a fact's text. The user may edit their own facts and reviewers any fact. An edit by someone who may confirm
 * the fact keeps it confirmed; otherwise the edited fact waits for confirmation again.
 */
export function editFact({ root, workspace, actor }: WorkspaceContext, id: string, text: string): Fact {
  const value = readFactText(text);
  return withDb(root, (db) => {
    const fact = visible(db, actor, workspace, id);
    if (!mayChange(actor, fact)) throw new ToolError("fact_denied", "Only the user this fact is about or a reviewer may edit it.");
    if (fact.state !== "proposed" && fact.state !== "confirmed") throw new ToolError("fact_not_editable", "Only a proposed or confirmed fact can be edited.");
    refuseDuplicate(db, workspace, { ...fact, text: value }, fact.id);
    const state = fact.state === "confirmed" && mayConfirm(actor, fact) ? "confirmed" : "proposed";
    if (state === "proposed" && fact.state !== "proposed") checkLimit(db, workspace, fact, "proposed");
    const at = now();
    // A highlighted value the edit took out needs no decision any more.
    const highlights = fact.highlights?.map((item) => item.decision || value.includes(item.value) ? item
      : { ...item, decision: "remove" as const, decidedBy: actor.id });
    const next: Stored = { ...fact, text: value, state, updatedAt: at, ...(highlights ? { highlights } : {}),
      history: [...fact.history, { event: "edited", actor: actor.id, at, text: value }] };
    save(db, workspace, next);
    return show(next);
  });
}

/**
 * Keeps or removes a highlighted value on a proposed fact. Whoever may confirm the fact decides. Remove takes the value
 * out of the text (the text must still say something); the change is kept in the fact's history as an edit.
 */
export function resolveFactHighlight({ root, workspace, actor }: WorkspaceContext, id: string, highlightId: string, decision: string): Fact {
  if (decision !== "keep" && decision !== "remove") throw new ToolError("invalid_request", "Resolve a highlight with keep or remove.");
  return withDb(root, (db) => {
    const fact = visible(db, actor, workspace, id);
    const highlight = fact.highlights?.find((item) => item.id === highlightId);
    if (!highlight) throw new ToolError("highlight_not_found", "No highlighted value with this ID is on the fact.");
    if (!mayConfirm(actor, fact)) throw new ToolError("fact_denied", "Only whoever may confirm this fact may resolve its highlights.");
    if (fact.state !== "proposed") throw new ToolError("fact_not_proposed", "Highlights can be resolved only on a proposed fact.");
    if (highlight.decision) throw new ToolError("highlight_already_resolved", "This value was already kept or removed.");
    const at = now();
    let text = fact.text;
    const history = [...fact.history];
    if (decision === "remove") {
      text = text.split(highlight.value).join(" ").replace(/\s+([,.;:!?])/g, "$1").replace(/\s{2,}/g, " ").trim();
      if (!/[\p{L}\p{N}]/u.test(text)) throw new ToolError("invalid_fact", "Removing the value would leave the fact empty. Reject the fact instead.");
      history.push({ event: "edited", actor: actor.id, at, text });
    }
    const next: Stored = { ...fact, text, updatedAt: at, history,
      highlights: fact.highlights!.map((item) => item.id === highlightId ? { ...item, decision, decidedBy: actor.id } : item) };
    save(db, workspace, next);
    return show(next);
  });
}

/** Removes a fact from use, keeping its history: the user for their own facts, reviewers for any fact. */
export function removeFact({ root, workspace, actor }: WorkspaceContext, id: string): Fact {
  return withDb(root, (db) => {
    const fact = visible(db, actor, workspace, id);
    if (!mayChange(actor, fact)) throw new ToolError("fact_denied", "Only the user this fact is about or a reviewer may remove it.");
    if (fact.state === "removed") return show(fact);
    const at = now();
    const next: Stored = { ...fact, state: "removed", updatedAt: at, history: [...fact.history, { event: "removed", actor: actor.id, at }] };
    save(db, workspace, next);
    return show(next);
  });
}

/**
 * Erases every fact about a user, history included, so nothing of their text remains. The user may erase their own
 * facts and a reviewer anyone's. Returns the erased fact IDs, which is all a run trace keeps of them afterwards.
 */
export function eraseUserFacts({ root, workspace, actor }: WorkspaceContext, userId: string): { userId: string; erased: string[] } {
  if (userId !== actor.id && actor.role !== "reviewer") throw new ToolError("fact_denied", "Only the user or a reviewer may erase a user's facts.");
  return withDb(root, (db) => {
    const ids = db.query<{ id: string }, [string, string]>("SELECT id FROM memory_facts WHERE workspace = ? AND scope = 'user' AND userId = ?")
      .all(workspace, userId).map(({ id }) => id);
    db.run("DELETE FROM memory_facts WHERE workspace = ? AND scope = 'user' AND userId = ?", [workspace, userId]);
    scrubRecorded(db, workspace, new Set(ids));
    return { userId, erased: ids };
  });
}

/**
 * Records that may hold a copy of a fact's text: run traces, and the replay cases built from them (draft records,
 * learning records, held-out cases). Each is a JSON column keyed by workspace.
 */
const recordedFactColumns = [["agent_runs", "trace"], ["skill_drafts", "record"], ["skill_learning", "record"], ["held_out_cases", "record"]] as const;

/** Replaces every recorded copy of the given facts with `{ id, scope, removed: true }`, so only their IDs remain. */
function scrubRecorded(db: Database, workspace: string, ids: ReadonlySet<string>) {
  if (!ids.size) return;
  const tables = new Set(db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(({ name }) => name));
  const scrub = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(scrub);
    if (!value || typeof value !== "object") return value;
    const record = value as Record<string, unknown>;
    if (typeof record.id === "string" && ids.has(record.id) && "text" in record) return { id: record.id, scope: record.scope, removed: true };
    return Object.fromEntries(Object.entries(record).map(([key, item]) => [key, scrub(item)]));
  };
  for (const [table, column] of recordedFactColumns) {
    if (!tables.has(table)) continue;
    const rows = db.query<{ rowid: number; value: string }, [string]>(
      `SELECT rowid, ${column} AS value FROM ${table} WHERE workspace = ? AND ${column} LIKE '%"fact-%'`).all(workspace);
    for (const row of rows) {
      if (![...ids].some((id) => row.value.includes(id))) continue;
      db.run(`UPDATE ${table} SET ${column} = ? WHERE rowid = ?`, [JSON.stringify(scrub(JSON.parse(row.value))), row.rowid]);
    }
  }
}

export type FactFilter = { scope?: FactScope; user?: string; state?: FactState | "all" };

/**
 * Facts the actor may see, newest first. By default only proposed and confirmed facts are listed; `state` narrows it
 * or, with `all`, includes rejected and removed ones.
 */
export function listFacts({ root, workspace, actor }: WorkspaceContext, filter: FactFilter = {}): Fact[] {
  const db = open(root);
  try {
    return newestFirst(db.query<{ record: string }, [string]>("SELECT record FROM memory_facts WHERE workspace = ? ORDER BY rowid DESC").all(workspace))
      .filter((fact) => maySee(actor, fact)
        && (filter.scope === undefined || fact.scope === filter.scope)
        && (filter.user === undefined || fact.userId === filter.user)
        && (filter.state === "all" || (filter.state === undefined ? fact.state === "proposed" || fact.state === "confirmed" : fact.state === filter.state)))
      .map(show);
  } finally { db.close(); }
}

/**
 * Why `actor` cannot take each step on a fact, or null when they can: Studio shows these as disabled buttons with the
 * reason. The functions above still check every step.
 */
export function factBlocks(actor: SkillActor, fact: Fact) {
  const unresolved = (fact.highlights ?? []).filter((item) => !item.decision).length;
  const confirmer = mayConfirm(actor, fact) ? null
    : fact.scope === "workspace" ? "A workspace reviewer must decide on a workspace fact." : "Only the user this fact is about may decide on it.";
  const proposed = fact.state === "proposed" ? null : "Only a proposed fact can be confirmed or rejected.";
  const changer = mayChange(actor, fact) ? null : "Only the user this fact is about or a reviewer may change it.";
  return {
    confirm: confirmer ?? proposed ?? (unresolved ? "Keep or remove each highlighted value before confirming." : null),
    reject: confirmer ?? proposed,
    highlight: confirmer ?? (fact.state === "proposed" ? null : "Highlights can be resolved only on a proposed fact."),
    edit: changer ?? (fact.state === "proposed" || fact.state === "confirmed" ? null : "Only a proposed or confirmed fact can be edited."),
    remove: changer ?? (fact.state === "removed" ? "The fact is already removed." : null),
  };
}

/** The current state of each fact ID that still exists; erased facts are absent. Run views use it to mark facts removed since. */
export function factStates(root: string, workspace: string, ids: readonly string[]): Map<string, FactState> {
  if (!ids.length) return new Map();
  const db = open(root);
  try {
    const rows = db.query<{ id: string; state: FactState }, string[]>(
      `SELECT id, state FROM memory_facts WHERE workspace = ? AND id IN (${ids.map(() => "?").join(", ")})`).all(workspace, ...ids);
    return new Map(rows.map((row) => [row.id, row.state]));
  } finally { db.close(); }
}

/** A fact with its full history of who added, decided, edited or removed it, and when. */
export function factHistory({ root, workspace, actor }: WorkspaceContext, id: string): Fact & { history: FactEvent[] } {
  const db = open(root);
  try { return visible(db, actor, workspace, id); } finally { db.close(); }
}

/** Confirmed facts a run by `userId` may use: the user's own and the workspace's, newest first. Never another user's. */
export function confirmedFactsFor(root: string, workspace: string, userId: string): { user: Fact[]; workspace: Fact[] } {
  const db = open(root);
  try {
    const rows = db.query<{ record: string }, [string, string]>(
      "SELECT record FROM memory_facts WHERE workspace = ? AND state = 'confirmed' AND (scope = 'workspace' OR (scope = 'user' AND userId = ?)) ORDER BY rowid DESC")
      .all(workspace, userId);
    const facts = newestFirst(rows).map(show);
    return { user: facts.filter((fact) => fact.scope === "user"), workspace: facts.filter((fact) => fact.scope === "workspace") };
  } finally { db.close(); }
}

/** A fact as recorded with a run or a replay case. An erased fact keeps only its ID and scope, marked removed. */
export type RecordedFact = { id?: string; scope: FactScope; text: string } | { id: string; scope: FactScope; removed: true };

/**
 * The confirmed facts one run by `userId` carries in its prompt: per scope, newest first, up to the configured number of
 * facts and characters. Returns the included facts (to record with the run) and how many were left out per scope.
 */
export function promptFacts(root: string, workspace: string, userId: string) {
  const { promptFacts: maxFacts, promptChars: maxChars } = memoryLimits();
  const { user, workspace: shared } = confirmedFactsFor(root, workspace, userId);
  const take = (facts: Fact[]) => {
    const included: RecordedFact[] = [];
    let used = 0;
    for (const fact of facts) {
      if (included.length >= maxFacts || used + fact.text.length > maxChars) break;
      included.push({ id: fact.id, scope: fact.scope, text: fact.text });
      used += fact.text.length;
    }
    return { included, leftOut: facts.length - included.length };
  };
  const users = take(user);
  const workspaces = take(shared);
  return { facts: [...users.included, ...workspaces.included], leftOut: { user: users.leftOut, workspace: workspaces.leftOut } };
}

/** The facts a prompt shows from a recorded list: removed (erased) facts are skipped, since their text is gone. */
export function shownFacts(facts: readonly RecordedFact[] | undefined) {
  return (facts ?? []).flatMap((fact) => "text" in fact ? [{ scope: fact.scope, text: fact.text }] : []);
}

/** Most facts the model may propose in one run. */
export const maxRememberedPerRun = 3;

/** The `remember` tool definition offered to the model in interactive runs (#80). */
export const rememberDefinition = {
  type: "function" as const,
  function: {
    name: "remember",
    description: "Propose a lasting fact for Mivu to remember about the requesting user (scope user) or this workspace (scope workspace), "
      + "such as a preference or a team rule. A person confirms it before it is ever used. Do not use it for details of this request.",
    parameters: { type: "object", additionalProperties: false, required: ["scope", "text"], properties: {
      scope: { type: "string", enum: ["user", "workspace"] },
      text: { type: "string", maxLength: factTextLimit, description: "The fact, one line." },
    } },
  },
};

/**
 * Handles one run's `remember` calls: proposes the fact for confirmation, never confirms it, and tells the model when a
 * proposal is refused (a duplicate, the per-run limit, a full inbox) instead of failing the run. Values from the run's
 * tool results that the fact repeats are highlighted for whoever confirms it.
 */
export function rememberHandler(context: WorkspaceContext, runId: string, steps: () => readonly Step[]) {
  let proposed = 0;
  return (args: ReadonlyMap<string, string>) => {
    if (proposed >= maxRememberedPerRun) {
      return { refused: "remember_limit", message: "This run already proposed " + maxRememberedPerRun + " facts, the most one run may." };
    }
    try {
      const fact = addFact(context, { scope: args.get("scope") as FactScope, text: args.get("text") ?? "",
        source: { kind: "model", runId }, highlights: traceValues([...steps()]) });
      proposed += 1;
      return { proposedFact: fact.id, state: fact.state, message: "Proposed. It is used only after a person confirms it." };
    } catch (error) {
      if (!(error instanceof ToolError)) throw error;
      return { refused: error.code, message: error.message };
    }
  };
}
