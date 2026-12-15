import { Database } from "bun:sqlite";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { join } from "node:path";
import { ToolError } from "./http-tool";
import { requireReviewer, type SkillActor } from "./skill-policy";

import { clock } from "./clock";

export const webhookEvents = ["notification.approved", "action.waiting", "skill.drafted"] as const;
export type WebhookEvent = (typeof webhookEvents)[number];
const overlapMs = 24 * 60 * 60 * 1000;
const destinationName = /^[a-z0-9][a-z0-9_-]{0,63}$/;

type Row = {
  workspace: string; name: string; url: string; events: string; allowPrivate: number; secret: string;
  previousSecret: string | null; previousSecretExpiresAt: number | null; createdBy: string; createdAt: string;
};
/** A destination as shown to reviewers: never its secrets. */
export type Destination = {
  name: string; url: string; events: WebhookEvent[]; allowPrivate: boolean; createdBy: string; createdAt: string;
  previousSecretExpiresAt: string | null;
};

function open(root: string) {
  const db = new Database(join(root, ".mivu", "operations.sqlite"), { create: true });
  db.run("PRAGMA busy_timeout = 5000");
  db.run("CREATE TABLE IF NOT EXISTS webhook_destinations (workspace TEXT NOT NULL, name TEXT NOT NULL, url TEXT NOT NULL, " +
    "events TEXT NOT NULL, allowPrivate INTEGER NOT NULL, secret TEXT NOT NULL, previousSecret TEXT, previousSecretExpiresAt INTEGER, " +
    "createdBy TEXT NOT NULL, createdAt TEXT NOT NULL, PRIMARY KEY (workspace, name))");
  // One delivery ID per job, destination and event, reused on every attempt so receivers can discard repeats.
  db.run("CREATE TABLE IF NOT EXISTS webhook_deliveries (id TEXT PRIMARY KEY, workspace TEXT NOT NULL, destination TEXT NOT NULL, " +
    "event TEXT NOT NULL, subject TEXT NOT NULL, state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, lastStatus INTEGER, " +
    "lastError TEXT, lastAttemptAt TEXT, UNIQUE (workspace, destination, event, subject))");
  // #44: when a retrying delivery is next due (epoch ms). Stored, so retries survive restarts and never sleep in-process.
  try { db.run("ALTER TABLE webhook_deliveries ADD COLUMN nextAttemptAt INTEGER"); } catch { /* already added */ }
  // The reviewed destination of each schedule, and a member's proposed change awaiting review.
  db.run("CREATE TABLE IF NOT EXISTS automation_destinations (workspace TEXT NOT NULL, automationId TEXT NOT NULL, " +
    "destination TEXT, proposed TEXT, proposedBy TEXT, PRIMARY KEY (workspace, automationId))");
  return db;
}

function show(row: Row): Destination {
  const now = clock.now();
  const overlap = row.previousSecretExpiresAt !== null && row.previousSecretExpiresAt > now ? row.previousSecretExpiresAt : null;
  return { name: row.name, url: row.url, events: JSON.parse(row.events), allowPrivate: row.allowPrivate === 1,
    createdBy: row.createdBy, createdAt: row.createdAt, previousSecretExpiresAt: overlap === null ? null : new Date(overlap).toISOString() };
}

const newSecret = () => "whsec_" + randomBytes(32).toString("hex");
const loopbackNames = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Real destinations must use HTTPS. Plain HTTP is accepted only for a loopback receiver on a destination
 * that explicitly allows private addresses, which is how local test receivers are configured.
 */
function checkUrl(value: string, allowPrivate: boolean) {
  let url: URL;
  try { url = new URL(value); } catch { throw new ToolError("invalid_destination", "Supply an absolute HTTPS URL."); }
  const localHttp = url.protocol === "http:" && allowPrivate && loopbackNames.has(url.hostname);
  if ((url.protocol !== "https:" && !localHttp) || url.username || url.password || url.hash || value.length > 2048) {
    throw new ToolError("invalid_destination", "Use an HTTPS URL without credentials or fragment; plain HTTP is only for a loopback receiver with --allow-private.");
  }
  return url;
}

