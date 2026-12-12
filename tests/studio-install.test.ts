import { expect, test } from "bun:test";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const repo = resolve(import.meta.dir, "..");

test("mivu studio refuses to start in a checkout without bun install, and says so", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mivu-noinstall-"));
  try {
    for (const part of ["src", "studio", "package.json", "tsconfig.json"]) cpSync(join(repo, part), join(dir, part), { recursive: true });
    const run = Bun.spawn(["bun", "src/cli.ts", "studio", "--root", dir, "--port", "0"], { cwd: dir, stdout: "pipe", stderr: "pipe" });
    const exited = await Promise.race([run.exited, Bun.sleep(10_000).then(() => "running" as const)]);
    if (exited === "running") run.kill();
    const stderr = await new Response(run.stderr).text();
    expect(exited).toBe(1);
    expect(stderr).toContain("bun install");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 20_000);

test("mivu studio warns when no workspace member's credential variable is set in its environment", async () => {
  const root = mkdtempSync(join(tmpdir(), "mivu-studio-env-"));
  try {
    await Bun.write(join(root, ".mivu/skill-policy.json"), JSON.stringify({ schemaVersion: 1, workspaces: {
      acme: [{ id: "carol", role: "reviewer", tokenEnv: "MIVU_TEST_UNSET_CAROL" }],
    } }));
    const env = { ...process.env };
    delete env.MIVU_TEST_UNSET_CAROL;
    const run = Bun.spawn(["bun", "src/cli.ts", "studio", "--root", root, "--port", "0"], { cwd: repo, env, stdout: "pipe", stderr: "pipe" });
    const reader = run.stderr.getReader();
    const first = await Promise.race([reader.read().then((r) => new TextDecoder().decode(r.value)), Bun.sleep(8_000).then(() => "")]);
    run.kill();
    await run.exited;
    expect(first).toContain("MIVU_TEST_UNSET_CAROL");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 20_000);
