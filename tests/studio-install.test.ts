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
    const [exited, stderr] = await Promise.all([run.exited, new Response(run.stderr).text()]);
    expect(exited).toBe(1);
    expect(stderr).toContain("bun install");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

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
    const decoder = new TextDecoder();
    const deadline = Date.now() + 30_000;
    let stderr = "";
    try {
      while (!stderr.includes("MIVU_TEST_UNSET_CAROL") && Date.now() < deadline) {
        const chunk = await Promise.race([reader.read(), Bun.sleep(deadline - Date.now()).then(() => null)]);
        if (!chunk || chunk.done) break;
        stderr += decoder.decode(chunk.value, { stream: true });
      }
    } finally {
      run.kill();
      await run.exited;
    }
    expect(stderr).toContain("MIVU_TEST_UNSET_CAROL");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);

test("mivu studio says the port is in use and suggests --port when it cannot listen", async () => {
  const root = mkdtempSync(join(tmpdir(), "mivu-studio-busy-"));
  const busy = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("busy") });
  try {
    const run = Bun.spawn(["bun", "src/cli.ts", "studio", "--root", root, "--port", String(busy.port)],
      { cwd: repo, stdout: "pipe", stderr: "pipe" });
    const [exited, stderr] = await Promise.all([run.exited, new Response(run.stderr).text()]);
    expect(exited).toBe(1);
    expect(JSON.parse(stderr.trim().split("\n").at(-1)!)).toMatchObject({ error: "port_in_use",
      message: `Port ${busy.port} is already in use. Start Studio on another port with --port <port>.` });
  } finally {
    busy.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);