function find(db: Database, workspace: string, name: string) {
  const row = db.query<Row, [string, string]>("SELECT * FROM webhook_destinations WHERE workspace = ? AND name = ?").get(workspace, name);
  if (!row) throw new ToolError("destination_not_found", "No destination with this name is visible in the workspace.");
  return row;
}

export type DestinationAction = "add" | "list" | "remove" | "rotate";

/** `mivu destination` and the runtime destinations resource. Reviewers only. */
export function destinationAction(root: string, workspace: string, actor: SkillActor, action: DestinationAction,
  input: { name?: string; url?: string; events?: string[]; allowPrivate?: boolean } = {}) {
  requireReviewer(actor);
  const db = open(root);
  try {
    if (action === "list") {
      return db.query<Row, [string]>("SELECT * FROM webhook_destinations WHERE workspace = ? ORDER BY name").all(workspace).map(show);
    }
    const name = input.name ?? "";
    if (!destinationName.test(name)) throw new ToolError("invalid_destination", "Name the destination with 1–64 lowercase letters, digits, - or _.");
    if (action === "add") {
      const allowPrivate = input.allowPrivate === true;
      const url = checkUrl(input.url ?? "", allowPrivate);
      const events = [...new Set(input.events?.length ? input.events : ["notification.approved"])];
      if (events.some((event) => !(webhookEvents as readonly string[]).includes(event))) {
        throw new ToolError("invalid_destination", "Subscribe to notification.approved, action.waiting or both.");
      }
      const secret = newSecret();
      const change = db.run("INSERT OR IGNORE INTO webhook_destinations (workspace, name, url, events, allowPrivate, secret, createdBy, createdAt) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?)", [workspace, name, url.href, JSON.stringify(events),
        allowPrivate ? 1 : 0, secret, actor.id, new Date(clock.now()).toISOString()]);
      if (!change.changes) throw new ToolError("destination_exists", "A destination with this name already exists.");
      return { ...show(find(db, workspace, name)), secret };
    }
    const row = find(db, workspace, name);
    if (action === "remove") {
      db.run("DELETE FROM webhook_destinations WHERE workspace = ? AND name = ?", [workspace, name]);
      return { name, removed: true };
    }
    // Rotation: the old secret keeps signing alongside the new one for 24 hours.
    const secret = newSecret();
    db.run("UPDATE webhook_destinations SET secret = ?, previousSecret = ?, previousSecretExpiresAt = ? WHERE workspace = ? AND name = ?",
      [secret, row.secret, clock.now() + overlapMs, workspace, name]);
    return { ...show(find(db, workspace, name)), secret };
  } finally {
    db.close();
  }
}

