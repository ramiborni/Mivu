/**
 * Starts a local Vikunja with three teams and connects Mivu to it.
 *
 *   bun examples/vikunja/demo.ts            # download Vikunja if needed, seed, and keep it running
 *   bun examples/vikunja/demo.ts --check    # seed, verify host authorization through Mivu, then stop
 *   bun examples/vikunja/demo.ts --vikunja <path-to-vikunja-binary>
 *   bun examples/vikunja/demo.ts --until-stdin-closes   # for scripts: stop Vikunja when standard input closes
 *
 * Everything lives in .demo/vikunja under the repository root and is recreated on each run.
 * The accounts, passwords, and tokens are throwaway values for a loopback-only Vikunja.
 */
import { createHash, randomBytes } from "node:crypto";
import { chmod, mkdir, rename, rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

const version = "2.8.0";
// Vikunja publishes zip archives; these are the SHA-256 digests of the archives.
const builds: Record<string, { file: string; sha256: string }> = {
  "win32-x64": { file: `vikunja-v${version}-windows-4.0-amd64.exe`, sha256: "a65637c960b5c88fc3be3fa26a1a96626285e32a0d6abdefb869c8e3c26096db" },
  "linux-x64": { file: `vikunja-v${version}-linux-amd64`, sha256: "0b6ba2934bd432eefaa4209b0f96d20b7f7cd7f7be0269dd79071979c4363423" },
  "linux-arm64": { file: `vikunja-v${version}-linux-arm64`, sha256: "8ef777d1bffaccc7fef2240f6edf93d63be0a49eb5a66b645cf89beff51f45d0" },
  "darwin-arm64": { file: `vikunja-v${version}-darwin-10.15-arm64`, sha256: "2c30e544fe31ac0362145f5fc554fc1f562fc382a824b0c0dcf29cf234695013" },
  "darwin-x64": { file: `vikunja-v${version}-darwin-10.15-amd64`, sha256: "44fb9bf413a5a9f7a99c5b710ea0a0fe65269f2ab9763710d3b9e1b21c08b4aa" },
};

const repoRoot = resolve(import.meta.dir, "..", "..");
const demoRoot = join(repoRoot, ".demo");
const demo = join(demoRoot, "vikunja");
const hostDir = join(demo, "host");
const project = join(demo, "project");
const { values: options } = parseArgs({
  args: Bun.argv.slice(2),
  options: {
    vikunja: { type: "string" }, check: { type: "boolean" }, port: { type: "string" }, "until-stdin-closes": { type: "boolean" },
  },
});
const started = Date.now();

function step(message: string) {
  console.log("• " + message);
}

async function exists(path: string) {
  try { await stat(path); return true; } catch { return false; }
}

async function vikunjaBinary() {
  const given = options.vikunja ?? Bun.env.VIKUNJA_BIN;
  if (given) return resolve(given);
  const build = builds[process.platform + "-" + process.arch];
  if (!build) throw new Error(`No pinned Vikunja ${version} build for ${process.platform}-${process.arch}. Pass --vikunja <binary>.`);
  const bin = join(demoRoot, "bin");
  const target = join(bin, build.file);
  if (await exists(target)) return target;
  step(`Downloading Vikunja ${version} (${build.file})`);
  const response = await fetch(`https://dl.vikunja.io/vikunja/v${version}/${build.file}-full.zip`);
  if (!response.ok) throw new Error("Vikunja download failed with HTTP " + response.status);
  const bytes = Buffer.from(await response.arrayBuffer());
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (digest !== build.sha256) throw new Error("Vikunja download checksum mismatch: " + digest);
  const unpack = join(bin, "vikunja-unpack-" + randomBytes(4).toString("hex"));
  await mkdir(unpack, { recursive: true });
  try {
    const archive = join(unpack, "vikunja.zip");
    await Bun.write(archive, bytes);
    // Windows 10+ ships bsdtar, which reads zip; Linux and macOS have unzip.
    const command = process.platform === "win32"
      ? [join(Bun.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe"), "-xf", archive, "-C", unpack, build.file]
      : ["unzip", "-q", archive, build.file, "-d", unpack];
    const unpacked = Bun.spawnSync(command, { stdout: "pipe", stderr: "pipe" });
    if (!unpacked.success) throw new Error("Unpacking Vikunja failed: " + unpacked.stderr.toString());
    if (process.platform !== "win32") await chmod(join(unpack, build.file), 0o755);
    await rename(join(unpack, build.file), target);
  } finally {
    await rm(unpack, { recursive: true, force: true });
  }
  return target;
}

async function freePort() {
  if (options.port) return Number(options.port);
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = probe.port;
  probe.stop(true);
  return port;
}

const binary = await vikunjaBinary();
if (await exists(demo)) {
  if (!(await exists(join(demo, ".mivu-demo")))) throw new Error(demo + " exists but was not created by this script.");
  await rm(demo, { recursive: true, force: true });
}
await mkdir(hostDir, { recursive: true });
await Bun.write(join(demo, ".mivu-demo"), "Created by examples/vikunja/demo.ts. Safe to delete.\n");

const port = await freePort();
const base = `http://127.0.0.1:${port}`;
const unix = (path: string) => path.replaceAll("\\", "/");
const config = join(hostDir, "config.yml");
// Ten items per page, so listing the overdue tasks takes more than one page.
await Bun.write(config, `service:
  secret: "${randomBytes(32).toString("hex")}"
  interface: "127.0.0.1:${port}"
  publicurl: "${base}/"
  rootpath: "${unix(hostDir)}"
  enableregistration: true
  maxitemsperpage: 10
  timezone: "UTC"
database:
  type: "sqlite"
  path: "${unix(join(hostDir, "vikunja.db"))}"
files:
  basepath: "${unix(join(hostDir, "files"))}"
ratelimit:
  noauthlimit: 1000
mailer:
  enabled: false
log:
  path: "${unix(join(hostDir, "logs"))}"
  level: "WARNING"
`);

step(`Starting Vikunja on ${base}`);
const vikunja = Bun.spawn([binary, "web", "--config", config], {
  cwd: hostDir, stdout: Bun.file(join(hostDir, "vikunja.log")), stderr: Bun.file(join(hostDir, "vikunja-errors.log")),
});
let stopped = false;
const stop = async () => {
  if (stopped) return;
  stopped = true;
  vikunja.kill();
  await vikunja.exited;
};

async function api(method: string, path: string, token?: string, body?: object) {
  let response: Response;
  for (let attempt = 1; ; attempt++) {
    try {
      response = await fetch(base + "/api/v1" + path, {
        method,
        headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...(body ? { "Content-Type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(60_000),
      });
    } catch (error) {
      throw new Error(`${method} ${path} failed: ${error instanceof Error ? error.message : error}`);
    }
    // Vikunja's background events share the SQLite file, so a seed write can fail with "database is locked"
    // (HTTP 500) before anything is committed. Seeding retries those; Mivu itself never retries a write.
    if (response.status !== 500 || attempt === 6) break;
    await Bun.sleep(100 * attempt);
  }
  if (!response.ok) throw new Error(`${method} ${path} returned HTTP ${response.status}: ${await response.text()}`);
  return response.json() as Promise<any>;
}

/** Registers a user, logs in for a session JWT, and mints a scoped API token through the API. */
async function user(name: string) {
  const password = randomBytes(18).toString("hex") + "aA1!";
  const created = await api("POST", "/register", undefined, { username: name, email: name + "@example.invalid", password });
  const { token: jwt } = await api("POST", "/login", undefined, { username: name, password });
  const expires = new Date(Date.now() + 30 * 86_400_000).toISOString();
  const token = await api("PUT", "/tokens", jwt, { title: "mivu-demo", expires_at: expires,
    permissions: { tasks: ["read_all", "read_one", "update"] } });
  return { name, id: created.id as number, jwt: jwt as string, token: token.token as string };
}

async function mivu(args: string[], env: Record<string, string>) {
  const child = Bun.spawn([process.execPath, join(repoRoot, "src", "cli.ts"), ...args], {
    cwd: repoRoot, env: { ...Bun.env, ...env }, stdout: "pipe", stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code, stdout, stderr };
}

const day = 86_400_000;
const named = [
  "Rotate the staging TLS certificate", "Verify the nightly database backup", "Patch the ingress controller",
  "Renew the status page domain", "Archive last quarter's logs", "Review on-call runbooks",
];

try {
  const deadline = Date.now() + 90_000;
  for (;;) {
    if (vikunja.exitCode !== null || Date.now() > deadline) throw new Error("Vikunja did not start. See " + hostDir);
    try { if ((await fetch(base + "/api/v1/info")).ok) break; } catch { /* still starting */ }
    await Bun.sleep(200);
  }

  step("Registering olivia (owner), wren, rory, and sam, each with an API token");
  const [olivia, wren, rory, sam] = [await user("olivia"), await user("wren"), await user("rory"), await user("sam")];

  step("Creating teams and projects: Platform (read and write), Stakeholders (read only), Marketing");
  const team = async (name: string, member: string) => {
    const created = await api("PUT", "/teams", olivia.jwt, { name });
    await api("PUT", `/teams/${created.id}/members`, olivia.jwt, { username: member });
    return created.id as number;
  };
  const [platformTeam, stakeholders, marketing] = [await team("Platform", "wren"), await team("Stakeholders", "rory"), await team("Marketing", "sam")];
  // Share levels: 0 read only, 1 read and write, 2 admin.
  const projectWith = async (title: string, shares: [number, number][]) => {
    const created = await api("PUT", "/projects", olivia.jwt, { title });
    for (const [teamId, permission] of shares) await api("PUT", `/projects/${created.id}/teams`, olivia.jwt, { team_id: teamId, permission });
    return created.id as number;
  };
  const platform = await projectWith("Platform", [[platformTeam, 1], [stakeholders, 0]]);
  const releases = await projectWith("Releases", [[platformTeam, 1], [stakeholders, 0]]);
  const website = await projectWith("Website", [[marketing, 1]]);

  step("Seeding 94 tasks: 18 overdue in the shared projects, 6 more in Website");
  const ids: Record<string, number> = {};
  const seed = async (projectId: number, prefix: string, count: number, titles: string[] = []) => {
    for (let i = 1; i <= count; i++) {
      // i % 8: 0 done and past due, 2 and 3 overdue, the rest due in the coming weeks.
      const kind = i % 8;
      const overdue = kind === 2 || kind === 3;
      const due = new Date(Date.now() + (overdue || kind === 0 ? -(i + 1) : i + 1) * day).toISOString();
      const title = (overdue && titles.shift()) || `${prefix} task ${i}`;
      const task = await api("PUT", `/projects/${projectId}/tasks`, olivia.jwt, { title, due_date: due, done: kind === 0 });
      if (named.includes(title)) ids[title] = task.id;
    }
  };
  await seed(platform, "Platform", 40, [...named]);
  await seed(releases, "Release", 30);
  await seed(website, "Website", 24);
  await Bun.write(join(demo, "tasks.json"), JSON.stringify(ids, null, 2) + "\n");

  step("Registering Vikunja tools with mivu init");
  await mkdir(project, { recursive: true });
  // Vikunja's Swagger has no operationIds, so the demo names the three operations it registers.
  // Mivu takes path parameters as strings; Vikunja declares task ids as integers, so the copy says string.
  const swagger = await (await fetch(base + "/api/v1/docs.json")).json() as any;
  const operationIds: [string, string, string][] = [
    ["/tasks", "get", "tasksList"], ["/tasks/{id}", "get", "taskGet"], ["/tasks/{id}", "post", "taskUpdate"],
  ];
  for (const [path, method, id] of operationIds) {
    const operation = swagger.paths[path][method];
    operation.operationId = id;
    for (const parameter of operation.parameters ?? []) if (parameter.in === "path") parameter.type = "string";
  }
  // models.Task refers to itself (related and sub tasks), which Mivu does not accept as a body schema.
  // The copy narrows the update body to the task's own fields. Vikunja replaces every one of them on
  // update, so the description tells the model to send the current values of the fields it keeps.
  const update = swagger.paths["/tasks/{id}"].post;
  update.description = "Updates a task. Every field below is replaced: read the task first and send its current values for the fields you are not changing.";
  update.parameters.find((parameter: { in: string }) => parameter.in === "body").schema = {
    type: "object", required: ["title"], additionalProperties: false,
    properties: {
      title: { type: "string" }, description: { type: "string" }, done: { type: "boolean" },
      due_date: { type: "string" }, start_date: { type: "string" }, end_date: { type: "string" },
      priority: { type: "integer" }, percent_done: { type: "number" }, repeat_after: { type: "integer" },
      repeat_mode: { type: "integer" }, hex_color: { type: "string" },
    },
  };
  await Bun.write(join(project, "swagger.json"), JSON.stringify(swagger, null, 2));
  const env: Record<string, string> = {
    MIVU_VIKUNJA_URL: base,
    MIVU_VIKUNJA_TOKEN: olivia.token,
    VIKUNJA_TOKEN_OLIVIA: olivia.token, VIKUNJA_TOKEN_WREN: wren.token, VIKUNJA_TOKEN_RORY: rory.token, VIKUNJA_TOKEN_SAM: sam.token,
    MIVU_ACME_OLIVIA: "acme-olivia-" + randomBytes(8).toString("hex"),
    MIVU_ACME_WREN: "acme-wren-" + randomBytes(8).toString("hex"),
    MIVU_ACME_RORY: "acme-rory-" + randomBytes(8).toString("hex"),
    MIVU_ACME_SAM: "acme-sam-" + randomBytes(8).toString("hex"),
  };
  const tools = operationIds.map(([, , id]) => id);
  const mappings = tools.flatMap((name) => ["--map-bearer", name + "=JWTKeyAuth"]);
  const proposal = await mivu(["init", "--root", project, "--openapi", join(project, "swagger.json"), ...mappings,
    "--base-url-env", "MIVU_VIKUNJA_URL", "--bearer-token-env", "MIVU_VIKUNJA_TOKEN", "--json"], env);
  if (proposal.code !== 0) throw new Error(proposal.stderr);
  await Bun.write(join(project, "proposal.json"), proposal.stdout);
  const applied = await mivu(["init", "--root", project, "--apply", join(project, "proposal.json"),
    ...tools.flatMap((name) => ["--allow", name])], env);
  if (applied.code !== 0) throw new Error(applied.stderr);
  console.log(applied.stdout.trim().split("\n").map((line) => "  " + line).join("\n"));

  // Vikunja pages with ?page=N and returns an empty page past the end; the contract does not say so, so the demo does.
  const bindingsFile = join(project, ".mivu", "bindings.json");
  const bindings = await Bun.file(bindingsFile).json();
  bindings.tools.tasksList.pagination = { pageParam: "page" };
  await Bun.write(bindingsFile, JSON.stringify(bindings, null, 2) + "\n");

  // One Mivu workspace for the organization. Each actor acts in Vikunja with their own API token.
  await Bun.write(join(project, ".mivu", "skill-policy.json"), JSON.stringify({
    schemaVersion: 1, workspaces: {
      acme: [
        { id: "olivia", role: "reviewer", tokenEnv: "MIVU_ACME_OLIVIA", hostTokenEnv: "VIKUNJA_TOKEN_OLIVIA" },
        { id: "wren", role: "contributor", tokenEnv: "MIVU_ACME_WREN", hostTokenEnv: "VIKUNJA_TOKEN_WREN" },
        { id: "rory", role: "contributor", tokenEnv: "MIVU_ACME_RORY", hostTokenEnv: "VIKUNJA_TOKEN_RORY" },
        { id: "sam", role: "contributor", tokenEnv: "MIVU_ACME_SAM", hostTokenEnv: "VIKUNJA_TOKEN_SAM" },
      ],
    },
  }, null, 2) + "\n");
  await Bun.write(join(project, ".mivu", "runtime-policy.json"), JSON.stringify({
    schemaVersion: 1, workspaces: { acme: { tools } },
  }, null, 2) + "\n");

  await Bun.write(join(demo, "env.ps1"), Object.entries(env).map(([key, value]) => `$env:${key} = '${value}'`).join("\n") + "\n");
  await Bun.write(join(demo, "env.sh"), Object.entries(env).map(([key, value]) => `export ${key}='${value}'`).join("\n") + "\n");

  step("Checking access through Mivu with each user's own Vikunja token");
  const cert = ids["Rotate the staging TLS certificate"];
  const overdue = async (token: string) => {
    const result = await mivu(["tool", "call", "--root", project, "tasksList", "--arg", "filter=done = false && due_date < now"],
      { ...env, MIVU_VIKUNJA_TOKEN: token });
    return result.code === 0 ? `${JSON.parse(result.stdout).length} overdue` : "denied (" + JSON.parse(result.stderr).status + ")";
  };
  // Vikunja's update replaces the task's fields, so a write sends the current values back unchanged.
  const current = await api("GET", `/tasks/${cert}`, olivia.token);
  const write = async (token: string) => {
    const response = await fetch(`${base}/api/v1/tasks/${cert}`, {
      method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify(current),
    });
    return response.ok ? "updated" : `refused (${response.status})`;
  };
  const checks = [
    ["wren lists overdue tasks", await overdue(wren.token), "18 overdue"],
    ["rory lists overdue tasks", await overdue(rory.token), "18 overdue"],
    ["sam lists overdue tasks", await overdue(sam.token), "6 overdue"],
    ["wren updates a Platform task", await write(wren.token), "updated"],
    ["rory updates a Platform task", await write(rory.token), "refused (403)"],
  ];
  for (const [label, actual, expected] of checks) {
    console.log(`  ${actual === expected ? "ok  " : "FAIL"} ${label}: ${actual}`);
  }
  if (checks.some(([, actual, expected]) => actual !== expected)) throw new Error("Host authorization check failed.");
  console.log(`  Setup took ${((Date.now() - started) / 1000).toFixed(1)}s.`);

  const shell = process.platform === "win32" ? `. ${join(demo, "env.ps1")}` : `source ${join(demo, "env.sh")}`;
  if (options.check) {
    await stop();
    console.log("\nCheck passed. Vikunja stopped; run without --check to keep it running for the walkthrough.");
    process.exit(0);
  }
  console.log(`
Vikunja is running at ${base} with the Mivu project in ${project}.
"Rotate the staging TLS certificate" is task #${cert}; "Verify the nightly database backup" is task #${ids["Verify the nightly database backup"]}.
Load the demo credentials in another terminal, configure a model, and ask a question:

  ${shell}
  bun run --silent mivu run --root ${project} --workspace acme "Summarize the overdue tasks."

See examples/vikunja/README.md for the full walkthrough.`);
  console.log("Press Ctrl+C to stop Vikunja.");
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
