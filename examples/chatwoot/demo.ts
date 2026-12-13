/**
 * Starts a local Chatwoot with Docker Compose, seeds it, and connects Mivu to it. Linux with Docker only.
 *
 *   bun examples/chatwoot/demo.ts                       # start, seed, and keep Chatwoot running
 *   bun examples/chatwoot/demo.ts --check               # seed, verify host authorization through Mivu, then stop
 *   bun examples/chatwoot/demo.ts --until-stdin-closes  # for scripts: stop Chatwoot when standard input closes
 *   bun examples/chatwoot/demo.ts --port 3100
 *
 * The Mivu project lives in .demo/chatwoot under the repository root and is recreated on each run. The compose
 * project and its volumes are removed when the demo stops. Accounts, passwords, and tokens are throwaway values.
 */
import { randomBytes } from "node:crypto";
import { mkdir, rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { configureProject, mivu, parsePlatformToken, platformTokenScript, seedChatwoot } from "./chatwoot";

const repoRoot = resolve(import.meta.dir, "..", "..");
const demo = join(repoRoot, ".demo", "chatwoot");
const project = join(demo, "project");
const composeFile = join(import.meta.dir, "docker-compose.yml");
const { values: options } = parseArgs({
  args: Bun.argv.slice(2),
  options: { check: { type: "boolean" }, port: { type: "string" }, "until-stdin-closes": { type: "boolean" } },
});

function step(message: string) {
  console.log("• " + message);
}

async function exists(path: string) {
  try { await stat(path); return true; } catch { return false; }
}

const port = options.port ?? "3000";
const base = `http://127.0.0.1:${port}`;
const composeEnv = { ...Bun.env, CHATWOOT_PORT: port, CHATWOOT_SECRET_KEY_BASE: randomBytes(64).toString("hex") };

async function compose(args: string[], quiet = false) {
  const child = Bun.spawn(["docker", "compose", "-f", composeFile, ...args], {
    cwd: import.meta.dir, env: composeEnv, stdout: "pipe", stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  if (code !== 0 && !quiet) throw new Error(`docker compose ${args.join(" ")} failed:\n${stderr.slice(-2000)}`);
  return { code, stdout, stderr };
}

if (process.platform !== "linux") {
  console.error("The Chatwoot demo needs Linux containers through Docker Compose. Run it on Linux, for example in CI.");
  process.exit(1);
}
if (Bun.spawnSync(["docker", "compose", "version"], { stdout: "ignore", stderr: "ignore" }).exitCode !== 0) {
  console.error("Docker Compose is not available. Install Docker with the compose plugin.");
  process.exit(1);
}

if (await exists(demo)) {
  if (!(await exists(join(demo, ".mivu-demo")))) throw new Error(demo + " exists but was not created by this script.");
  await rm(demo, { recursive: true, force: true });
}
await mkdir(project, { recursive: true });
await Bun.write(join(demo, ".mivu-demo"), "Created by examples/chatwoot/demo.ts. Safe to delete.\n");

let stopped = false;
const stop = async () => {
  if (stopped) return;
  stopped = true;
  await compose(["down", "--volumes", "--remove-orphans"], true);
};

try {
  // A previous run that was killed may have left containers and volumes behind; the seed needs an empty database.
  await compose(["down", "--volumes", "--remove-orphans"], true);
  step(`Starting Chatwoot on ${base} (first run pulls the images)`);
  await compose(["up", "-d"]);
  const deadline = Date.now() + 600_000;
  for (;;) {
    if (Date.now() > deadline) {
      throw new Error("Chatwoot did not become healthy.\n" + (await compose(["logs", "--tail", "80", "rails"], true)).stdout);
    }
    try { if ((await fetch(base + "/api", { signal: AbortSignal.timeout(5_000) })).ok) break; } catch { /* still starting */ }
    await Bun.sleep(2_000);
  }

  step("Creating a platform app token with rails runner");
  const runner = await compose(["exec", "-T", "rails", "bundle", "exec", "rails", "runner", platformTokenScript]);
  const platformToken = parsePlatformToken(runner.stdout);

  step("Seeding accounts acme and globex, inboxes, olivia (administrator), alice and bob (agents), gina, and 30 conversations");
  const seed = await seedChatwoot(base, platformToken);

  step("Registering Chatwoot tools with mivu init");
  const { env, registered } = await configureProject(project, base, seed);
  console.log(registered.trim().split("\n").map((line) => "  " + line).join("\n"));
  await Bun.write(join(demo, "env.sh"), Object.entries(env).map(([key, value]) => `export ${key}='${value}'`).join("\n") + "\n");
  await Bun.write(join(demo, "env.ps1"), Object.entries(env).map(([key, value]) => `$env:${key} = '${value}'`).join("\n") + "\n");

  step("Checking access through Mivu with each user's own Chatwoot token");
  const read = async (token: string, account: string, conversation: string) => {
    const result = await mivu(["tool", "call", "--root", project, "get-details-of-a-conversation",
      "--arg", "account_id=" + account, "--arg", "conversation_id=" + conversation], { ...env, MIVU_CHATWOOT_TOKEN: token });
    return result.code === 0 ? "read" : "denied (" + JSON.parse(result.stderr).status + ")";
  };
  const checks = [
    ["alice → acme billing conversation 1", await read(seed.users.alice.token, "1", "1"), "read"],
    ["bob → acme shipping conversation 13", await read(seed.users.bob.token, "1", "13"), "read"],
    ["olivia → acme shipping conversation 13", await read(seed.users.olivia.token, "1", "13"), "read"],
  ];
  const refused = [
    ["bob → acme billing conversation 1", await read(seed.users.bob.token, "1", "1")],
    ["gina → acme billing conversation 1", await read(seed.users.gina.token, "1", "1")],
  ];
  for (const [label, actual, expected] of checks) console.log(`  ${actual === expected ? "ok  " : "FAIL"} ${label}: ${actual}`);
  for (const [label, actual] of refused) console.log(`  ${actual.startsWith("denied") ? "ok  " : "FAIL"} ${label}: ${actual}`);
  if (checks.some(([, actual, expected]) => actual !== expected) || refused.some(([, actual]) => !actual.startsWith("denied"))) {
    throw new Error("Host authorization check failed.");
  }

  if (options.check) {
    await stop();
    console.log("\nCheck passed. Chatwoot stopped; run without --check to keep it running for the walkthrough.");
    process.exit(0);
  }
  console.log(`
Chatwoot is running at ${base} with the Mivu project in ${project}.
Load the demo credentials in another terminal, configure a model, and ask for a write:

  source ${join(demo, "env.sh")}
  bun run --silent mivu run --root ${project} --workspace acme "Reply to the customer in acme conversation 1: Your refund was issued today."

See examples/chatwoot/README.md for the full walkthrough.`);
  console.log("Press Ctrl+C to stop Chatwoot.");
  await new Promise<void>((done) => {
    process.once("SIGINT", done);
    process.once("SIGTERM", done);
    if (options["until-stdin-closes"]) {
      process.stdin.on("data", () => {});
      process.stdin.once("end", done);
      process.stdin.once("close", done);
    }
  });
  await stop();
} catch (error) {
  await stop();
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
