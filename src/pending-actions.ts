import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { digest, readRegistry, type ContractApproval, type RiskLevel } from "./binding-registry";
import { validateBody } from "./body-schema";
import { argumentPattern, callHttpToolAs, hostUrl, isRecord, pathParameters, pathProperty, readPathTypes, sendHostRequest, ToolError } from "./http-tool";
import { loadWorkspaceActor, type SkillActor } from "./skill-policy";

export const pendingActionLifetimeMs = 24 * 3600_000;

/**
 * pending -> rejected | expired | executing. executing -> done | failed | uncertain. uncertain -> done | failed (reconciled).
 * `approved` is only seen in actions stored before approval started sending.
 */
export type PendingActionState = "pending" | "approved" | "rejected" | "expired" | "executing" | "done" | "failed" | "uncertain";

/** What the host answered. `status` is null when no response arrived (the action is then uncertain). */
export type ActionReceipt = {
  status: number | null; response: unknown; error: string | null;
  approvedBy: string; at: string; idempotencyKey: string | null;
};

/** A reviewer's ruling on an uncertain action, with the read check they ran, if any. */
export type ActionReconciliation = {
  outcome: "done" | "not_done"; by: string; at: string;
  check: { operation: string; response: unknown; error: string | null } | null;
};

/** The action's history, linking the proposing run to the decision and the receipt. */
export type ActionTraceEntry =
  | { event: "proposed"; at: string; by: string; runId: string }
  | { event: "approved" | "rejected" | "expired"; at: string; by: string | null }
  | { event: "receipt"; at: string; status: number | null; error: string | null }
  | { event: "reconciled"; at: string; by: string; outcome: "done" | "not_done" };

/** A write the agent proposed. It pins the exact request; approving it never involves a model. */
export type PendingAction = {
  id: string; workspace: string; runId: string; operation: string;
  method: "POST" | "PUT" | "PATCH" | "DELETE"; path: string; pathArgs: Record<string, string>; body: unknown;
  risk: RiskLevel; reviewerRequired: boolean; requestedBy: string;
  /** sha256 of the operation's contract approval record when proposed; approval refuses the action if it changed. */
  approvalDigest: string;
  state: PendingActionState; createdAt: string; expiresAt: string;
  decidedBy: string | null; decidedAt: string | null; note: string | null;
  receipt: ActionReceipt | null; reconciliation: ActionReconciliation | null; trace: ActionTraceEntry[];
};

type Row = Omit<PendingAction, "pathArgs" | "body" | "reviewerRequired" | "receipt" | "reconciliation" | "trace">
  & { pathArgs: string; body: string | null; reviewerRequired: number; receipt: string | null; reconciliation: string | null };

function open(root: string) {
  const db = new Database(join(root, ".mivu", "operations.sqlite"), { create: true });
  db.run("PRAGMA busy_timeout = 5000");
  db.run("CREATE TABLE IF NOT EXISTS pending_actions (id TEXT PRIMARY KEY, workspace TEXT NOT NULL, runId TEXT NOT NULL, " +
    "operation TEXT NOT NULL, method TEXT NOT NULL, path TEXT NOT NULL, pathArgs TEXT NOT NULL, body TEXT, risk TEXT NOT NULL, " +
    "reviewerRequired INTEGER NOT NULL, requestedBy TEXT NOT NULL, approvalDigest TEXT NOT NULL, state TEXT NOT NULL, " +
    "createdAt TEXT NOT NULL, expiresAt TEXT NOT NULL, decidedBy TEXT, decidedAt TEXT, note TEXT, receipt TEXT, reconciliation TEXT)");
  const columns = db.query<{ name: string }, []>("PRAGMA table_info(pending_actions)").all().map((column) => column.name);
  for (const column of ["receipt", "reconciliation"]) if (!columns.includes(column)) db.run("ALTER TABLE pending_actions ADD COLUMN " + column + " TEXT");
  return db;
}

