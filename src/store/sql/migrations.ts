import { sql, type Kysely } from "kysely";
import { Migrator, type Migration } from "kysely/migration";
import { ToolError } from "../../http-tool";
import { tablePrefix } from "../config";
import type { SqlKind } from "./dialects";

/** Column types that differ between databases. Everything else uses types all four share. */
export function columnTypes(kind: SqlKind) {
  return {
    /** Unbounded text, such as a JSON record. */
    text: sql.raw(kind === "mysql" ? "longtext" : kind === "mssql" ? "nvarchar(max)" : "text"),
    /** Epoch milliseconds. */
    epoch: sql.raw("bigint"),
    /**
     * Bounded text, compared exactly. MySQL and SQL Server compare text case-insensitively by default, which would let
     * workspace "Acme" read workspace "acme"; a binary collation keeps every comparison exact on all four databases.
     */
    str: (length: number) => sql.raw(`varchar(${length})` + (kind === "mysql" ? " collate utf8mb4_bin"
      : kind === "mssql" ? " collate Latin1_General_100_BIN2" : "")),
  };
}

const t = (name: string) => tablePrefix + name;

/**
 * Every schema change, in order. Never edit a migration that has shipped: add the next one. Names sort in order.
 * Tables use snake_case; repositories map rows to the camelCase records the rest of Mivu uses.
 */
