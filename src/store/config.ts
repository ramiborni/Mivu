import { isAbsolute, join, resolve } from "node:path";
import { ToolError } from "../http-tool";

/** The databases Mivu can keep its data in. MariaDB uses the MySQL adapter. */
export type StoreKind = "sqlite" | "postgres" | "mysql" | "mssql" | "mongodb";

type ServerKind = Exclude<StoreKind, "sqlite">;
/** One variant per database, so code can narrow on `kind`. */
export type StoreConfig =
  | { kind: "sqlite"; file: string; key: string }
  | { [K in ServerKind]: { kind: K; url: string; key: string } }[ServerKind];

/** Mivu's tables and collections all start with this, so they never collide with the host app's own. */
export const tablePrefix = "mivu_";

const schemes: Record<string, ServerKind> = {
  "postgres:": "postgres", "postgresql:": "postgres",
  "mysql:": "mysql", "mariadb:": "mysql",
  "sqlserver:": "mssql", "mssql:": "mssql",
  "mongodb:": "mongodb", "mongodb+srv:": "mongodb",
};

/**
 * Where the project's data lives, from `MIVU_DATABASE_URL`. Without it, a SQLite file in the project's `.mivu` folder.
 * A SQLite URL is `sqlite:<path>` (relative to the project) or `sqlite:///<absolute path>`; `sqlite::memory:` is refused,
 * since every operation opens its own connection. The `key` identifies the database for connection reuse.
 */
export function storeConfig(root: string, value = process.env.MIVU_DATABASE_URL): StoreConfig {
  const given = value?.trim();
  if (!given) {
    const file = resolve(root, ".mivu", "mivu.sqlite");
    return { kind: "sqlite", file, key: "sqlite:" + file };
  }
  if (given.startsWith("sqlite:")) {
    const rest = given.slice("sqlite:".length);
    const path = rest.startsWith("///") ? rest.slice(2) : rest.startsWith("//") ? rest.slice(2) : rest;
    if (!path || path === ":memory:") {
      throw new ToolError("invalid_database_url", "Give SQLite a file path, such as sqlite:.mivu/mivu.sqlite.");
    }
    const file = isAbsolute(path) ? path : join(resolve(root), path);
    return { kind: "sqlite", file, key: "sqlite:" + file };
  }
  let url: URL;
  try { url = new URL(given); }
  catch { throw new ToolError("invalid_database_url", "Set MIVU_DATABASE_URL to a sqlite:, postgres://, mysql://, mariadb://, sqlserver:// or mongodb:// URL."); }
  const kind = schemes[url.protocol];
  if (!kind) {
    throw new ToolError("invalid_database_url", "Set MIVU_DATABASE_URL to a sqlite:, postgres://, mysql://, mariadb://, sqlserver:// or mongodb:// URL.");
  }
  return { kind, url: given, key: given } as StoreConfig;
}

/** The URL without its password, for messages and logs. */
export function describeStore(config: StoreConfig) {
  if (config.kind === "sqlite") return "sqlite:" + config.file;
  try {
    const url = new URL(config.url);
    if (url.password) url.password = "***";
    return url.href;
  } catch {
    return config.kind;
  }
}
