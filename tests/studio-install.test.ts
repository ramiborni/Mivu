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
