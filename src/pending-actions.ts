import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { digest, readRegistry, type ContractApproval, type RiskLevel } from "./binding-registry";
import { validateBody } from "./body-schema";
import { argumentPattern, callHttpToolAs, hostUrl, isRecord, pathParameters, pathProperty, readPathTypes, sendHostRequest, ToolError } from "./http-tool";
import { loadWorkspaceActor, type SkillActor } from "./skill-policy";
import { recordRejectionCorrection } from "./corrections";
import { clock } from "./clock";
import { deliverEvent, dropDelivery, dueDeliveries, subscribedDestinations } from "./destinations";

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
  /** sha256 of the operation's contract approval record and body schema when proposed; approval refuses the action if it changed. */
  approvalDigest: string;
  state: PendingActionState; createdAt: string; expiresAt: string;
  decidedBy: string | null; decidedAt: string | null; note: string | null;
  receipt: ActionReceipt | null; reconciliation: ActionReconciliation | null; trace: ActionTraceEntry[];
  /**
   * Earlier actions in the workspace with the same operation, method, resolved path and body that were pending, or done
   * in the last 24 hours, when this one was proposed. A duplicate is flagged, never collapsed or refused.
   */
  duplicateOf: string[];
  /** The schedule and job whose automation run proposed this action, or null when a person's run did. */
  origin: ActionOrigin | null;
  /** Derived when read: the current state of each action in `duplicateOf`, with when it was done (or proposed, if not done). */
  duplicates: ActionDuplicate[];
};

export type ActionOrigin = { automationId: string; jobId: string };

export type ActionDuplicate = { id: string; state: PendingActionState; at: string };

/** How long a done action keeps flagging a repeat of its request as a duplicate. */
export const duplicateWindowMs = 24 * 3600_000;

type Row = Record<string, string | number | null>;

/**
 * The one mapping between a PendingAction and its pending_actions row: the column's SQL type and how the field is
 * stored and read back. The schema, the insert and the parse all come from this list. `trace` is derived, not stored.
 */
const json = { put: (value: unknown) => value === null || value === undefined ? null : JSON.stringify(value),
  get: (value: string | number | null) => value === null ? null : JSON.parse(value as string) };
const plain = <T>(sql: string) => ({ sql, put: (value: T) => value as string | null, get: (value: string | number | null) => value as T });
type Stored = Omit<PendingAction, "trace" | "duplicates">;
const columns: { [K in keyof Stored]: { sql: string; put: (value: PendingAction[K]) => string | number | null;
  get: (value: string | number | null) => PendingAction[K] } } = {
  id: plain("TEXT PRIMARY KEY"),
  workspace: plain("TEXT NOT NULL"),
  runId: plain("TEXT NOT NULL"),
  operation: plain("TEXT NOT NULL"),
  method: plain("TEXT NOT NULL"),
  path: plain("TEXT NOT NULL"),
  pathArgs: { sql: "TEXT NOT NULL", put: (value) => JSON.stringify(value), get: (value) => JSON.parse(value as string) },
  body: { sql: "TEXT", ...json },
  risk: plain("TEXT NOT NULL"),
  reviewerRequired: { sql: "INTEGER NOT NULL", put: (value) => value ? 1 : 0, get: (value) => value === 1 },
  requestedBy: plain("TEXT NOT NULL"),
  approvalDigest: plain("TEXT NOT NULL"),
  state: plain("TEXT NOT NULL"),
  createdAt: plain("TEXT NOT NULL"),
  expiresAt: plain("TEXT NOT NULL"),
  decidedBy: plain("TEXT"),
  decidedAt: plain("TEXT"),
  note: plain("TEXT"),
  receipt: { sql: "TEXT", ...json },
  reconciliation: { sql: "TEXT", ...json },
  duplicateOf: { sql: "TEXT", put: (value) => JSON.stringify(value), get: (value) => value === null ? [] : JSON.parse(value as string) },
  origin: { sql: "TEXT", ...json },
};
const columnNames = Object.keys(columns) as (keyof typeof columns)[];

function open(root: string) {
  const db = new Database(join(root, ".mivu", "operations.sqlite"), { create: true });
  db.run("PRAGMA busy_timeout = 5000");
  db.run("CREATE TABLE IF NOT EXISTS pending_actions (" + columnNames.map((name) => name + " " + columns[name].sql).join(", ") + ")");
  // Columns added after the table first shipped are nullable, so older databases gain them in place.
  const existing = db.query<{ name: string }, []>("PRAGMA table_info(pending_actions)").all().map((column) => column.name);
  for (const name of columnNames) if (!existing.includes(name)) db.run("ALTER TABLE pending_actions ADD COLUMN " + name + " " + columns[name].sql);
  return db;
}

