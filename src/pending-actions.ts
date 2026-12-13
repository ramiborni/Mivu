import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { digest, readRegistry, type ContractApproval, type RiskLevel } from "./binding-registry";
import { validateBody } from "./body-schema";
import { argumentPattern, isRecord, pathParameters, ToolError } from "./http-tool";
import { loadWorkspaceActor, requireReviewer, type SkillActor } from "./skill-policy";

export const pendingActionLifetimeMs = 24 * 3600_000;

export type PendingActionState = "pending" | "approved" | "rejected" | "expired";

/** A write the agent proposed. It pins the exact request; approving it never involves a model. */
export type PendingAction = {
  id: string; workspace: string; runId: string; operation: string;
  method: "POST" | "PUT" | "PATCH" | "DELETE"; path: string; pathArgs: Record<string, string>; body: unknown;
  risk: RiskLevel; reviewerRequired: boolean; requestedBy: string;
  /** sha256 of the operation's contract approval record when proposed; approval refuses the action if it changed. */
  approvalDigest: string;
  state: PendingActionState; createdAt: string; expiresAt: string;
  decidedBy: string | null; decidedAt: string | null; note: string | null;
};

type Row = Omit<PendingAction, "pathArgs" | "body" | "reviewerRequired"> & { pathArgs: string; body: string | null; reviewerRequired: number };

function open(root: string) {
  const db = new Database(join(root, ".mivu", "operations.sqlite"), { create: true });
  db.run("PRAGMA busy_timeout = 5000");
  db.run("CREATE TABLE IF NOT EXISTS pending_actions (id TEXT PRIMARY KEY, workspace TEXT NOT NULL, runId TEXT NOT NULL, " +
    "operation TEXT NOT NULL, method TEXT NOT NULL, path TEXT NOT NULL, pathArgs TEXT NOT NULL, body TEXT, risk TEXT NOT NULL, " +
    "reviewerRequired INTEGER NOT NULL, requestedBy TEXT NOT NULL, approvalDigest TEXT NOT NULL, state TEXT NOT NULL, " +
    "createdAt TEXT NOT NULL, expiresAt TEXT NOT NULL, decidedBy TEXT, decidedAt TEXT, note TEXT)");
  return db;
}

function parse(row: Row): PendingAction {
  return { ...row, pathArgs: JSON.parse(row.pathArgs), body: row.body === null ? null : JSON.parse(row.body), reviewerRequired: row.reviewerRequired === 1 };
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

type WriteBinding = { method: PendingAction["method"]; path: string; body?: Record<string, unknown>; description?: string };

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
            ...path.map((key) => [key, { type: "string", pattern: argumentPattern.source }]),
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
  for (const name of names) {
    const value = args[name];
    if (typeof value !== "string" || !argumentPattern.test(value)) errors.push(name + " must be a path segment of letters, digits, _ or -");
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
    approvalDigest: approvalDigest(record), state: "pending",
    createdAt: new Date(now).toISOString(), expiresAt: new Date(now + pendingActionLifetimeMs).toISOString(),
  };
  if (options.persist === false) return { ...parse(action as Row), decidedBy: null, decidedAt: null, note: null };
  const db = open(root);
  try {
    db.run("INSERT INTO pending_actions (id, workspace, runId, operation, method, path, pathArgs, body, risk, reviewerRequired, " +
      "requestedBy, approvalDigest, state, createdAt, expiresAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    [action.id, workspace, runId, operation, action.method, action.path, action.pathArgs, action.body, action.risk,
      action.reviewerRequired, action.requestedBy, action.approvalDigest, action.state, action.createdAt, action.expiresAt]);
    return find(db, workspace, action.id);
  } finally { db.close(); }
}

function denied(message: string): never {
  throw new ToolError("pending_action_review_denied", message);
}

/**
 * Approves or rejects a pending action and records who decided and when.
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
  const own = actor.id === action.requestedBy;
  if (decision === "approved") {
    if (action.risk === "high" || action.reviewerRequired) {
      if (own) denied("A workspace reviewer other than the requester must approve this action.");
      try { requireReviewer(actor); } catch { denied("A workspace reviewer must approve this action."); }
    } else if (!own) {
      try { requireReviewer(actor); } catch { denied("Only the requester or a workspace reviewer may approve this action."); }
    }
    const approved = approvalFor((await readRegistry(root)).manifest, action.operation);
    if (!approved || approvalDigest(approved.record) !== action.approvalDigest || approved.binding.method !== action.method) {
      throw new ToolError("pending_action_stale", "The operation's contract or policy changed after the action was proposed. Ask the agent again.");
    }
    try { await loadWorkspaceActor(root, workspace, action.requestedBy); }
    catch { throw new ToolError("pending_action_stale", "The requester no longer has workspace access."); }
  } else if (!own) {
    try { requireReviewer(actor); } catch { denied("Only the requester or a workspace reviewer may reject this action."); }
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
