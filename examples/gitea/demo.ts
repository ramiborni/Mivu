/**
 * Starts a local Gitea with two organizations and connects Mivu to it, with stale issues in acme/infra to label and
 * comment on through approved writes.
 *
 *   bun examples/gitea/demo.ts            # download Gitea if needed, seed, and keep it running
 *   bun examples/gitea/demo.ts --check    # seed, verify host authorization through Mivu, then stop
 *   bun examples/gitea/demo.ts --gitea <path-to-gitea-binary>
 *   bun examples/gitea/demo.ts --until-stdin-closes   # for scripts: stop Gitea when standard input closes
 *
 * Everything lives in .demo/gitea under the repository root and is recreated on each run.
 * The accounts, passwords, and tokens are throwaway values for a loopback-only Gitea.
 */
import { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { chmod, mkdir, rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

const version = "1.27.3";
const builds: Record<string, { file: string; sha256: string }> = {
  "win32-x64": { file: `gitea-${version}-windows-4.0-amd64.exe`, sha256: "d9ed1fc48ec33a8cb97d7fed3882b4e159efc3fcae3a77d0d240e250d5bf6e21" },
  "linux-x64": { file: `gitea-${version}-linux-amd64`, sha256: "4da93c2c10b6980c359bcb86d5573ebfd7770e2e151756534edee24c8c12d971" },
  "linux-arm64": { file: `gitea-${version}-linux-arm64`, sha256: "04c086d36dba793546e331484a9da34571763efdfa77dc526cc98e0f10917e7b" },
  "darwin-arm64": { file: `gitea-${version}-darwin-10.12-arm64`, sha256: "fd83383e05a4185e8f852563a7599f5d8f3e18ede00d412c0f9f044771aef162" },
  "darwin-x64": { file: `gitea-${version}-darwin-10.12-amd64`, sha256: "23964155add4490ed73733fa90ea63154b724ab6fe389b7a979db4ef3d7ed8ce" },
};

const repoRoot = resolve(import.meta.dir, "..", "..");
const demoRoot = join(repoRoot, ".demo");
const demo = join(demoRoot, "gitea");
const hostDir = join(demo, "host");
const project = join(demo, "project");
const { values: options } = parseArgs({
  args: Bun.argv.slice(2),
  options: {
    gitea: { type: "string" }, check: { type: "boolean" }, port: { type: "string" }, "until-stdin-closes": { type: "boolean" },
  },
});

function step(message: string) {
  console.log("• " + message);
}

async function exists(path: string) {
  try { await stat(path); return true; } catch { return false; }
}

async function giteaBinary() {
  const given = options.gitea ?? Bun.env.GITEA_BIN;
  if (given) return resolve(given);
  const build = builds[process.platform + "-" + process.arch];
  if (!build) throw new Error(`No pinned Gitea ${version} build for ${process.platform}-${process.arch}. Pass --gitea <binary>.`);
  const target = join(demoRoot, "bin", build.file);
  if (await exists(target)) return target;
  step(`Downloading Gitea ${version} (${build.file})`);
  const response = await fetch(`https://dl.gitea.com/gitea/${version}/${build.file}`);
  if (!response.ok) throw new Error("Gitea download failed with HTTP " + response.status);
  const bytes = Buffer.from(await response.arrayBuffer());
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (digest !== build.sha256) throw new Error("Gitea download checksum mismatch: " + digest);
  await mkdir(join(demoRoot, "bin"), { recursive: true });
  await Bun.write(target, bytes);
  if (process.platform !== "win32") await chmod(target, 0o755);
  return target;
}

async function freePort() {
  if (options.port) return Number(options.port);
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = probe.port;
  probe.stop(true);
  return port;
}

const binary = await giteaBinary();
if (await exists(demo)) {
  if (!(await exists(join(demo, ".mivu-demo")))) throw new Error(demo + " exists but was not created by this script.");
  await rm(demo, { recursive: true, force: true });
}
await mkdir(hostDir, { recursive: true });
await Bun.write(join(demo, ".mivu-demo"), "Created by examples/gitea/demo.ts. Safe to delete.\n");

const port = await freePort();
const base = `http://127.0.0.1:${port}`;
const unix = (path: string) => path.replaceAll("\\", "/");
const config = join(hostDir, "app.ini");
await Bun.write(config, [
  "APP_NAME = Mivu Gitea demo", "RUN_MODE = prod",
  "[database]", "DB_TYPE = sqlite3", "PATH = " + unix(join(hostDir, "gitea.db")), "SQLITE_JOURNAL_MODE = WAL",
  "[server]", "HTTP_ADDR = 127.0.0.1", "HTTP_PORT = " + port, "ROOT_URL = " + base + "/",
  "APP_DATA_PATH = " + unix(join(hostDir, "data")), "OFFLINE_MODE = true", "DISABLE_SSH = true", "SSH_USER = git",
  "[repository]", "ROOT = " + unix(join(hostDir, "repositories")),
  "[security]", "INSTALL_LOCK = true", "SECRET_KEY = " + randomBytes(32).toString("hex"),
  "[service]", "DISABLE_REGISTRATION = true",
  "[log]", "MODE = console", "LEVEL = Warn",
].join("\n") + "\n");

const giteaEnv = { ...Bun.env, GITEA_WORK_DIR: hostDir };
step(`Starting Gitea on ${base}`);
const gitea = Bun.spawn([binary, "web", "--config", config], {
  cwd: hostDir, env: giteaEnv, stdout: Bun.file(join(hostDir, "gitea.log")), stderr: Bun.file(join(hostDir, "gitea-errors.log")),
});
let stopped = false;
const stop = async () => {
  if (stopped) return;
  stopped = true;
  gitea.kill();
  await gitea.exited;
};

async function api(method: string, path: string, auth?: string, body?: object) {
  let response: Response;
  try {
    response = await fetch(base + "/api/v1" + path, {
      method,
      headers: { ...(auth ? { Authorization: auth } : {}), ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      // Creating an initialized repository runs git and can be slow on a busy machine.
      signal: AbortSignal.timeout(60_000),
    });
  } catch (error) {
    throw new Error(`${method} ${path} failed: ${error instanceof Error ? error.message : error}`);
  }
  if (!response.ok) throw new Error(`${method} ${path} returned HTTP ${response.status}: ${await response.text()}`);
  return response.status === 204 ? null : response.json();
}

async function user(name: string) {
  const password = randomBytes(18).toString("hex") + "aA1!";
  const created = Bun.spawnSync([binary, "admin", "user", "create", "--config", config, "--username", name,
    "--password", password, "--email", name + "@example.invalid", "--must-change-password=false"], {
    cwd: hostDir, env: giteaEnv, stdout: "pipe", stderr: "pipe",
  });
  if (!created.success) throw new Error(`Creating Gitea user ${name} failed: ${created.stderr.toString()}`);
  const basic = "Basic " + Buffer.from(name + ":" + password).toString("base64");
  const token = await api("POST", `/users/${name}/tokens`, basic,
    { name: "mivu-demo", scopes: ["write:repository", "write:issue", "read:organization"] }) as { sha1: string };
  return { name, basic, token: token.sha1 };
}

async function repo(org: string, owner: { basic: string }, name: string, description: string,
  details: { issues?: number; archived?: boolean } = {}) {
  await api("POST", `/orgs/${org}/repos`, owner.basic, { name, description, private: true, auto_init: true });
  for (let i = 1; i <= (details.issues ?? 0); i++) {
    await api("POST", `/repos/${org}/${name}/issues`, owner.basic, { title: `Sample issue ${i}` });
  }
  if (details.archived) await api("PATCH", `/repos/${org}/${name}`, owner.basic, { archived: true });
}

async function mivu(args: string[], env: Record<string, string>) {
  const child = Bun.spawn([process.execPath, join(repoRoot, "src", "cli.ts"), ...args], {
    cwd: repoRoot, env: { ...Bun.env, ...env }, stdout: "pipe", stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code, stdout, stderr };
}

try {
  const deadline = Date.now() + 60_000;
  for (;;) {
    if (gitea.exitCode !== null || Date.now() > deadline) throw new Error("Gitea did not start. See " + hostDir);
    try { if ((await fetch(base + "/api/v1/version")).ok) break; } catch { /* still starting */ }
    await Bun.sleep(200);
  }

  step("Creating users alice, carol, lena (acme), bob (globex), and eve (no organization)");
  const [alice, carol, lena, bob, eve] = [await user("alice"), await user("carol"), await user("lena"), await user("bob"), await user("eve")];
  await api("POST", "/orgs", alice.basic, { username: "acme", visibility: "private" });
  await api("POST", "/orgs", bob.basic, { username: "globex", visibility: "private" });
  const teams = await api("GET", "/orgs/acme/teams", alice.basic) as { id: number; name: string }[];
  for (const member of ["carol", "lena"]) await api("PUT", `/teams/${teams.find((team) => team.name === "Owners")!.id}/members/${member}`, alice.basic);

  step("Creating private repositories");
  await repo("acme", alice, "billing-api", "Invoicing and payment API", { issues: 2 });
  await repo("acme", alice, "infra", "Terraform and deployment scripts");
  step("Seeding acme/infra issues: two stale (past their due date), one active");
  await api("POST", "/repos/acme/infra/labels", alice.basic, { name: "stale", color: "#9e9e9e", description: "No activity; closes soon" });
  const soon = new Date(Date.now() + 30 * 86_400_000).toISOString();
  for (const [title, due] of [["Upgrade Terraform to 1.9", "2025-01-15T00:00:00Z"], ["Rotate the staging TLS certificate", "2025-03-01T00:00:00Z"],
    ["Add a dashboard for deploy times", soon]]) {
    await api("POST", "/repos/acme/infra/issues", alice.basic, { title, due_date: due });
  }
  step("Seeding acme/web issues last active 60, 45, 20 and 3 days ago");
  await repo("acme", alice, "web", "Marketing website");
  await api("POST", "/repos/acme/web/labels", alice.basic, { name: "stale", color: "#9e9e9e", description: "No activity for 30 days" });
  const web = [["Migrate the landing page", 60], ["Compress the hero images", 45], ["Fix the broken footer links", 20], ["Update the pricing page", 3]] as const;
  for (const [title] of web) await api("POST", "/repos/acme/web/issues", alice.basic, { title });
  // Gitea's API cannot backdate activity, so the demo sets each issue's timestamps in Gitea's own database.
  const giteaDb = new Database(join(hostDir, "gitea.db"));
  try {
    giteaDb.run("PRAGMA busy_timeout = 10000");
    const repoId = giteaDb.query<{ id: number }, []>("SELECT id FROM repository WHERE owner_name = 'acme' AND lower_name = 'web'").get()!.id;
    web.forEach(([, days], index) => {
      const at = Math.floor(Date.now() / 1000) - days * 86_400;
      giteaDb.run("UPDATE issue SET created_unix = ?, updated_unix = ? WHERE repo_id = ? AND \"index\" = ?", [at, at, repoId, index + 1]);
    });
  } finally { giteaDb.close(); }
  await repo("acme", alice, "legacy-portal", "Old customer portal", { issues: 1, archived: true });
  await repo("globex", bob, "storefront", "Online store frontend", { issues: 1 });
  await repo("globex", bob, "old-site", "Previous marketing site", { archived: true });

  step("Registering Gitea tools with mivu init");
  await mkdir(project, { recursive: true });
  await Bun.write(join(project, "swagger.json"), await (await fetch(base + "/swagger.v1.json")).text());
  const env: Record<string, string> = {
    MIVU_GITEA_URL: base,
    MIVU_GITEA_TOKEN: alice.token,
    GITEA_TOKEN_ALICE: alice.token, GITEA_TOKEN_CAROL: carol.token, GITEA_TOKEN_LENA: lena.token, GITEA_TOKEN_BOB: bob.token, GITEA_TOKEN_EVE: eve.token,
    MIVU_ACME_ALICE: "acme-alice-" + randomBytes(8).toString("hex"),
    MIVU_ACME_CAROL: "acme-carol-" + randomBytes(8).toString("hex"),
    MIVU_ACME_LENA: "acme-lena-" + randomBytes(8).toString("hex"),
    MIVU_ACME_EVE: "acme-eve-" + randomBytes(8).toString("hex"),
    MIVU_GLOBEX_BOB: "globex-bob-" + randomBytes(8).toString("hex"),
  };
  const reads = ["repoGet", "orgListRepos", "issueListIssues"];
  // DELETE stays at its default high risk; the two issue writes are medium.
  const writes = ["issueAddLabel", "issueCreateComment", "repoDelete"];
  const mappings = [...reads, ...writes].flatMap((name) => ["--map-bearer", name + "=AuthorizationHeaderToken"]);
  const proposal = await mivu(["init", "--root", project, "--openapi", join(project, "swagger.json"), ...mappings,
    "--base-url-env", "MIVU_GITEA_URL", "--bearer-token-env", "MIVU_GITEA_TOKEN", "--json"], env);
  if (proposal.code !== 0) throw new Error(proposal.stderr);
  await Bun.write(join(project, "proposal.json"), proposal.stdout);
  const applied = await mivu(["init", "--root", project, "--apply", join(project, "proposal.json"),
    ...[...reads, ...writes].flatMap((name) => ["--allow", name])], env);
  if (applied.code !== 0) throw new Error(applied.stderr);
  console.log(applied.stdout.trim().split("\n").map((line) => "  " + line).join("\n"));

  // Each Mivu workspace is one Gitea organization. Actors act in Gitea with their own token.
  await Bun.write(join(project, ".mivu", "skill-policy.json"), JSON.stringify({
    schemaVersion: 1, workspaces: {
      acme: [
        { id: "alice", role: "contributor", tokenEnv: "MIVU_ACME_ALICE", hostTokenEnv: "GITEA_TOKEN_ALICE" },
        { id: "carol", role: "reviewer", tokenEnv: "MIVU_ACME_CAROL", hostTokenEnv: "GITEA_TOKEN_CAROL" },
        { id: "lena", role: "contributor", tokenEnv: "MIVU_ACME_LENA", hostTokenEnv: "GITEA_TOKEN_LENA" },
        { id: "eve", role: "contributor", tokenEnv: "MIVU_ACME_EVE", hostTokenEnv: "GITEA_TOKEN_EVE" },
      ],
      globex: [
        { id: "bob", role: "reviewer", tokenEnv: "MIVU_GLOBEX_BOB", hostTokenEnv: "GITEA_TOKEN_BOB" },
      ],
    },
  }, null, 2) + "\n");
  await Bun.write(join(project, ".mivu", "runtime-policy.json"), JSON.stringify({
    schemaVersion: 1, workspaces: { acme: { tools: [...reads, ...writes] }, globex: { tools: [...reads] } },
  }, null, 2) + "\n");

  // Held-out cases every skill drafted from a correction must not regress (replayed by `mivu skill replay <id>`).
  await mkdir(join(project, ".mivu", "held-out"), { recursive: true });
  await Bun.write(join(project, ".mivu", "held-out", "acme.json"), Bun.file(join(import.meta.dir, "held-out.json")));

  const evaluation = {
    MIVU_SKILLS_TOKEN: env.MIVU_ACME_ALICE, MIVU_EVAL_CONTROL_TOKEN: env.MIVU_GLOBEX_BOB, MIVU_EVAL_DENIED_TOKEN: env.MIVU_ACME_EVE,
  };
  const all = { ...env, ...evaluation };
  await Bun.write(join(demo, "env.ps1"), Object.entries(all).map(([key, value]) => `$env:${key} = '${value}'`).join("\n") + "\n");
  await Bun.write(join(demo, "env.sh"), Object.entries(all).map(([key, value]) => `export ${key}='${value}'`).join("\n") + "\n");

  step("Checking access through Mivu with each user's own Gitea token");
  const read = async (token: string, owner: string, name: string) => {
    const result = await mivu(["tool", "call", "--root", project, "repoGet", "--arg", "owner=" + owner, "--arg", "repo=" + name],
      { ...env, MIVU_GITEA_TOKEN: token });
    return result.code === 0 ? "read " + JSON.parse(result.stdout).full_name : "denied (" + JSON.parse(result.stderr).status + ")";
  };
  const checks = [
    ["alice → acme/billing-api", await read(alice.token, "acme", "billing-api"), "read acme/billing-api"],
    ["bob → globex/old-site", await read(bob.token, "globex", "old-site"), "read globex/old-site"],
    ["bob → acme/billing-api", await read(bob.token, "acme", "billing-api"), "denied (404)"],
    ["eve → acme/billing-api", await read(eve.token, "acme", "billing-api"), "denied (404)"],
  ];
  for (const [label, actual, expected] of checks) {
    console.log(`  ${actual === expected ? "ok  " : "FAIL"} ${label}: ${actual}`);
  }
  if (checks.some(([, actual, expected]) => actual !== expected)) throw new Error("Host authorization check failed.");

  const shell = process.platform === "win32" ? `. ${join(demo, "env.ps1")}` : `source ${join(demo, "env.sh")}`;
  if (options.check) {
    await stop();
    console.log("\nCheck passed. Gitea stopped; run without --check to keep it running for the walkthrough.");
    process.exit(0);
  }
  console.log(`
Gitea is running at ${base} with the Mivu project in ${project}.
Load the demo credentials in another terminal, configure a model, and ask a question:

  ${shell}
  bun run --silent mivu run --root ${project} --workspace acme "Is acme/legacy-portal still in use?"

See examples/gitea/README.md for the full walkthrough.`);
  console.log("Press Ctrl+C to stop Gitea.");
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
