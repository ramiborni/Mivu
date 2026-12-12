import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const projectRoot = join(import.meta.dir, "..");
const firstPath = "/repos/{owner}";
const updatedPath = "/projects/{owner}";

function contract(path: string | null) {
  return {
    swagger: "2.0",
    basePath: "/api/v1",
    securityDefinitions: { HeaderToken: { type: "apiKey", in: "header", name: "Authorization" } },
    security: [{ HeaderToken: [] }],
    paths: path ? {
      [path]: { get: {
        operationId: "repoGet",
        parameters: [{ name: "owner", in: "path", type: "string", required: true }],
      }, patch: { operationId: "repoEdit", parameters: [{ name: "owner", in: "path", type: "string", required: true }] } },
    } : {},
  };
}

async function cli(root: string, ...args: string[]) {
  const child = Bun.spawn([process.execPath, "run", "--silent", "mivu", "init", "--root", root, ...args], {
    cwd: projectRoot, stdout: "pipe", stderr: "pipe",
  });
  const [exit, stdout, stderr] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
  return { exit, stdout, stderr };
}

async function withRegistered(run: (root: string, source: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "mivu-sync-"));
  const source = join(root, "swagger.json");
  try {
    await Bun.write(source, JSON.stringify(contract(firstPath)));
    const draft = await cli(root, "--openapi", source, "--map-bearer", "repoGet=HeaderToken", "--json");
    expect(draft.exit).toBe(0);
    const file = join(root, "onboard.json");
    await Bun.write(file, draft.stdout);
    expect((await cli(root, "--apply", file, "--allow", "repoGet")).exit).toBe(0);
    await run(root, source);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function preview(root: string, source: string, file = "sync.json", ...args: string[]) {
  const result = await cli(root, "--sync", source, "--json", ...args);
  expect(result.exit).toBe(0);
  const draft = join(root, file);
  await Bun.write(draft, result.stdout);
  const parsed = JSON.parse(result.stdout);
  return { draft, changes: parsed.changes, omitted: parsed.omittedIneligible };
}

function apply(root: string, draft: string, action: string) {
  return cli(root, "--apply-sync", draft, "--allow", "repoGet", "--action", action);
}

test("reviews, applies, and removes an approved Swagger route with its original auth mapping", async () => {
  await withRegistered(async (root, source) => {
    const registry = join(root, ".mivu", "bindings.json");
    const initial = await Bun.file(registry).text();
    const first = await preview(root, source);
    expect(first.changes).toEqual([expect.objectContaining({ operationId: "repoGet", status: "unchanged" })]);
    expect(first.omitted).toBe(1);
    expect(await Bun.file(registry).text()).toBe(initial);

    await Bun.write(source, JSON.stringify(contract(updatedPath)));
    const update = await preview(root, source);
    expect(update.changes).toEqual([expect.objectContaining({
      operationId: "repoGet", status: "update", differences: ["route"],
      next: expect.objectContaining({
        path: "/api/v1/projects/{owner}", authentication: expect.objectContaining({ mappedBearer: "HeaderToken" }),
      }),
    })]);
    expect(await Bun.file(registry).text()).toBe(initial);
    expect((await apply(root, update.draft, "remove")).exit).toBe(1);
    const applied = await apply(root, update.draft, "update");
    expect(applied.exit).toBe(0);
    expect(JSON.parse(applied.stdout)).toEqual({ operationId: "repoGet", status: "updated" });
    expect((await Bun.file(registry).json()).tools.repoGet.path).toBe("/api/v1/projects/{owner}");
    expect((await preview(root, source)).changes[0].status).toBe("unchanged");

    await Bun.write(source, JSON.stringify(contract(null)));
    const removal = await preview(root, source);
    expect(removal.changes[0]).toMatchObject({ operationId: "repoGet", status: "remove", next: null });
    expect((await apply(root, removal.draft, "remove")).exit).toBe(0);
    expect((await Bun.file(registry).json()).tools).toEqual({});
  });
}, 20_000);

test("rejects a stale sync preview after a newer approval", async () => {
  await withRegistered(async (root, source) => {
    const registry = join(root, ".mivu", "bindings.json");
    await Bun.write(source, JSON.stringify(contract(updatedPath)));
    const older = await preview(root, source, "older.json");
    const newer = await preview(root, source, "newer.json");
    expect((await apply(root, newer.draft, "update")).exit).toBe(0);
    const approved = await Bun.file(registry).text();

    const stale = await apply(root, older.draft, "update");
    expect(stale.exit).toBe(1);
    expect(JSON.parse(stale.stderr).error).toBe("stale_sync");
    expect(await Bun.file(registry).text()).toBe(approved);

    await Bun.write(source, JSON.stringify(contract(firstPath)));
    const beforeEdit = await preview(root, source, "before-edit.json");
    await Bun.write(source, JSON.stringify(contract(null)));
    const staleSource = await apply(root, beforeEdit.draft, "update");
    expect(staleSource.exit).toBe(1);
    expect(JSON.parse(staleSource.stderr).error).toBe("stale_sync");
    expect(await Bun.file(registry).text()).toBe(approved);
  });
}, 20_000);