function parse(row: Row): PendingAction {
  const receipt: ActionReceipt | null = row.receipt === null ? null : JSON.parse(row.receipt);
  const reconciliation: ActionReconciliation | null = row.reconciliation === null ? null : JSON.parse(row.reconciliation);
  const trace: ActionTraceEntry[] = [{ event: "proposed", at: row.createdAt, by: row.requestedBy, runId: row.runId }];
  if (row.state === "expired") trace.push({ event: "expired", at: row.expiresAt, by: null });
  else if (row.state === "rejected") trace.push({ event: "rejected", at: row.decidedAt!, by: row.decidedBy });
  else if (row.state !== "pending") trace.push({ event: "approved", at: row.decidedAt!, by: row.decidedBy });
  if (receipt) trace.push({ event: "receipt", at: receipt.at, status: receipt.status, error: receipt.error });
  if (reconciliation) trace.push({ event: "reconciled", at: reconciliation.at, by: reconciliation.by, outcome: reconciliation.outcome });
  return { ...row, pathArgs: JSON.parse(row.pathArgs), body: row.body === null ? null : JSON.parse(row.body),
    reviewerRequired: row.reviewerRequired === 1, receipt, reconciliation, trace };
}

/** Marks overdue pending actions in the workspace as expired. Expiry is recorded the first time anyone looks. */
function expire(db: Database, workspace: string, now: number) {
  db.run("UPDATE pending_actions SET state = 'expired' WHERE workspace = ? AND state = 'pending' AND expiresAt <= ?",
    [workspace, new Date(now).toISOString()]);
}

function find(db: Database, workspace: string, id: string) {
  const row = db.query<Row, [string, string]>("SELECT * FROM pending_actions WHERE workspace = ? AND id = ?").get(workspace, id);
  if (!row) throw new ToolError("pending_action_not_found", "No pending action with this ID is visible in the workspace.");
  return parse(row);
}

export function listPendingActions(root: string, workspace: string, now = Date.now()) {
  const db = open(root);
  try {
    expire(db, workspace, now);
    return db.query<Row, [string]>("SELECT * FROM pending_actions WHERE workspace = ? ORDER BY createdAt DESC, rowid DESC")
      .all(workspace).map(parse);
  } finally { db.close(); }
}

export function showPendingAction(root: string, workspace: string, id: string, now = Date.now()) {
  const db = open(root);
  try {
    expire(db, workspace, now);
    return find(db, workspace, id);
  } finally { db.close(); }
}

type WriteBinding = { method: PendingAction["method"]; path: string; baseUrlEnv: string; body?: Record<string, unknown>;
  description?: string; idempotencyKey?: boolean; pathTypes?: unknown };

function approvalFor(manifest: Awaited<ReturnType<typeof readRegistry>>["manifest"], name: string) {
  const binding = manifest.writes && Object.hasOwn(manifest.writes, name) ? manifest.writes[name] : undefined;
  const approvals = manifest.contractSync?.approvals ?? {};
  const record = Object.hasOwn(approvals, name) ? approvals[name] : undefined;
  if (!isRecord(binding) || !record?.write) return null;
  return { binding: binding as WriteBinding, record };
}

const approvalDigest = (record: ContractApproval) => digest(JSON.stringify(record));

/** The approved writes, as model tools whose descriptions say that calling them only proposes the action. */
export async function writeToolDefinitions(root: string) {
  const { manifest } = await readRegistry(root);
  return Object.keys(manifest.writes ?? {}).flatMap((name) => {
    const approved = approvalFor(manifest, name);
    if (!approved || !/^[A-Za-z0-9_-]{1,64}$/.test(name)) return [];
    const { binding, record } = approved;
    const path = pathParameters(binding.path);
    const pathTypes = readPathTypes(binding.pathTypes, binding.path) ?? {};
    const reviewer = record.write!.risk === "high" || record.write!.reviewerRequired ? "a workspace reviewer" : "a person";
    const description = "Proposes " + binding.method + " " + binding.path + (binding.description ? " (" + binding.description + ")" : "")
      + ". Calling this does not perform the action: it creates a pending action that " + reviewer
      + " must approve, and ends your turn. Risk: " + record.write!.risk + ".";
    return [{
      type: "function" as const,
      function: {
        name, description,
        parameters: {
          type: "object",
          properties: Object.fromEntries([
            ...path.map((key) => [key, pathProperty(key, pathTypes)]),
            ...(binding.body ? [["body", binding.body]] : []),
          ]),
          required: [...path, ...(binding.body ? ["body"] : [])],
          additionalProperties: false,
        },
      },
    }];
  });
}