function toRow(action: Stored): (string | number | null)[] {
  return columnNames.map((name) => (columns[name].put as (value: unknown) => string | number | null)(action[name]));
}

function parse(row: Row): PendingAction {
  const fields = Object.fromEntries(columnNames.map((name) => [name, columns[name].get(row[name] ?? null)])) as Stored;
  const { receipt, reconciliation } = fields;
  const trace: ActionTraceEntry[] = [{ event: "proposed", at: fields.createdAt, by: fields.requestedBy, runId: fields.runId }];
  if (fields.state === "expired") trace.push({ event: "expired", at: fields.expiresAt, by: null });
  else if (fields.state === "rejected") trace.push({ event: "rejected", at: fields.decidedAt!, by: fields.decidedBy });
  else if (fields.state !== "pending") trace.push({ event: "approved", at: fields.decidedAt!, by: fields.decidedBy });
  if (receipt) trace.push({ event: "receipt", at: receipt.at, status: receipt.status, error: receipt.error });
  if (reconciliation) trace.push({ event: "reconciled", at: reconciliation.at, by: reconciliation.by, outcome: reconciliation.outcome });
  return { ...fields, trace, duplicates: [] };
}

/** Fills in `duplicates` from the stored `duplicateOf` IDs. */
function withDuplicates(db: Database, action: PendingAction): PendingAction {
  if (!action.duplicateOf.length) return action;
  const lookup = db.query<{ id: string; state: PendingActionState; createdAt: string; decidedAt: string | null }, [string, string]>(
    "SELECT id, state, createdAt, decidedAt FROM pending_actions WHERE workspace = ? AND id = ?");
  const duplicates = action.duplicateOf.flatMap((id) => {
    const row = lookup.get(action.workspace, id);
    return row ? [{ id, state: row.state, at: row.state === "done" && row.decidedAt ? row.decidedAt : row.createdAt }] : [];
  });
  return { ...action, duplicates };
}

/** The IDs of actions with the same request that are pending, or were done within the duplicate window. */
function findDuplicates(db: Database, action: Stored, now: number) {
  const body = columns.body.put(action.body);
  return db.query<Row, [string, string, string, string, string, string]>("SELECT * FROM pending_actions WHERE workspace = ? AND operation = ? " +
    "AND method = ? AND path = ? AND ((state IN ('pending', 'executing') AND expiresAt > ?) OR (state = 'done' AND decidedAt >= ?)) ORDER BY createdAt, rowid")
    .all(action.workspace, action.operation, action.method, action.path, new Date(now).toISOString(), new Date(now - duplicateWindowMs).toISOString())
    .filter((row) => row.body === body).map((row) => row.id as string);
}

function ago(at: string, now: number) {
  const seconds = Math.max(0, Math.round((now - new Date(at).getTime()) / 1000));
  if (seconds < 45) return "just now";
  if (seconds < 3600) return Math.round(seconds / 60) + " min ago";
  if (seconds < 86400) return Math.round(seconds / 3600) + " h ago";
  return Math.round(seconds / 86400) + " d ago";
}

/** A one-line note naming the actions this one repeats, or null when it is not a duplicate. */
export function describeDuplicates(action: PendingAction, now = clock.now()): string | null {
  if (!action.duplicates.length) return null;
  const each = action.duplicates.map((item) => item.id + " (" + (item.state === "done" ? "done " + ago(item.at, now)
    : item.state === "pending" ? "pending, proposed " + ago(item.at, now) : item.state) + ")");
  return "Note: action " + action.id + " is the same request as " + each.join(", ") + ".";
}

/** Marks overdue pending actions in the workspace as expired. Expiry is recorded the first time anyone looks. */
function expire(db: Database, workspace: string, now: number) {
  db.run("UPDATE pending_actions SET state = 'expired' WHERE workspace = ? AND state = 'pending' AND expiresAt <= ?",
    [workspace, new Date(now).toISOString()]);
}

function find(db: Database, workspace: string, id: string) {
  const row = db.query<Row, [string, string]>("SELECT * FROM pending_actions WHERE workspace = ? AND id = ?").get(workspace, id);
  if (!row) throw new ToolError("pending_action_not_found", "No pending action with this ID is visible in the workspace.");
  return withDuplicates(db, parse(row));
}

