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
  };
}

/**
 * Brings the database up to date. Safe when several processes start at once: Kysely's migrator takes a lock (an
 * advisory or application lock on Postgres, MySQL and SQL Server; the write lock on SQLite) before applying anything.
 */
export async function migrateSql(db: Kysely<unknown>, kind: SqlKind) {
  const migrator = new Migrator({
    db, provider: { getMigrations: async () => migrations(kind) },
    migrationTableName: t("migrations"), migrationLockTableName: t("migrations_lock"),
  });
  const { error, results } = await migrator.migrateToLatest();
  if (error) {
    const failed = results?.find((result) => result.status === "Error")?.migrationName;
    throw new ToolError("store_migration_failed", "Unable to update the database" + (failed ? " (" + failed + ")" : "") + ": "
      + (error instanceof Error ? error.message : String(error)));
  }
}

/** The names of the migrations this version of Mivu applies, in order. */
export const sqlMigrationNames = () => Object.keys(migrations("sqlite"));
