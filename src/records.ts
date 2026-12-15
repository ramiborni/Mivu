import { ToolError } from "./http-tool";
import { withStore } from "./store";
import type { DocumentRecord, DocumentRepository, DocumentWrite } from "./store/types";

/**
 * The areas kept as documents in the store, by collection name. Each area's module owns the shape of its records;
 * this list is the one place that names them, so a workspace's data can be found (and erased) area by area.
 */
export const collections = {
  runs: "runs",
  corrections: "corrections",
  settings: "workspace_settings",
  facts: "facts",
  drafts: "skill_drafts",
  variations: "correction_variations",
  reads: "correction_reads",
  draftingJobs: "drafting_jobs",
  learning: "skill_learning",
  heldOut: "held_out_cases",
  proposals: "skill_proposals",
  replays: "skill_replays",
  deployments: "skill_deployments",
  guards: "guards",
  events: "exported_events",
} as const;

/** How often a read-modify-write retries after losing a race before giving up. */
const attempts = 25;

export const useDocuments = <T>(root: string, work: (documents: DocumentRepository) => Promise<T>) =>
  withStore(root, ({ documents }) => work(documents));

/** Typed access to one collection's records. Listings are newest first (by when each record was first stored). */
export function records<T>(root: string, collection: string) {
  const use = <R>(work: (documents: DocumentRepository) => Promise<R>) => useDocuments(root, work);
  return {
    get: async (workspace: string, id: string): Promise<T | null> => (await use((d) => d.get<T>(collection, workspace, id)))?.record ?? null,
    /** The stored record with its version and cursor. */
    entry: (workspace: string, id: string): Promise<DocumentRecord<T> | null> => use((d) => d.get<T>(collection, workspace, id)),
    list: async (workspace: string): Promise<T[]> => (await use((d) => d.list<T>(collection, workspace))).map(({ record }) => record),
    /** One page, newest first, continuing after `after` (a cursor from an earlier page). */
    page: (workspace: string, page: { after?: string; limit?: number }) => use((d) => d.list<T>(collection, workspace, page)),
    workspaces: () => use((d) => d.workspaces(collection)),
    insert: (workspace: string, id: string, record: T) => use((d) => d.insert(collection, workspace, id, record)),
    put: (workspace: string, id: string, record: T) => use((d) => d.put(collection, workspace, id, record)),
    remove: (workspace: string, id: string) => use((d) => d.remove(collection, workspace, id)),
    /**
     * Replaces a record with `edit(current)`, retrying if another writer changed it meanwhile; `edit` may throw to
     * refuse. Returns the new record, or null when there is none.
     */
    async change(workspace: string, id: string, edit: (current: T) => T): Promise<T | null> {
      for (let attempt = 0; attempt < attempts; attempt++) {
        const current = await use((d) => d.get<T>(collection, workspace, id));
        if (!current) return null;
        const next = edit(current.record);
        if (await use((d) => d.update(collection, workspace, id, current.version, next))) return next;
      }
      throw new ToolError("store_conflict", "The record kept changing; try again.");
    },
    /** Like `change`, but also creates the record: `edit` gets null when there is none yet. Returns the stored record. */
    async merge(workspace: string, id: string, edit: (current: T | null) => T): Promise<T> {
      for (let attempt = 0; attempt < attempts; attempt++) {
        const current = await use((d) => d.get<T>(collection, workspace, id));
        const next = edit(current?.record ?? null);
        const stored = current ? await use((d) => d.update(collection, workspace, id, current.version, next))
          : await use((d) => d.insert(collection, workspace, id, next));
        if (stored) return next;
      }
      throw new ToolError("store_conflict", "The record kept changing; try again.");
    },
  };
}

/**
 * Runs `plan` as if alone in the workspace's `area`: it reads what it needs and returns the writes to make and a result.
 * The writes are applied in one batch together with a compare-and-set on the area's guard, so two plans for the same
 * area never interleave; a plan that lost the race is planned again from fresh reads. `plan` may throw to refuse.
 */
export async function serialized<T>(root: string, workspace: string, area: string,
  plan: (documents: DocumentRepository) => Promise<{ writes: DocumentWrite[]; result: T }>): Promise<T> {
  for (let attempt = 0; attempt < attempts; attempt++) {
    const done = await useDocuments(root, async (documents) => {
      const guard = await documents.get<{ area: string }>(collections.guards, workspace, area);
      const { writes, result } = await plan(documents);
      const key = { collection: collections.guards, workspace, id: area };
      const fence: DocumentWrite = guard ? { ...key, op: "update", version: guard.version, record: { area } } : { ...key, op: "insert", record: { area } };
      return await documents.write([fence, ...writes]) ? { result } : null;
    });
    if (done) return done.result;
  }
  throw new ToolError("store_conflict", "The workspace kept changing; try again.");
}
