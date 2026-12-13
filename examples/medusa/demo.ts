/**
 * Starts Medusa v2 with Docker Compose, seeds a store, and connects Mivu to it. Linux with Docker only.
 *
 *   bun examples/medusa/demo.ts                       # start, seed, and keep Medusa running
 *   bun examples/medusa/demo.ts --check               # start, seed, write the project, then stop and remove the containers
 *   bun examples/medusa/demo.ts --until-stdin-closes  # for scripts: stop when standard input closes
 *   bun examples/medusa/demo.ts --port 9100           # host port for Medusa (default 9000)
 *
 * The Mivu project lives in .demo/medusa under the repository root and is recreated on each run.
 * Each run starts from an empty database: the containers and volumes are removed on stop.
 */
import { mkdir, rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { seedStore, signIn, writeWorkspace } from "./seed";

const repoRoot = resolve(import.meta.dir, "..", "..");
const demo = join(repoRoot, ".demo", "medusa");
const project = join(demo, "project");
const compose = join(import.meta.dir, "docker-compose.yml");
const { values: options } = parseArgs({
  args: Bun.argv.slice(2),
  options: { check: { type: "boolean" }, port: { type: "string" }, "until-stdin-closes": { type: "boolean" } },
});
const port = options.port ?? "9000";
const base = `http://127.0.0.1:${port}`;
// The passwords match docker-compose.yml; they are throwaway values for a loopback-only Medusa.
const admins = {
  alice: ["alice@example.com", "alice-demo-pass"], carol: ["carol@example.com", "carol-demo-pass"], bob: ["bob@example.com", "bob-demo-pass"],
} as const;

function step(message: string) {
  console.log("• " + message);
}

async function docker(args: string[], quiet = false) {
  const child = Bun.spawn(["docker", "compose", "-f", compose, ...args], {
    env: { ...Bun.env, MIVU_MEDUSA_PORT: port }, stdout: quiet ? "ignore" : "inherit", stderr: "inherit",
  });
  if (await child.exited !== 0) throw new Error("docker compose " + args[0] + " failed.");
}

async function exists(path: string) {
  try { await stat(path); return true; } catch { return false; }
}

let started = false;
const stop = async () => {
  if (!started) return;
  started = false;
  await docker(["down", "--volumes", "--remove-orphans"], true);
};

try {
  if (Bun.spawnSync(["docker", "compose", "version"], { stdout: "ignore", stderr: "ignore" }).exitCode !== 0) {
    throw new Error("This demo needs Docker with the compose plugin (Linux). See examples/medusa/README.md.");
  }
  if (await exists(demo)) {
    if (!(await exists(join(demo, ".mivu-demo")))) throw new Error(demo + " exists but was not created by this script.");
    await rm(demo, { recursive: true, force: true });
  }
  await mkdir(demo, { recursive: true });
  await Bun.write(join(demo, ".mivu-demo"), "Created by examples/medusa/demo.ts. Safe to delete.\n");

  step(`Starting Postgres and Medusa on ${base} (the first build installs Medusa and takes a few minutes)`);
  started = true;
  await docker(["up", "--detach", "--build", "--wait", "--wait-timeout", "900"]);

  step("Signing in alice, carol and bob with Medusa's emailpass provider");
  const tokens = {
    alice: await signIn(base, ...admins.alice), carol: await signIn(base, ...admins.carol), bob: await signIn(base, ...admins.bob),
  };
  step("Seeding 8 products, 20 customers, 3 refund reasons and 24 orders (16 paid)");
  const seed = await seedStore(base, tokens.alice);
  await Bun.write(join(demo, "seed.json"), JSON.stringify(seed, null, 2) + "\n");

  step("Registering Medusa tools with mivu init; the cancel and refund writes are high risk");
  const env = await writeWorkspace({ project, base, tokens, seed });
  await Bun.write(join(demo, "env.ps1"), Object.entries(env).map(([key, value]) => `$env:${key} = '${value}'`).join("\n") + "\n");
  await Bun.write(join(demo, "env.sh"), Object.entries(env).map(([key, value]) => `export ${key}='${value}'`).join("\n") + "\n");

  if (options.check) {
    await stop();
    console.log("\nCheck passed. Medusa stopped and its containers were removed.");
    process.exit(0);
  }
  console.log(`
Medusa is running at ${base} with the Mivu project in ${project}.
Load the demo credentials in another terminal, configure a model, and ask for a high-risk write:

  source ${join(demo, "env.sh")}
  bun run --silent mivu run --root ${project} --workspace store "Cancel order #3, the customer changed their mind."

See examples/medusa/README.md for the approval walkthrough.`);
  console.log("Press Ctrl+C to stop Medusa.");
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
  console.error(error instanceof Error ? error.message : error);
  if (started) await docker(["logs", "--tail", "200", "medusa"]).catch(() => {});
  await stop().catch(() => {});
  process.exitCode = 1;
}