/** True for loopback, private, link-local, carrier-grade NAT, unspecified and unique-local addresses. */
export function isPrivateAddress(address: string) {
  const mapped = address.toLowerCase().match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  const ip = mapped ? mapped[1] : address.toLowerCase();
  if (isIP(ip) === 4) {
    const [a, b] = ip.split(".").map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  return ip === "::" || ip === "::1" || /^f[cd]/.test(ip) || /^fe[89ab]/.test(ip) || /^ff/.test(ip);
}

/**
 * Resolves the destination's host once and refuses private, loopback and link-local answers. Returns the URL to connect
 * to: for a public destination, the host is replaced by the address that was checked, so the connection cannot be
 * steered elsewhere by a second lookup (DNS rebinding). The original host still goes in `Host` and the TLS server name.
 */
async function pinnedTarget(url: URL, allowPrivate: boolean): Promise<{ target: URL; host?: string; serverName?: string }> {
  if (allowPrivate) return { target: url };
  const host = url.hostname.replace(/^\[|\]$/g, "");
  let addresses: string[];
  try { addresses = isIP(host) ? [host] : (await lookup(host, { all: true })).map(({ address }) => address); }
  catch { throw new ToolError("destination_unresolved", "The destination's host name did not resolve."); }
  if (!addresses.length || addresses.some(isPrivateAddress)) {
    throw new ToolError("destination_private_denied", "The destination resolves to a private, loopback or link-local address.");
  }
  return isIP(host) ? { target: url } : pinTo(url, addresses[0]);
}

/** The request target for `url` connected to `address`, with the original host kept for `Host` and TLS. */
export function pinTo(url: URL, address: string) {
  const target = new URL(url);
  target.hostname = isIP(address) === 6 ? "[" + address + "]" : address;
  return { target, host: url.host, serverName: url.hostname };
}

/** The `Mivu-Signature` header: `t=<unix>,v1=<hex HMAC-SHA256 of "t.body">`, one v1 per secret still valid. */
export function signature(secrets: string[], unix: number, body: string) {
  return ["t=" + unix, ...secrets.map((secret) => "v1=" + createHmac("sha256", secret).update(unix + "." + body).digest("hex"))].join(",");
}

/** A delivery's stored state. `pending` exists only before the first attempt is claimed. */
export type DeliveryState = "pending" | "retrying" | "delivered" | "uncertain" | "failed";
export type DeliveryOutcome = {
  deliveryId: string; state: Exclude<DeliveryState, "pending">; status: number | null; error: string | null;
  attempts: number; nextAttemptAt: string | null;
};

/**
 * Waits after attempts 1–4 of a retryable outcome (network error, 429, 5xx): 1, 5, 15 and 40 minutes, so five
 * attempts span about an hour. A 429's Retry-After lengthens a wait but never beyond the last step. After the fifth
 * attempt the delivery is `uncertain` and only a reconcile sends it again. This is the only automatic retry in Mivu.
 */
export const deliveryBackoffMs = [60_000, 300_000, 900_000, 2_400_000] as const;
export const maxDeliveryAttempts = deliveryBackoffMs.length + 1;
/** How long a claimed attempt holds its delivery: longer than the 10 s request timeout. */
const sendLeaseMs = 30_000;

/** What one attempt's HTTP status (null: no response) means: a retryable outcome is `uncertain` until a retry is scheduled. */
function attemptOutcome(status: number | null): DeliveryOutcome["state"] {
  if (status !== null && status >= 200 && status < 300) return "delivered";
  return status === null || status === 429 || status >= 500 ? "uncertain" : "failed";
}

function retryAfterMs(value: string | null, now: number) {
  if (!value) return 0;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(value);
  return Number.isNaN(date) ? 0 : Math.max(0, date - now);
}

/** Subjects of retrying deliveries for `event`, split into those due now and those still waiting. */
export function retryingDeliveries(root: string, workspace: string, event: WebhookEvent) {
  const db = open(root);
  try {
    const rows = db.query<{ subject: string; nextAttemptAt: number }, [string, string]>(
      "SELECT subject, nextAttemptAt FROM webhook_deliveries WHERE workspace = ? AND event = ? AND state = 'retrying' ORDER BY nextAttemptAt")
      .all(workspace, event);
    const now = clock.now();
    return { due: rows.filter((row) => row.nextAttemptAt <= now).map((row) => row.subject),
      waiting: rows.filter((row) => row.nextAttemptAt > now).map((row) => row.subject) };
  } finally {
    db.close();
  }
}

/** Retrying deliveries of one event whose stored retry time has come, with their destination. */
export function dueDeliveries(root: string, workspace: string, event: WebhookEvent) {
  const db = open(root);
  try {
    return db.query<{ destination: string; subject: string }, [string, string, number]>(
      "SELECT destination, subject FROM webhook_deliveries WHERE workspace = ? AND event = ? AND state = 'retrying' AND nextAttemptAt <= ? ORDER BY nextAttemptAt")
      .all(workspace, event, clock.now());
  } finally {
    db.close();
  }
}

/** Ends a retrying delivery without sending, when what it announced no longer applies. */
export function dropDelivery(root: string, workspace: string, destination: string, event: WebhookEvent, subject: string, reason: string) {
  const db = open(root);
  try {
    db.run("UPDATE webhook_deliveries SET state = 'failed', lastError = ?, nextAttemptAt = NULL WHERE workspace = ? AND destination = ? AND event = ? AND subject = ? AND state = 'retrying'",
      [reason, workspace, destination, event, subject]);
  } finally {
    db.close();
  }
}

/**
 * Sends one signed event to a destination, once. The delivery ID is fixed per destination, event and
 * subject, so every later attempt (a retry or a reconcile) reuses it and receivers can discard repeats.
 * A retryable outcome (network error, 429, 5xx) comes back `retrying` with a stored next-attempt time, or `uncertain`
 * once attempts are exhausted; other refusals come back `failed`. Before a retry is due, or once uncertain, nothing is
 * sent unless `reconcile` is set: a reviewer's reconcile sends at once and never schedules another retry.
 */
export async function deliverEvent(root: string, workspace: string, name: string, event: WebhookEvent, subject: string,
  payload: (deliveryId: string, at: string) => Record<string, unknown>, options: { reconcile?: boolean } = {}): Promise<DeliveryOutcome> {
  const db = open(root);
  try {
    const row = find(db, workspace, name);
    if (!(JSON.parse(row.events) as string[]).includes(event)) {
      throw new ToolError("destination_event_denied", "The destination does not subscribe to " + event + ".");
    }
    db.run("INSERT OR IGNORE INTO webhook_deliveries (id, workspace, destination, event, subject, state) VALUES (?, ?, ?, ?, ?, 'pending')",
      [randomUUID(), workspace, name, event, subject]);
    const delivery = db.query<{ id: string; state: DeliveryState; attempts: number; nextAttemptAt: number | null; lastStatus: number | null;
      lastError: string | null }, [string, string, string, string]>(
      "SELECT id, state, attempts, nextAttemptAt, lastStatus, lastError FROM webhook_deliveries WHERE workspace = ? AND destination = ? AND event = ? AND subject = ?").get(workspace, name, event, subject)!;
    const held = { deliveryId: delivery.id, status: delivery.lastStatus, error: delivery.lastError, attempts: delivery.attempts };
    if (delivery.state === "delivered") return { ...held, state: "delivered", status: null, error: null, nextAttemptAt: null };
    if (!options.reconcile && delivery.state === "uncertain") return { ...held, state: "uncertain", nextAttemptAt: null };
    if (!options.reconcile && delivery.state === "retrying" && (delivery.nextAttemptAt ?? 0) > clock.now()) {
      return { ...held, state: "retrying", nextAttemptAt: new Date(delivery.nextAttemptAt!).toISOString() };
    }
    // Checked at every attempt: the URL rule, then what the host name resolves to now (pinned for the send).
    const url = checkUrl(row.url, row.allowPrivate === 1);
    const { target, host, serverName } = await pinnedTarget(url, row.allowPrivate === 1);
    // Claim the attempt before sending, so two runtimes (or a scheduler and a reconcile) never send it at once. The
    // claim moves the next-attempt time to a short lease: if this process dies mid-send, the delivery retries after it.
    const leaseUntil = clock.now() + sendLeaseMs;
    const claimed = db.run("UPDATE webhook_deliveries SET state = ?, nextAttemptAt = ? WHERE id = ? AND state = ? AND attempts = ? AND nextAttemptAt IS ?",
      [delivery.state === "pending" ? "retrying" : delivery.state, leaseUntil, delivery.id, delivery.state, delivery.attempts, delivery.nextAttemptAt]);
    if (claimed.changes === 0) {
      const current = db.query<{ state: DeliveryOutcome["state"]; nextAttemptAt: number | null }, [string]>(
        "SELECT state, nextAttemptAt FROM webhook_deliveries WHERE id = ?").get(delivery.id)!;
      return { ...held, state: current.state, nextAttemptAt: current.nextAttemptAt === null ? null : new Date(current.nextAttemptAt).toISOString() };
    }
    const now = clock.now();
    const secrets = [row.secret, ...(row.previousSecret && (row.previousSecretExpiresAt ?? 0) > now ? [row.previousSecret] : [])];
    const body = JSON.stringify(payload(delivery.id, new Date(now).toISOString()));
    let status: number | null = null;
    let error: string | null = null;
    let retryAfter: string | null = null;
    try {
      const response = await fetch(target, { method: "POST", redirect: "manual", signal: AbortSignal.timeout(10_000), body,
        ...(serverName ? { tls: { serverName } } : {}), headers: {
          ...(host ? { Host: host } : {}), "Content-Type": "application/json", "User-Agent": "Mivu-Webhooks/1", "Mivu-Delivery-Id": delivery.id,
          "Mivu-Signature": signature(secrets, Math.floor(now / 1000), body) } });
      status = response.status;
      retryAfter = response.headers.get("retry-after");
      await response.body?.cancel();
    } catch {
      error = "destination_unreachable";
    }
    const attempts = delivery.attempts + 1;
    let state = attemptOutcome(status);
    if (state === "failed") error = "destination_rejected";
    let nextAttemptAt: number | null = null;
    if (state === "uncertain" && !options.reconcile && attempts < maxDeliveryAttempts) {
      const step = deliveryBackoffMs[attempts - 1];
      const wait = status === 429 ? Math.min(Math.max(step, retryAfterMs(retryAfter, now)), deliveryBackoffMs.at(-1)!) : step;
      state = "retrying";
      nextAttemptAt = now + wait;
    }
    db.run("UPDATE webhook_deliveries SET state = ?, attempts = ?, lastStatus = ?, lastError = ?, lastAttemptAt = ?, nextAttemptAt = ? WHERE id = ?",
      [state, attempts, status, error, new Date(now).toISOString(), nextAttemptAt, delivery.id]);
    return { deliveryId: delivery.id, state, status, error, attempts,
      nextAttemptAt: nextAttemptAt === null ? null : new Date(nextAttemptAt).toISOString() };
  } finally {
    db.close();
  }
}

/** A member proposes a schedule's destination (or `null` for the local fixture); it applies only when a reviewer activates. */
export function proposeScheduleDestination(root: string, workspace: string, actor: SkillActor, automationId: string, name: string | null) {
  const db = open(root);
  try {
    if (name !== null) find(db, workspace, name);
    db.run("INSERT INTO automation_destinations (workspace, automationId, proposed, proposedBy) VALUES (?, ?, ?, ?) " +
      "ON CONFLICT (workspace, automationId) DO UPDATE SET proposed = excluded.proposed, proposedBy = excluded.proposedBy",
    [workspace, automationId, name ?? "", actor.id]);
    return scheduleRoute(db, workspace, automationId);
  } finally {
    db.close();
  }
}

function scheduleRoute(db: Database, workspace: string, automationId: string) {
  const row = db.query<{ destination: string | null; proposed: string | null; proposedBy: string | null }, [string, string]>(
    "SELECT destination, proposed, proposedBy FROM automation_destinations WHERE workspace = ? AND automationId = ?").get(workspace, automationId);
  return { automationId, destination: row?.destination ?? null,
    proposed: row?.proposed === "" ? "none" : row?.proposed ?? null, proposedBy: row?.proposedBy ?? null };
}

/** Called when a reviewer activates a schedule: the proposed destination, if any, becomes the schedule's destination. */
export function approveScheduleDestination(root: string, workspace: string, actor: SkillActor, automationId: string) {
  requireReviewer(actor);
  const db = open(root);
  try {
    db.run("UPDATE automation_destinations SET destination = NULLIF(proposed, ''), proposed = NULL, proposedBy = NULL " +
      "WHERE workspace = ? AND automationId = ? AND proposed IS NOT NULL", [workspace, automationId]);
    return scheduleRoute(db, workspace, automationId);
  } finally {
    db.close();
  }
}

export function scheduleDestination(root: string, workspace: string, automationId: string) {
  const db = open(root);
  try { return scheduleRoute(db, workspace, automationId); }
  finally { db.close(); }
}

/** Names of the workspace's destinations subscribed to `event`. */
export function subscribedDestinations(root: string, workspace: string, event: WebhookEvent) {
  const db = open(root);
  try {
    return db.query<{ name: string; events: string }, [string]>("SELECT name, events FROM webhook_destinations WHERE workspace = ? ORDER BY name")
      .all(workspace).filter((row) => (JSON.parse(row.events) as string[]).includes(event)).map((row) => row.name);
  } finally { db.close(); }
}
