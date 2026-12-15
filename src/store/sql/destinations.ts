import type { Kysely } from "kysely";
import { tablePrefix } from "../config";
import type { DeliveryRecord, DeliveryState, DestinationRecord, DestinationRepository } from "../types";
import { isUniqueViolation } from "./dialects";

type DestinationRow = {
  workspace: string; name: string; url: string; events: string; allow_private: number; secret: string;
  previous_secret: string | null; previous_secret_expires_at: number | string | null; created_by: string; created_at: string;
};
type DeliveryRow = {
  id: string; workspace: string; destination: string; event: string; subject: string; state: string; attempts: number;
  last_status: number | null; last_error: string | null; last_attempt_at: string | null; next_attempt_at: number | string | null;
};
type RouteRow = { workspace: string; automation_id: string; destination: string | null; proposed: string | null; proposed_by: string | null };

export type DestinationTables = {
  mivu_webhook_destinations: DestinationRow;
  mivu_webhook_deliveries: DeliveryRow;
  mivu_schedule_routes: RouteRow;
};

const destinations = `${tablePrefix}webhook_destinations` as const;
const deliveries = `${tablePrefix}webhook_deliveries` as const;
const routes = `${tablePrefix}schedule_routes` as const;

/** Drivers return BIGINT as a number or a string; epoch milliseconds always fit in a number. */
const epoch = (value: number | string | null) => value === null ? null : Number(value);

const toDestination = (row: DestinationRow): DestinationRecord => ({
  workspace: row.workspace, name: row.name, url: row.url, events: JSON.parse(row.events), allowPrivate: Number(row.allow_private) === 1,
  secret: row.secret, previousSecret: row.previous_secret, previousSecretExpiresAt: epoch(row.previous_secret_expires_at),
  createdBy: row.created_by, createdAt: row.created_at,
});

const toDelivery = (row: DeliveryRow): DeliveryRecord => ({
  id: row.id, workspace: row.workspace, destination: row.destination, event: row.event, subject: row.subject,
  state: row.state as DeliveryState, attempts: Number(row.attempts), lastStatus: row.last_status === null ? null : Number(row.last_status),
  lastError: row.last_error, lastAttemptAt: row.last_attempt_at, nextAttemptAt: epoch(row.next_attempt_at),
});

