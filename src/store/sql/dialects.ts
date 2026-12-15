import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { CompiledQuery, Kysely, MssqlDialect, MysqlDialect, PostgresDialect, SqliteAdapter, SqliteDialect, SqliteDriver, type DatabaseConnection, type Dialect } from "kysely";
import { ToolError } from "../../http-tool";
import type { StoreConfig } from "../config";

export type SqlKind = "sqlite" | "postgres" | "mysql" | "mssql";
type SqlConfig = Extract<StoreConfig, { kind: SqlKind }>;

/**
 * SQLite through Bun's built-in driver, shaped as the database Kysely's SQLite dialect expects. Node support (for
 * library mode) plugs in here with `node:sqlite`.
 */
async function sqliteDatabase(file: string) {
  if (!process.versions.bun) {
    throw new ToolError("unsupported_runtime", "SQLite currently needs Bun; on Node, set MIVU_DATABASE_URL to another database.");
  }
  const { Database } = await import("bun:sqlite");
  mkdirSync(dirname(file), { recursive: true });
  const db = new Database(file, { create: true });
  db.run("PRAGMA busy_timeout = 5000");
  db.run("PRAGMA journal_mode = WAL");
  return {
    close: () => db.close(),
    prepare(sql: string) {
      const statement = db.prepare(sql);
      return {
        reader: statement.columnNames.length > 0,
        all: (parameters: readonly unknown[]) => statement.all(...(parameters as never[])) as unknown[],
        run: (parameters: readonly unknown[]) => statement.run(...(parameters as never[])),
        iterate: (parameters: readonly unknown[]) => statement.iterate(...(parameters as never[])) as IterableIterator<unknown>,
      };
    },
  };
}

/**
 * SQLite transactions take the write lock when they begin (`BEGIN IMMEDIATE`), not at their first write. Otherwise two
 * processes can both read "nothing applied yet" and then both write: Kysely's migration lock is a no-op on SQLite, so
 * this is what makes concurrent starts safe, and it is what Mivu's own claims have always used. Kysely also says SQLite
 * cannot change its schema inside a transaction, which is not so; saying it can makes migrations run in one.
 */
class ImmediateSqliteDialect extends SqliteDialect {
  constructor(private readonly options: ConstructorParameters<typeof SqliteDialect>[0]) { super(options); }
  override createDriver() {
    return new (class extends SqliteDriver {
      override async beginTransaction(connection: DatabaseConnection) {
        await connection.executeQuery(CompiledQuery.raw("begin immediate"));
      }
    })(this.options);
  }
  override createAdapter() {
    return new (class extends SqliteAdapter {
      override get supportsTransactionalDdl() { return true; }
    })();
  }
}

async function postgresDialect(url: string): Promise<Dialect> {
  const pg = await import("pg");
  const { Pool, types } = pg.default ?? pg;
  // Epoch milliseconds are BIGINT columns: read them as numbers, not strings (they stay far below 2^53).
  const parsers = { getTypeParser: (oid: number, format?: "text" | "binary") =>
    oid === types.builtins.INT8 ? Number : types.getTypeParser(oid, format as "text") };
  return new PostgresDialect({ pool: new Pool({ connectionString: url, max: 10, types: parsers }) });
}

/**
 * MySQL or MariaDB, from `mysql://` or `mariadb://user:password@host:port/database`. Add `?ssl=true` for TLS with a
 * verified certificate (MySQL 8's default password method needs TLS), or `?ssl=skip-verify` for a self-signed one.
 */
async function mysqlDialect(url: string): Promise<Dialect> {
  const { createPool } = await import("mysql2");
  const parsed = new URL(url.replace(/^mariadb:/, "mysql:"));
  const ssl = parsed.searchParams.get("ssl");
  return new MysqlDialect({
    pool: createPool({
      host: parsed.hostname, port: Number(parsed.port || 3306), user: decodeURIComponent(parsed.username),
      password: decodeURIComponent(parsed.password), database: parsed.pathname.replace(/^\//, ""),
      connectionLimit: 10, supportBigNumbers: true, bigNumberStrings: false, charset: "utf8mb4_unicode_ci",
      ...(ssl === "true" ? { ssl: {} } : ssl === "skip-verify" ? { ssl: { rejectUnauthorized: false } } : {}),
    }),
  });
}

/**
 * SQL Server, from `sqlserver://user:password@host:port/database`. Add `?encrypt=false` for a local server without TLS,
 * and `?trustServerCertificate=true` for a self-signed certificate.
 */
async function mssqlDialect(url: string): Promise<Dialect> {
  const tedious = await import("tedious");
  const tarn = await import("tarn");
  const parsed = new URL(url);
  const flag = (name: string, fallback: boolean) => parsed.searchParams.has(name) ? parsed.searchParams.get(name) === "true" : fallback;
  return new MssqlDialect({
    tarn: { ...(tarn.default ?? tarn), options: { min: 0, max: 10 } },
    tedious: {
      ...(tedious.default ?? tedious),
      connectionFactory: () => new (tedious.default ?? tedious).Connection({
        server: parsed.hostname,
        authentication: { type: "default", options: { userName: decodeURIComponent(parsed.username), password: decodeURIComponent(parsed.password) } },
        options: { port: Number(parsed.port || 1433), database: parsed.pathname.replace(/^\//, "") || undefined,
          encrypt: flag("encrypt", true), trustServerCertificate: flag("trustServerCertificate", false) },
      }),
    },
  });
}

/** A Kysely instance for the configured SQL database. Drivers load only when their database is used. */
export async function openKysely<DB>(config: SqlConfig): Promise<Kysely<DB>> {
  const dialect = config.kind === "sqlite" ? new ImmediateSqliteDialect({ database: () => sqliteDatabase(config.file) })
    : config.kind === "postgres" ? await postgresDialect(config.url)
    : config.kind === "mysql" ? await mysqlDialect(config.url)
    : await mssqlDialect(config.url);
  return new Kysely<DB>({ dialect });
}

/** True when a write failed only because a row with the same unique key already exists. */
export function isUniqueViolation(error: unknown) {
  const value = error as { code?: unknown; errno?: unknown; number?: unknown; message?: unknown } | null;
  if (!value || typeof value !== "object") return false;
  if (value.code === "23505" || value.code === "ER_DUP_ENTRY" || value.errno === 1062) return true;
  if (value.number === 2627 || value.number === 2601) return true;
  return typeof value.code === "string" && /^SQLITE_CONSTRAINT_(PRIMARYKEY|UNIQUE)$/.test(value.code)
    || (typeof value.message === "string" && /UNIQUE constraint failed/.test(value.message));
}
