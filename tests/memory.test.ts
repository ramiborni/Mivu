import { expect, test } from "bun:test";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { project } from "./runtime-harness";

type Cli = (args: string[], as?: "dev" | "dev2" | "lead", extra?: Record<string, string>) => Promise<{ exit: number; out: any; err: any }>;

/** A workspace with two members and a reviewer, and the `mivu` CLI acting as one of them. */
async function withWorkspace(run: (cli: Cli) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "mivu-memory-"));
  try {
    await mkdir(join(root, ".mivu"));
    await Bun.write(join(root, ".mivu", "skill-policy.json"), JSON.stringify({ schemaVersion: 1, workspaces: { "team-a": [
      { id: "lena", role: "contributor", tokenEnv: "TEST_MEM_LENA" },
      { id: "omar", role: "contributor", tokenEnv: "TEST_MEM_OMAR" },
      { id: "lead-a", role: "reviewer", tokenEnv: "TEST_MEM_LEAD" },
    ] } }));
    const tokens = { dev: "mem-lena", dev2: "mem-omar", lead: "mem-lead" };
    const env = { ...Bun.env, TEST_MEM_LENA: tokens.dev, TEST_MEM_OMAR: tokens.dev2, TEST_MEM_LEAD: tokens.lead };
    const cli: Cli = async (args, as = "lead", extra = {}) => {
      const child = Bun.spawn([process.execPath, "run", "--silent", "mivu", "memory", ...args, "--root", root, "--workspace", "team-a"],
        { cwd: project, env: { ...env, MIVU_SKILLS_TOKEN: tokens[as], ...extra }, stdout: "pipe", stderr: "pipe" });
      const [exit, out, err] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
      const parse = (text: string) => { try { return JSON.parse(text); } catch { return text; } };
      return { exit, out: parse(out), err: parse(err) };
    };
    await run(cli);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("users confirm their own facts, reviewers confirm workspace facts, and members never see each other's", async () => {
  await withWorkspace(async (cli) => {
    const mine = await cli(["add", "I want triage summaries under 100 words", "--scope", "user"], "dev");
    expect(mine.exit).toBe(0);
    expect(mine.out).toMatchObject({ scope: "user", userId: "lena", state: "confirmed", source: { kind: "person" }, createdBy: "lena" });

    // A member proposes a workspace fact; it waits for a reviewer.
    const stale = await cli(["add", "Stale means 30 days without activity", "--scope", "workspace"], "dev");
    expect(stale.out).toMatchObject({ scope: "workspace", userId: null, state: "proposed" });
    expect((await cli(["confirm", stale.out.id], "dev2")).err.error).toBe("fact_denied");
    expect((await cli(["confirm", stale.out.id])).out).toMatchObject({ state: "confirmed" });

    // A reviewer's fact about a user waits for that user, and only that user decides.
    const aboutOmar = await cli(["add", "Omar is on leave until March", "--scope", "user", "--user", "omar"]);
    expect(aboutOmar.out).toMatchObject({ userId: "omar", state: "proposed", createdBy: "lead-a" });
    expect((await cli(["confirm", aboutOmar.out.id])).err.error).toBe("fact_denied");
    expect((await cli(["reject", aboutOmar.out.id], "dev2")).out).toMatchObject({ state: "rejected" });
    expect((await cli(["add", "Lena likes tables", "--scope", "user", "--user", "lena"], "dev2")).err.error).toBe("fact_denied");

    // Visibility: Omar sees the workspace fact but not Lena's; the reviewer sees both.
    const omarSees = (await cli(["list"], "dev2")).out.map((fact: any) => fact.id);
    expect(omarSees).toEqual([stale.out.id]);
    expect((await cli(["history", mine.out.id], "dev2")).err.error).toBe("fact_not_found");
    expect((await cli(["list"])).out.map((fact: any) => fact.id).sort()).toEqual([mine.out.id, stale.out.id].sort());
    expect((await cli(["list", "--state", "all", "--user", "omar"])).out).toMatchObject([{ id: aboutOmar.out.id, state: "rejected" }]);
  });
}, 60_000);

test("edits keep history, a reviewer's edit of a user's fact goes back to that user, and removal keeps the record", async () => {
  await withWorkspace(async (cli) => {
    const fact = (await cli(["add", "Stale means 30 days", "--scope", "workspace"])).out;
    expect(fact.state).toBe("confirmed");
    expect((await cli(["edit", fact.id, "Stale means 45 days"], "dev")).err.error).toBe("fact_denied");
    const edited = await cli(["edit", fact.id, "Stale means 45 days without activity"]);
    expect(edited.out).toMatchObject({ text: "Stale means 45 days without activity", state: "confirmed" });

    // Lena edits her own fact; it stays confirmed. She removes it; it is gone from the list but its history stays.
    const own = (await cli(["add", "Short summaries", "--scope", "user"], "dev")).out;
    await cli(["edit", own.id, "Very short summaries"], "dev");
    expect((await cli(["remove", own.id], "dev")).out).toMatchObject({ state: "removed" });
    expect((await cli(["list"], "dev")).out.map((item: any) => item.id)).not.toContain(own.id);
    const history = (await cli(["history", own.id], "dev")).out;
    expect(history.history.map((event: any) => event.event)).toEqual(["added", "confirmed", "edited", "removed"]);
    expect(history.history.every((event: any) => event.actor === "lena" && typeof event.at === "string")).toBe(true);
    expect((await cli(["remove", fact.id], "dev")).err.error).toBe("fact_denied");

    // A reviewer may edit Omar's fact, but cannot confirm it for him: it waits for Omar again.
    const omars = (await cli(["add", "Omar reads Arabic", "--scope", "user"], "dev2")).out;
    expect((await cli(["edit", omars.id, "Omar reads Arabic and French"])).out).toMatchObject({ state: "proposed" });
    expect((await cli(["confirm", omars.id], "dev2")).out).toMatchObject({ state: "confirmed", text: "Omar reads Arabic and French" });
  });
}, 60_000);

test("facts are one line of at most 280 characters and duplicates are refused", async () => {
  await withWorkspace(async (cli) => {
    expect((await cli(["add", "x".repeat(281), "--scope", "user"], "dev")).err.error).toBe("invalid_fact");
    expect((await cli(["add", "two\nlines", "--scope", "user"], "dev")).err.error).toBe("invalid_fact");
    expect((await cli(["add", "   ", "--scope", "user"], "dev")).err.error).toBe("invalid_fact");
    expect((await cli(["add", "x".repeat(280), "--scope", "user"], "dev")).exit).toBe(0);
    await cli(["add", "Prefers tables", "--scope", "user"], "dev");
    expect((await cli(["add", "  prefers TABLES ", "--scope", "user"], "dev")).err.error).toBe("fact_duplicate");
    // The same text about another user, or for the workspace, is a different fact.
    expect((await cli(["add", "Prefers tables", "--scope", "user"], "dev2")).exit).toBe(0);
    expect((await cli(["add", "--scope", "user"], "dev")).err.error).toBe("invalid_command");
    expect((await cli(["add", "x", "--scope", "team"], "dev")).err.error).toBe("invalid_command");
  });
}, 60_000);

test("limits refuse instead of evicting, and the deploying developer can change them", async () => {
  await withWorkspace(async (cli) => {
    const limits = { MIVU_MEMORY_MAX_USER_FACTS: "2", MIVU_MEMORY_MAX_WORKSPACE_FACTS: "1", MIVU_MEMORY_MAX_PROPOSED: "1" };
    expect((await cli(["add", "one", "--scope", "user"], "dev", limits)).exit).toBe(0);
    expect((await cli(["add", "two", "--scope", "user"], "dev", limits)).exit).toBe(0);
    expect((await cli(["add", "three", "--scope", "user"], "dev", limits)).err.error).toBe("memory_limit_reached");
    // Omar has his own allowance.
    expect((await cli(["add", "one", "--scope", "user"], "dev2", limits)).exit).toBe(0);
    expect((await cli(["add", "ws one", "--scope", "workspace"], "lead", limits)).exit).toBe(0);
    expect((await cli(["add", "ws two", "--scope", "workspace"], "lead", limits)).err.error).toBe("memory_limit_reached");
    const proposed = await cli(["add", "ws proposal", "--scope", "workspace"], "dev", limits);
    expect(proposed.out.state).toBe("proposed");
    expect((await cli(["add", "another proposal", "--scope", "workspace"], "dev2", limits)).err.error).toBe("memory_limit_reached");
    // Confirming past the limit is refused too; nothing was evicted.
    expect((await cli(["confirm", proposed.out.id], "lead", limits)).err.error).toBe("memory_limit_reached");
    expect((await cli(["list", "--user", "lena"], "dev", limits)).out).toHaveLength(2);
    // Without the overrides the defaults apply.
    expect((await cli(["add", "three", "--scope", "user"], "dev")).exit).toBe(0);
    expect((await cli(["add", "x", "--scope", "user"], "dev", { MIVU_MEMORY_MAX_USER_FACTS: "lots" })).err.error).toBe("invalid_memory_limit");
  });
}, 60_000);

test("erasing a user's facts deletes them and their history; only the user or a reviewer may", async () => {
  await withWorkspace(async (cli) => {
    const a = (await cli(["add", "Lena fact one", "--scope", "user"], "dev")).out;
    const b = (await cli(["add", "Lena fact two", "--scope", "user"], "dev")).out;
    await cli(["remove", b.id], "dev");
    const omar = (await cli(["add", "Omar fact", "--scope", "user"], "dev2")).out;
    const shared = (await cli(["add", "Workspace fact", "--scope", "workspace"])).out;
    expect((await cli(["remove", "--user", "lena", "--all"], "dev2")).err.error).toBe("fact_denied");
    const erased = await cli(["remove", "--user", "lena", "--all"]);
    expect(erased.out).toEqual({ userId: "lena", erased: expect.arrayContaining([a.id, b.id]) });
    expect(erased.out.erased).toHaveLength(2);
    expect((await cli(["history", a.id])).err.error).toBe("fact_not_found");
    expect((await cli(["list", "--state", "all"])).out.map((fact: any) => fact.id).sort()).toEqual([omar.id, shared.id].sort());
    expect((await cli(["remove", "--user", "omar", "--all"], "dev2")).out.erased).toEqual([omar.id]);
  });
}, 60_000);