export function sqlDestinations(db: Kysely<DestinationTables>): DestinationRepository {
  const getDelivery = async (workspace: string, destination: string, event: string, subject: string) => {
    const row = await db.selectFrom(deliveries).selectAll()
      .where("workspace", "=", workspace).where("destination", "=", destination).where("event", "=", event).where("subject", "=", subject)
      .executeTakeFirst();
    return row ? toDelivery(row) : null;
  };
  return {
    async list(workspace) {
      return (await db.selectFrom(destinations).selectAll().where("workspace", "=", workspace).orderBy("name").execute()).map(toDestination);
    },
    async get(workspace, name) {
      const row = await db.selectFrom(destinations).selectAll().where("workspace", "=", workspace).where("name", "=", name).executeTakeFirst();
      return row ? toDestination(row) : null;
    },
    async insert(record) {
      try {
        await db.insertInto(destinations).values({
          workspace: record.workspace, name: record.name, url: record.url, events: JSON.stringify(record.events),
          allow_private: record.allowPrivate ? 1 : 0, secret: record.secret, previous_secret: record.previousSecret,
          previous_secret_expires_at: record.previousSecretExpiresAt, created_by: record.createdBy, created_at: record.createdAt,
        }).execute();
        return true;
      } catch (error) {
        if (isUniqueViolation(error)) return false;
        throw error;
      }
    },
    async remove(workspace, name) {
      await db.deleteFrom(destinations).where("workspace", "=", workspace).where("name", "=", name).execute();
    },
    async rotate(workspace, name, secret, previousSecret, previousSecretExpiresAt) {
      await db.updateTable(destinations).set({ secret, previous_secret: previousSecret, previous_secret_expires_at: previousSecretExpiresAt })
        .where("workspace", "=", workspace).where("name", "=", name).execute();
    },

    async ensureDelivery(workspace, destination, event, subject, id) {
      const existing = await getDelivery(workspace, destination, event, subject);
      if (existing) return existing;
      try {
        await db.insertInto(deliveries).values({ id, workspace, destination, event, subject, state: "pending", attempts: 0,
          last_status: null, last_error: null, last_attempt_at: null, next_attempt_at: null }).execute();
      } catch (error) {
        // Another sender created it first: use theirs, so every attempt shares one delivery ID.
        if (!isUniqueViolation(error)) throw error;
      }
      return (await getDelivery(workspace, destination, event, subject))!;
    },
    async delivery(id) {
      const row = await db.selectFrom(deliveries).selectAll().where("id", "=", id).executeTakeFirst();
      return row ? toDelivery(row) : null;
    },
    async claimDelivery(id, expected, next) {
      let query = db.updateTable(deliveries).set({ state: next.state, next_attempt_at: next.nextAttemptAt })
        .where("id", "=", id).where("state", "=", expected.state).where("attempts", "=", expected.attempts);
      query = expected.nextAttemptAt === null ? query.where("next_attempt_at", "is", null) : query.where("next_attempt_at", "=", expected.nextAttemptAt);
      const result = await query.executeTakeFirst();
      return Number(result.numUpdatedRows) === 1;
    },
    async recordAttempt(id, fields) {
      await db.updateTable(deliveries).set({ state: fields.state, attempts: fields.attempts, last_status: fields.lastStatus,
        last_error: fields.lastError, last_attempt_at: fields.lastAttemptAt, next_attempt_at: fields.nextAttemptAt }).where("id", "=", id).execute();
    },
    async retrying(workspace, event) {
      const rows = await db.selectFrom(deliveries).select(["destination", "subject", "next_attempt_at"])
        .where("workspace", "=", workspace).where("event", "=", event).where("state", "=", "retrying")
        .orderBy("next_attempt_at").orderBy("id").execute();
      return rows.map((row) => ({ destination: row.destination, subject: row.subject, nextAttemptAt: epoch(row.next_attempt_at) }));
    },
    async drop(workspace, destination, event, subject, reason) {
      await db.updateTable(deliveries).set({ state: "failed", last_error: reason, next_attempt_at: null })
        .where("workspace", "=", workspace).where("destination", "=", destination).where("event", "=", event)
        .where("subject", "=", subject).where("state", "=", "retrying").execute();
    },

    async route(workspace, automationId) {
      const row = await db.selectFrom(routes).selectAll().where("workspace", "=", workspace).where("automation_id", "=", automationId).executeTakeFirst();
      return row ? { destination: row.destination, proposed: row.proposed, proposedBy: row.proposed_by } : null;
    },
    async proposeRoute(workspace, automationId, proposed, proposedBy) {
      const update = () => db.updateTable(routes).set({ proposed, proposed_by: proposedBy })
        .where("workspace", "=", workspace).where("automation_id", "=", automationId).executeTakeFirst();
      if (Number((await update()).numUpdatedRows) === 1) return;
      try {
        await db.insertInto(routes).values({ workspace, automation_id: automationId, destination: null, proposed, proposed_by: proposedBy }).execute();
      } catch (error) {
        if (!isUniqueViolation(error)) throw error;
        await update();
      }
    },
    async approveRoute(workspace, automationId) {
      const row = await db.selectFrom(routes).select(["proposed"]).where("workspace", "=", workspace).where("automation_id", "=", automationId)
        .executeTakeFirst();
      if (!row || row.proposed === null) return;
      // Only the proposal just read is applied, so a newer proposal made meanwhile stays pending.
      await db.updateTable(routes).set({ destination: row.proposed === "" ? null : row.proposed, proposed: null, proposed_by: null })
        .where("workspace", "=", workspace).where("automation_id", "=", automationId).where("proposed", "=", row.proposed).execute();
    },
  };
}