/**
 * Validates a write tool call and stores it as a pending action. Nothing is sent to the host.
 * Throws `invalid_action_body` (with the failures as detail) when the arguments do not match the approved operation.
 * With `persist: false` (replay and evaluation) the validated action is returned without being stored.
 */
export async function proposeAction(root: string, workspace: string, requester: SkillActor, runId: string,
  operation: string, args: Record<string, unknown>, now = Date.now(), options: { persist?: boolean } = {}): Promise<PendingAction> {
  const { manifest } = await readRegistry(root);
  const approved = approvalFor(manifest, operation);
  if (!approved) throw new ToolError("tool_not_found", "The requested write is not registered.");
  const { binding, record } = approved;
  const names = pathParameters(binding.path);
  const errors: string[] = [];
  const pathArgs: Record<string, string> = {};
  const pathTypes = readPathTypes(binding.pathTypes, binding.path) ?? {};
  for (const name of names) {
    const value = args[name];
    const type = Object.hasOwn(pathTypes, name) ? pathTypes[name] : null;
    if (type) {
      if (typeof value !== "number" || !(type === "integer" ? Number.isSafeInteger(value) : Number.isFinite(value))) errors.push(name + " must be " + (type === "integer" ? "an integer" : "a number"));
      else pathArgs[name] = String(value);
    } else if (typeof value !== "string" || !argumentPattern.test(value)) errors.push(name + " must be a path segment of letters, digits, _ or -");
    else pathArgs[name] = value;
  }
  for (const key of Object.keys(args)) if (!names.includes(key) && key !== "body") errors.push(key + " is not an argument of " + operation);
  errors.push(...validateBody(binding.body, args.body));
  if (errors.length) throw new ToolError("invalid_action_body", "The proposed action does not match the operation's schema.", undefined, errors.join("; "));
  const action = {
    id: randomUUID(), workspace, runId, operation, method: binding.method,
    path: binding.path.replace(/\{([A-Za-z][A-Za-z0-9_]*)\}/g, (_, name: string) => pathArgs[name]),
    pathArgs: JSON.stringify(pathArgs), body: args.body === undefined ? null : JSON.stringify(args.body),
    risk: record.write!.risk, reviewerRequired: record.write!.reviewerRequired ? 1 : 0, requestedBy: requester.id,
    approvalDigest: approvalDigest(record), state: "pending", receipt: null, reconciliation: null,
    createdAt: new Date(now).toISOString(), expiresAt: new Date(now + pendingActionLifetimeMs).toISOString(),
  };
  if (options.persist === false) return { ...parse({ ...action, decidedBy: null, decidedAt: null, note: null } as Row) };
  const db = open(root);
  try {
    db.run("INSERT INTO pending_actions (id, workspace, runId, operation, method, path, pathArgs, body, risk, reviewerRequired, " +
      "requestedBy, approvalDigest, state, createdAt, expiresAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    [action.id, workspace, runId, operation, action.method, action.path, action.pathArgs, action.body, action.risk,
      action.reviewerRequired, action.requestedBy, action.approvalDigest, action.state, action.createdAt, action.expiresAt]);
    return find(db, workspace, action.id);
  } finally { db.close(); }
}

/**
 * Why `actor` may not take `step` on the action because of who they are, or null when their role allows it.
 * Approve and reject also need the action to be pending; Studio shows that as the reason when it is not.
 * The CLI and Studio both decide through this, so the rules are the same everywhere.
 */
export function reviewRule(action: PendingAction, actor: SkillActor, step: "approve" | "reject" | "reconcile"): string | null {
  const reviewer = actor.role === "reviewer";
  const own = actor.id === action.requestedBy;
  if (step === "reconcile") return reviewer ? null : "Only a workspace reviewer may reconcile an action.";
  if (step === "reject") return own || reviewer ? null : "Only the requester or a workspace reviewer may reject this action.";
  if (action.risk === "high" || action.reviewerRequired) {
    if (own) return "A workspace reviewer other than the requester must approve this action.";
    return reviewer ? null : "A workspace reviewer must approve this action.";
  }
  return own || reviewer ? null : "Only the requester or a workspace reviewer may approve this action.";
}