export function listPendingActions(root: string, workspace: string, now = clock.now()) {
  const db = open(root);
  try {
    expire(db, workspace, now);
    return db.query<Row, [string]>("SELECT * FROM pending_actions WHERE workspace = ? ORDER BY createdAt DESC, rowid DESC")
      .all(workspace).map((row) => withDuplicates(db, parse(row)));
  } finally { db.close(); }
}

export function showPendingAction(root: string, workspace: string, id: string, now = clock.now()) {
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

/** Covers the contract approval record and the body schema the write is checked against, so a change to either is caught. */
const approvalDigest = (approved: { binding: WriteBinding; record: ContractApproval }) =>
  digest(JSON.stringify({ record: approved.record, body: approved.binding.body ?? null }));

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
 * With `skipDuplicates` (automation runs) a duplicate is not stored: `skipped_duplicate` is thrown instead of flagging it.
 */
export async function proposeAction(root: string, workspace: string, requester: SkillActor, runId: string,
  operation: string, args: Record<string, unknown>, now = clock.now(), options: { persist?: boolean; origin?: ActionOrigin; skipDuplicates?: boolean } = {}): Promise<PendingAction> {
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
  const action: Stored = {
    id: randomUUID(), workspace, runId, operation, method: binding.method,
    path: binding.path.replace(/\{([A-Za-z][A-Za-z0-9_]*)\}/g, (_, name: string) => pathArgs[name]),
    pathArgs, body: args.body === undefined ? null : args.body,
    risk: record.write!.risk, reviewerRequired: record.write!.reviewerRequired === true, requestedBy: requester.id,
    approvalDigest: approvalDigest(approved), state: "pending",
    createdAt: new Date(now).toISOString(), expiresAt: new Date(now + pendingActionLifetimeMs).toISOString(),
    decidedBy: null, decidedAt: null, note: null, receipt: null, reconciliation: null, duplicateOf: [],
    origin: options.origin ?? null,
  };
  if (options.persist === false) {
    const row = toRow(action);
    return parse(Object.fromEntries(columnNames.map((name, index) => [name, row[index]])));
  }
  const db = open(root);
  try {
    action.duplicateOf = findDuplicates(db, action, now);
    if (options.skipDuplicates && action.duplicateOf.length) {
      throw new ToolError("skipped_duplicate", "The same request is already pending or was done in the last 24 hours: " + action.duplicateOf.join(", ") + ".");
    }
    const row = toRow(action);
    db.run("INSERT INTO pending_actions (" + columnNames.join(", ") + ") VALUES (" + columnNames.map(() => "?").join(", ") + ")", row);
    const stored = find(db, workspace, action.id);
    noticeWaiting(root, stored);
    return stored;
  } finally { db.close(); }
}

const actionNotices = new Set<Promise<unknown>>();

/**
 * Tells every destination subscribed to `action.waiting` that a stored action needs a decision: its ID, operation,
 * risk, requester and origin, never the body. Sent in the background so creating the action never waits on or fails
 * with a destination; each delivery row is written before sending, so a failed send stays recorded for reconcile and retry.
 */
function noticeWaiting(root: string, action: PendingAction) {
  // Finding the destinations is part of the background work too, so a slow or unreachable store never delays the action.
  const sent: Promise<unknown> = (async () => {
    let names: string[];
    try { names = await subscribedDestinations(root, action.workspace, "action.waiting"); } catch { return; }
    await Promise.all(names.map((name) => sendWaiting(root, action, name).catch(() => null)));
  })().finally(() => actionNotices.delete(sent));
  actionNotices.add(sent);
}

/**
 * One `action.waiting` send. A `retrying` outcome is left as stored: the delivery row holds its next-attempt time and
 * `retryWaitingNotices` sends it then; after the last attempt the delivery itself is uncertain (there is no job).
 */
async function sendWaiting(root: string, action: PendingAction, name: string) {
  const outcome = await deliverEvent(root, action.workspace, name, "action.waiting", action.id, (deliveryId, at) => ({
    deliveryId, event: "action.waiting", workspace: action.workspace, at,
    action: { id: action.id, operation: action.operation, risk: action.risk, requestedBy: action.requestedBy,
      createdAt: action.createdAt, expiresAt: action.expiresAt, origin: action.origin },
  }));
  if (outcome.state === "retrying") return { ...outcome, retry: true as const };
  return outcome;
}

/**
 * Resends due `action.waiting` deliveries (same delivery ID, backoff and attempt limit as job notifications). A
 * delivery whose action is no longer pending is dropped without sending.
 */
export async function retryWaitingNotices(root: string, workspace: string) {
  const results: Record<string, unknown>[] = [];
  for (const { destination, subject } of await dueDeliveries(root, workspace, "action.waiting")) {
    let action: PendingAction;
    try { action = showPendingAction(root, workspace, subject); }
    catch (error) {
      if (!(error instanceof ToolError)) throw error;
      await dropDelivery(root, workspace, destination, "action.waiting", subject, "action_not_pending");
      continue;
    }
    if (action.state !== "pending") {
      await dropDelivery(root, workspace, destination, "action.waiting", subject, "action_not_pending");
      results.push({ actionId: subject, destination, state: "dropped" });
      continue;
    }
    try { results.push({ actionId: subject, destination, ...(await sendWaiting(root, action, destination)) }); }
    catch (error) {
      if (!(error instanceof ToolError)) throw error;
      results.push({ actionId: subject, destination, error: error.code });
    }
  }
  return results;
}

/** Resolves once every `action.waiting` send started so far has finished (tests and short-lived processes). */
export async function settleActionNotices() {
  while (actionNotices.size) await Promise.all([...actionNotices]);
}

/**
 * Why `actor` may not take `step` on the action because of who they are, or null when their role allows it.
 * Approve and reject also need the action to be pending; Studio shows that as the reason when it is not.
 * The CLI and Studio both decide through this, so the rules are the same everywhere.
 */
export function reviewRule(action: PendingAction, actor: SkillActor, step: "approve" | "reject" | "reconcile"): string | null {
  const reviewer = actor.role === "reviewer";
  const isRequester = actor.id === action.requestedBy;
  if (step === "reconcile") return reviewer ? null : "Only a workspace reviewer may reconcile an action.";
  if (step === "reject") return isRequester || reviewer ? null : "Only the requester or a workspace reviewer may reject this action.";
  if (action.risk === "high" || action.reviewerRequired) {
    if (isRequester) return "A workspace reviewer other than the requester must approve this action.";
    return reviewer ? null : "A workspace reviewer must approve this action.";
  }
  return isRequester || reviewer ? null : "Only the requester or a workspace reviewer may approve this action.";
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

/**
 * Loads the action's requester, whose host credential every request made for the action uses. Refuses with
 * `pending_action_stale` if they lost workspace access or, unless `tokenRequired` is false, have no host credential set.
 */
async function requesterCredential(root: string, workspace: string, action: PendingAction, options: { tokenRequired?: boolean } = {}) {
  let requester: SkillActor;
  try { requester = await loadWorkspaceActor(root, workspace, action.requestedBy); }
  catch { throw new ToolError("pending_action_stale", "The requester no longer has workspace access."); }
  const token = requester.hostTokenEnv ? Bun.env[requester.hostTokenEnv] : undefined;
  if (!token && options.tokenRequired !== false) throw new ToolError("pending_action_stale", "The requester has no host credential configured.");
  return { requester, token: token ?? "" };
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
  decision: "approved" | "rejected", options: RejectionOptions & { now?: number; note?: string } = {}): Promise<PendingAction> {
  const now = options.now ?? clock.now();
  const correcting = options.suggestedBody !== undefined || options.draft !== undefined || options.judge !== undefined;
  if (correcting && decision !== "rejected") throw new ToolError("invalid_correction", "Only a rejection takes a suggested body, the draft flag or the judge flag.");
  if (options.draft && !options.note?.trim()) throw new ToolError("invalid_correction", "Drafting a skill from a rejection needs a reason.");
  if (options.judge && (!options.note?.trim() || options.suggestedBody !== undefined)) {
    throw new ToolError("invalid_correction", "The judge flag needs a reason and takes no suggested body: the reason becomes the rubric.");
  }
  const action = showPendingAction(root, workspace, id, now);
  if (action.state === "expired") throw new ToolError("pending_action_expired", "The pending action expired before it was decided.");
  if (action.state !== "pending") throw new ToolError("pending_action_not_pending", "The pending action has already been decided.");
  const blocked = reviewRule(action, actor, decision === "approved" ? "approve" : "reject");
  if (blocked) denied(blocked);
  if (decision === "approved") {
    const approved = approvalFor((await readRegistry(root)).manifest, action.operation);
    if (!approved || approvalDigest(approved) !== action.approvalDigest || approved.binding.method !== action.method
      || validateBody(approved.binding.body, action.body ?? undefined).length) {
      throw new ToolError("pending_action_stale", "The operation's contract or policy changed after the action was proposed. Ask the agent again.");
    }
    const { token } = await requesterCredential(root, workspace, action);
    const url = hostUrl(approved.binding.baseUrlEnv, action.path);
    return execute(root, workspace, actor, action, { url, token, idempotent: approved.binding.idempotencyKey === true, now, note: options.note });
  }
  if (options.suggestedBody !== undefined) {
    const approved = approvalFor((await readRegistry(root)).manifest, action.operation);
    if (!approved?.binding.body) throw new ToolError("invalid_correction", "This operation takes no JSON body, so it takes no suggested body.");
    const problems = validateBody(approved.binding.body, options.suggestedBody);
    if (problems.length) throw new ToolError("invalid_correction", "The suggested body does not match the operation's body schema: " + problems.join("; "));
  }
  const reason = options.note?.trim() || null;
  const db = open(root);
  let rejected: PendingAction;
  try {
    const change = db.run("UPDATE pending_actions SET state = ?, decidedBy = ?, decidedAt = ?, note = ? " +
      "WHERE workspace = ? AND id = ? AND state = 'pending' AND expiresAt > ?",
    [decision, actor.id, new Date(now).toISOString(), options.note ?? null, workspace, id, new Date(now).toISOString()]);
    if (!change.changes) throw new ToolError("pending_action_not_pending", "The pending action was decided or expired meanwhile.");
    rejected = find(db, workspace, id);
  } finally { db.close(); }
  // A rejection with a reason or a corrected body is kept as a correction (a candidate case); a bare rejection is not.
  if (reason !== null || options.suggestedBody !== undefined) {
    recordRejectionCorrection(root, workspace, { author: actor.id, runId: action.runId, actionId: action.id, operation: action.operation,
      reason, suggestedBody: options.suggestedBody, draft: options.draft === true, ...(options.judge ? { judge: true } : {}) });
  }
  return rejected;
}

/** What a reviewer may add when rejecting: a corrected body (checked against the operation's body schema) and whether to draft a skill. */
/** `judge`: the write was the right kind but its content was wrong; its fix case expects the same operation, judged by the reason. */
export type RejectionOptions = { suggestedBody?: unknown; draft?: boolean; judge?: boolean };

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
    receipt = { status: response.status, response: body, error: null, approvedBy: actor.id, at: new Date(clock.now()).toISOString(), idempotencyKey };
    state = "done";
  } catch (error) {
    // Only a host answer of 4xx or 5xx proves the write did not happen. A timeout, abort, reset, DNS failure, redirect,
    // or a 2xx whose body never arrived whole (or is not JSON) leaves the outcome unknown, so the action is uncertain.
    const failure = error instanceof ToolError ? error : new ToolError("host_unreachable", "The host did not return a response.");
    const refused = failure.code !== "host_unreachable" && failure.status !== undefined && failure.status >= 400;
    receipt = { status: failure.code === "host_unreachable" ? null : failure.status ?? null, response: failure.detail ?? failure.message,
      error: failure.code, approvedBy: actor.id, at: new Date(clock.now()).toISOString(), idempotencyKey };
    state = refused ? "failed" : "uncertain";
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
    const { requester } = await requesterCredential(root, workspace, action, { tokenRequired: false });
    const args = new Map(pathParameters(binding.path as string).flatMap((name) => action.pathArgs[name] ? [[name, action.pathArgs[name]] as const] : []));
    try {
      check = { operation: options.check, response: await callHttpToolAs(root, options.check, args, requester.hostTokenEnv), error: null };
    } catch (error) {
      const failure = error instanceof ToolError ? error : new ToolError("host_unreachable", "The host did not return a response.");
      check = { operation: options.check, response: failure.detail ?? failure.message, error: failure.code };
    }
  }
  const reconciliation: ActionReconciliation = { outcome, by: actor.id, at: new Date(options.now ?? clock.now()).toISOString(), check };
  const db = open(root);
  try {
    const change = db.run("UPDATE pending_actions SET state = ?, reconciliation = ? WHERE workspace = ? AND id = ? AND state = 'uncertain'",
      [outcome === "done" ? "done" : "failed", JSON.stringify(reconciliation), workspace, id]);
    if (!change.changes) throw new ToolError("pending_action_not_uncertain", "The action was reconciled meanwhile.");
    return find(db, workspace, id);
  } finally { db.close(); }
}