function migrations(kind: SqlKind): Record<string, Migration> {
  const types = columnTypes(kind);
  return {
    "0001_destinations": {
      async up(db: Kysely<unknown>) {
        await db.schema.createTable(t("webhook_destinations"))
          .addColumn("workspace", types.str(64), (c) => c.notNull())
          .addColumn("name", types.str(64), (c) => c.notNull())
          .addColumn("url", types.str(2048), (c) => c.notNull())
          .addColumn("events", types.str(512), (c) => c.notNull())
          .addColumn("allow_private", "integer", (c) => c.notNull())
          .addColumn("secret", types.str(128), (c) => c.notNull())
          .addColumn("previous_secret", types.str(128))
          .addColumn("previous_secret_expires_at", types.epoch)
          .addColumn("created_by", types.str(64), (c) => c.notNull())
          .addColumn("created_at", types.str(32), (c) => c.notNull())
          .addPrimaryKeyConstraint(t("webhook_destinations_pk"), ["workspace", "name"])
          .execute();
        // One delivery ID per destination, event and subject, reused on every attempt so receivers can discard repeats.
        await db.schema.createTable(t("webhook_deliveries"))
          .addColumn("id", types.str(64), (c) => c.primaryKey())
          .addColumn("workspace", types.str(64), (c) => c.notNull())
          .addColumn("destination", types.str(64), (c) => c.notNull())
          .addColumn("event", types.str(64), (c) => c.notNull())
          .addColumn("subject", types.str(255), (c) => c.notNull())
          .addColumn("state", types.str(16), (c) => c.notNull())
          .addColumn("attempts", "integer", (c) => c.notNull().defaultTo(0))
          .addColumn("last_status", "integer")
          .addColumn("last_error", types.str(255))
          .addColumn("last_attempt_at", types.str(32))
          .addColumn("next_attempt_at", types.epoch)
          .addUniqueConstraint(t("webhook_deliveries_subject"), ["workspace", "destination", "event", "subject"])
          .execute();
        await db.schema.createIndex(t("webhook_deliveries_retrying")).on(t("webhook_deliveries"))
          .columns(["workspace", "event", "state"]).execute();
        // A schedule's reviewed destination, and a member's proposed change awaiting review.
        await db.schema.createTable(t("schedule_routes"))
          .addColumn("workspace", types.str(64), (c) => c.notNull())
          .addColumn("automation_id", types.str(64), (c) => c.notNull())
          .addColumn("destination", types.str(64))
          .addColumn("proposed", types.str(64))
          .addColumn("proposed_by", types.str(64))
          .addPrimaryKeyConstraint(t("schedule_routes_pk"), ["workspace", "automation_id"])
          .execute();
      },
    },
    "0002_actions_and_automations": {
      async up(db: Kysely<unknown>) {
        // Pending actions. JSON fields are text; the schedule that proposed an action gets its own columns so the
        // waiting count is one query.
        await db.schema.createTable(t("actions"))
          .addColumn("id", types.str(64), (c) => c.primaryKey())
          .addColumn("workspace", types.str(64), (c) => c.notNull())
          .addColumn("run_id", types.str(64), (c) => c.notNull())
          .addColumn("operation", types.str(64), (c) => c.notNull())
          .addColumn("method", types.str(8), (c) => c.notNull())
          .addColumn("path", types.str(2048), (c) => c.notNull())
          .addColumn("path_args", types.text, (c) => c.notNull())
          .addColumn("body", types.text)
          .addColumn("risk", types.str(16), (c) => c.notNull())
          .addColumn("reviewer_required", "integer", (c) => c.notNull())
          .addColumn("requested_by", types.str(64), (c) => c.notNull())
          .addColumn("approval_digest", types.str(128), (c) => c.notNull())
          .addColumn("state", types.str(16), (c) => c.notNull())
          .addColumn("created_at", types.str(32), (c) => c.notNull())
          .addColumn("expires_at", types.str(32), (c) => c.notNull())
          .addColumn("decided_by", types.str(64))
          .addColumn("decided_at", types.str(32))
          .addColumn("note", types.text)
          .addColumn("receipt", types.text)
          .addColumn("reconciliation", types.text)
          .addColumn("duplicate_of", types.text, (c) => c.notNull())
          .addColumn("origin_automation_id", types.str(64))
          .addColumn("origin_job_id", types.str(64))
          .addColumn("sort_key", types.str(48), (c) => c.notNull())
          .execute();
        await db.schema.createIndex(t("actions_state")).on(t("actions")).columns(["workspace", "state"]).execute();
        await db.schema.createIndex(t("actions_request")).on(t("actions")).columns(["workspace", "operation", "method"]).execute();
        await db.schema.createIndex(t("actions_origin")).on(t("actions")).columns(["workspace", "origin_automation_id", "state"]).execute();

        await db.schema.createTable(t("automations"))
          .addColumn("id", types.str(64), (c) => c.primaryKey())
          .addColumn("workspace", types.str(64), (c) => c.notNull())
          .addColumn("owner", types.str(64), (c) => c.notNull())
          .addColumn("question", types.text, (c) => c.notNull())
          .addColumn("every_minutes", "integer", (c) => c.notNull())
          .addColumn("timezone", types.str(16), (c) => c.notNull())
          .addColumn("status", types.str(16), (c) => c.notNull())
          .addColumn("next_due_at", types.epoch)
          .addColumn("paused_reason", types.text)
          .addColumn("paused_at", types.str(32))
          .addColumn("writes", types.text, (c) => c.notNull())
          .addColumn("writes_approved_by", types.str(64))
          .addColumn("writes_approved_at", types.str(32))
          .addColumn("sort_key", types.str(48), (c) => c.notNull())
          .execute();
        await db.schema.createIndex(t("automations_due")).on(t("automations")).columns(["workspace", "status", "next_due_at"]).execute();

        // One job per schedule and due time: the unique key is what makes a claim safe without a transaction.
        await db.schema.createTable(t("automation_jobs"))
          .addColumn("id", types.str(64), (c) => c.primaryKey())
          .addColumn("workspace", types.str(64), (c) => c.notNull())
          .addColumn("automation_id", types.str(64), (c) => c.notNull())
          .addColumn("due_at", types.epoch, (c) => c.notNull())
          .addColumn("state", types.str(32), (c) => c.notNull())
          .addColumn("lease_id", types.str(64), (c) => c.notNull())
          .addColumn("lease_until", types.epoch, (c) => c.notNull())
          .addColumn("run_id", types.str(64))
          .addColumn("notification", types.text)
          .addColumn("decided_by", types.str(64))
          .addColumn("decided_at", types.str(32))
          .addColumn("receipt", types.str(255))
          .addColumn("action_ids", types.text, (c) => c.notNull())
          .addColumn("refusals", types.text, (c) => c.notNull())
          .addColumn("sort_key", types.str(48), (c) => c.notNull())
          .addUniqueConstraint(t("automation_jobs_due"), ["workspace", "automation_id", "due_at"])
          .execute();
        await db.schema.createIndex(t("automation_jobs_state")).on(t("automation_jobs")).columns(["workspace", "state"]).execute();

        // The local fixture destination used by demos and tests when a schedule has no webhook destination.
        await db.schema.createTable(t("fixture_receipts"))
          .addColumn("workspace", types.str(64), (c) => c.notNull())
          .addColumn("job_id", types.str(64), (c) => c.notNull())
          .addColumn("notification", types.text, (c) => c.notNull())
          .addPrimaryKeyConstraint(t("fixture_receipts_pk"), ["workspace", "job_id"])
          .execute();
      },
    },
    "0003_documents": {
      async up(db: Kysely<unknown>) {
        await db.schema.createTable(t("documents"))
          .addColumn("collection", types.str(64), (c) => c.notNull())
          .addColumn("workspace", types.str(64), (c) => c.notNull())
          .addColumn("id", types.str(160), (c) => c.notNull())
          .addColumn("record", types.text, (c) => c.notNull())
          .addColumn("version", "integer", (c) => c.notNull())
          .addColumn("sort_key", types.str(48), (c) => c.notNull())
          .addPrimaryKeyConstraint(t("documents_pk"), ["collection", "workspace", "id"])
          .execute();
        await db.schema.createIndex(t("documents_order")).on(t("documents")).columns(["collection", "workspace", "sort_key"]).execute();
      },
    },
  };
}

/**
 * Brings the database up to date and returns the names of the migrations it applied. Safe when several processes start at once: Kysely's migrator takes a lock (an
 * advisory or application lock on Postgres, MySQL and SQL Server; the write lock on SQLite) before applying anything.
 */
export async function migrateSql(db: Kysely<unknown>, kind: SqlKind, schema?: string): Promise<string[]> {
  const migrator = new Migrator({
    db, provider: { getMigrations: async () => migrations(kind) },
    migrationTableName: t("migrations"), migrationLockTableName: t("migrations_lock"),
    ...(schema ? { migrationTableSchema: schema } : {}),
  });
  const { error, results } = await migrator.migrateToLatest();
  if (error) {
    const failed = results?.find((result) => result.status === "Error")?.migrationName;
    throw new ToolError("store_migration_failed", "Unable to update the database" + (failed ? " (" + failed + ")" : "") + ": "
      + (error instanceof Error ? error.message : String(error)));
  }
  return (results ?? []).filter((result) => result.status === "Success").map((result) => result.migrationName);
}

/** The names of the migrations this version of Mivu applies, in order. */
export const sqlMigrationNames = () => Object.keys(migrations("sqlite"));