/** What `actor` cannot do with the action, with the reason; null means the step is open to them now. */
export function actionBlocks(action: PendingAction, actor: SkillActor) {
  const notPending = action.state === "expired" ? "The action expired before it was decided." : "The action is no longer pending.";
  return {
    approve: action.state === "pending" ? reviewRule(action, actor, "approve") : notPending,
    reject: action.state === "pending" ? reviewRule(action, actor, "reject") : notPending,
    reconcile: action.state === "uncertain" ? reviewRule(action, actor, "reconcile") : "Only an uncertain action can be reconciled.",
  };
}

function denied(message: string): never {
  throw new ToolError("pending_action_review_denied", message);
}

/**
 * Approves or rejects a pending action and records who decided and when. Approval sends the pinned request at once,
 * with the requester's host credential, and returns the action with its receipt (state done, failed or uncertain).
 * The requester may approve their own low- and medium-risk actions. High-risk and reviewer-required actions need a
 * workspace reviewer who is not the requester. The requester or any reviewer may reject. Approval re-checks the
 * action against the current contract and workspace policy and refuses it (`pending_action_stale`) if anything changed.
 */
export async function decidePendingAction(root: string, workspace: string, actor: SkillActor, id: string,
  decision: "approved" | "rejected", options: { now?: number; note?: string } = {}): Promise<PendingAction> {
  const now = options.now ?? Date.now();
  const action = showPendingAction(root, workspace, id, now);
  if (action.state === "expired") throw new ToolError("pending_action_expired", "The pending action expired before it was decided.");
  if (action.state !== "pending") throw new ToolError("pending_action_not_pending", "The pending action has already been decided.");
  const blocked = reviewRule(action, actor, decision === "approved" ? "approve" : "reject");
  if (blocked) denied(blocked);
  if (decision === "approved") {
    const approved = approvalFor((await readRegistry(root)).manifest, action.operation);
    if (!approved || approvalDigest(approved.record) !== action.approvalDigest || approved.binding.method !== action.method) {
      throw new ToolError("pending_action_stale", "The operation's contract or policy changed after the action was proposed. Ask the agent again.");
    }
    let requester: SkillActor;
    try { requester = await loadWorkspaceActor(root, workspace, action.requestedBy); }
    catch { throw new ToolError("pending_action_stale", "The requester no longer has workspace access."); }
    const token = requester.hostTokenEnv ? Bun.env[requester.hostTokenEnv] : undefined;
    if (!token) throw new ToolError("pending_action_stale", "The requester has no host credential configured.");
    const url = hostUrl(approved.binding.baseUrlEnv, action.path);
    return execute(root, workspace, actor, action, { url, token, idempotent: approved.binding.idempotencyKey === true, now, note: options.note });
  }
  const db = open(root);
  try {
    const change = db.run("UPDATE pending_actions SET state = ?, decidedBy = ?, decidedAt = ?, note = ? " +
      "WHERE workspace = ? AND id = ? AND state = 'pending' AND expiresAt > ?",
    [decision, actor.id, new Date(now).toISOString(), options.note ?? null, workspace, id, new Date(now).toISOString()]);
    if (!change.changes) throw new ToolError("pending_action_not_pending", "The pending action was decided or expired meanwhile.");
    return find(db, workspace, id);
  } finally { db.close(); }
}

/**
 * Records the approval as the ledger entry (state executing) in one conditional update, then sends the request once.
 * Only the caller whose update moved the action out of pending sends; every other caller gets pending_action_not_pending.
 * Expiry is re-checked by that update. A missing response marks the action uncertain; nothing is retried.
 */
async function execute(root: string, workspace: string, actor: SkillActor, action: PendingAction,
  input: { url: URL; token: string; idempotent: boolean; now: number; note?: string }): Promise<PendingAction> {
  const at = new Date(input.now).toISOString();
  let db = open(root);
  try {
    const change = db.run("UPDATE pending_actions SET state = 'executing', decidedBy = ?, decidedAt = ?, note = ? " +
      "WHERE workspace = ? AND id = ? AND state = 'pending' AND expiresAt > ?",
    [actor.id, at, input.note ?? null, workspace, action.id, at]);
    if (!change.changes) throw new ToolError("pending_action_not_pending", "The pending action was decided or expired meanwhile.");
  } finally { db.close(); }
  const idempotencyKey = input.idempotent ? action.id : null;
  let receipt: ActionReceipt;
  let state: PendingActionState;
  try {
    const { body, response } = await sendHostRequest({ method: action.method, url: input.url, token: input.token,
      ...(action.body !== null ? { body: action.body } : {}), ...(idempotencyKey ? { headers: { "Idempotency-Key": idempotencyKey } } : {}) });
    receipt = { status: response.status, response: body, error: null, approvedBy: actor.id, at: new Date().toISOString(), idempotencyKey };
    state = "done";
  } catch (error) {
    const failure = error instanceof ToolError ? error : new ToolError("host_unreachable", "The host did not return a response.");
    const unreachable = failure.code === "host_unreachable";
    receipt = { status: unreachable ? null : failure.status ?? null, response: failure.detail ?? failure.message,
      error: failure.code, approvedBy: actor.id, at: new Date().toISOString(), idempotencyKey };
    state = unreachable ? "uncertain" : "failed";
  }
  db = open(root);
  try {
    db.run("UPDATE pending_actions SET state = ?, receipt = ? WHERE workspace = ? AND id = ? AND state = 'executing'",
      [state, JSON.stringify(receipt), workspace, action.id]);
    return find(db, workspace, action.id);
  } finally { db.close(); }
}

/**
 * A workspace reviewer rules an uncertain action done or not done (state failed). With `check`, the named read
 * operation is called first, with the requester's credential and the action's path arguments, and its answer is kept.
 */
export async function reconcilePendingAction(root: string, workspace: string, actor: SkillActor, id: string,
  outcome: "done" | "not_done", options: { check?: string; now?: number } = {}): Promise<PendingAction> {
  const action = showPendingAction(root, workspace, id);
  if (reviewRule(action, actor, "reconcile")) denied("Only a workspace reviewer may reconcile an action.");
  if (action.state !== "uncertain") throw new ToolError("pending_action_not_uncertain", "Only an uncertain action can be reconciled.");
  let check: ActionReconciliation["check"] = null;
  if (options.check !== undefined) {
    const { manifest } = await readRegistry(root);
    const binding = Object.hasOwn(manifest.tools, options.check) ? manifest.tools[options.check] : undefined;
    if (!isRecord(binding) || binding.method !== "GET") throw new ToolError("tool_not_found", "The check must name a registered read operation.");
    let requester: SkillActor;
    try { requester = await loadWorkspaceActor(root, workspace, action.requestedBy); }
    catch { throw new ToolError("pending_action_stale", "The requester no longer has workspace access."); }
    const args = new Map(pathParameters(binding.path as string).flatMap((name) => action.pathArgs[name] ? [[name, action.pathArgs[name]] as const] : []));
    try {
      check = { operation: options.check, response: await callHttpToolAs(root, options.check, args, requester.hostTokenEnv), error: null };
    } catch (error) {
      const failure = error instanceof ToolError ? error : new ToolError("host_unreachable", "The host did not return a response.");
      check = { operation: options.check, response: failure.detail ?? failure.message, error: failure.code };
    }
  }
  const reconciliation: ActionReconciliation = { outcome, by: actor.id, at: new Date(options.now ?? Date.now()).toISOString(), check };
  const db = open(root);
  try {
    const change = db.run("UPDATE pending_actions SET state = ?, reconciliation = ? WHERE workspace = ? AND id = ? AND state = 'uncertain'",
      [outcome === "done" ? "done" : "failed", JSON.stringify(reconciliation), workspace, id]);
    if (!change.changes) throw new ToolError("pending_action_not_uncertain", "The action was reconciled meanwhile.");
    return find(db, workspace, id);
  } finally { db.close(); }
}
