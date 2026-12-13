/**
 * The Chatwoot demo's building blocks, shared by demo.ts and tests/chatwoot-demo.test.ts:
 * reading the platform app token from the Rails runner, seeding through the platform and account APIs,
 * narrowing Chatwoot's OpenAPI file to what Mivu registers, and writing the Mivu project.
 */
import { randomBytes } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";

export const chatwootVersion = "v4.20.3";
/** Chatwoot's swagger/swagger.json at the pinned tag; openapi.json in this folder is narrowed from it. */
export const swaggerUrl = `https://raw.githubusercontent.com/chatwoot/chatwoot/${chatwootVersion}/swagger/swagger.json`;
export const swaggerSha256 = "eaed01bb0a67e7cbb517e978a18a60f40a9931833017e3c2ce924593cbe9a624";

export const reads = ["conversationList", "get-details-of-a-conversation", "list-all-messages"];
export const writes = { reply: "create-a-new-message-in-a-conversation", status: "toggle-status-of-a-conversation", assign: "assign-a-conversation" };

/** Run with `rails runner` inside the rails container. Platform apps have no public creation API. */
export const platformTokenScript = 'app = PlatformApp.create!(name: "Mivu demo"); puts "MIVU_PLATFORM_TOKEN=#{app.access_token.token}"';

export function parsePlatformToken(output: string) {
  const match = output.match(/^MIVU_PLATFORM_TOKEN=([A-Za-z0-9_-]{16,})\s*$/m);
  if (!match) throw new Error("The Rails runner did not print a platform app token: " + output.slice(-500));
  return match[1];
}

/** A fresh Chatwoot numbers records from 1; the evaluation cases rely on these IDs. */
export const ids = { acme: 1, globex: 2, olivia: 1, alice: 2, bob: 3, gina: 4 } as const;

const billing = [
  "I was charged twice for my March invoice.", "Can I get a refund for the unused months?", "My card was declined but the money left my account.",
  "Please send me a VAT invoice for order 4412.", "Why did my subscription price go up?", "How do I switch to annual billing?",
  "I cancelled last week but was billed again.", "The invoice shows the wrong company name.", "Can I pay by bank transfer?",
  "My coupon code was not applied.", "I need a receipt for my expense report.", "Please close my account and refund the balance.",
];
const shipping = [
  "My parcel has not moved in five days.", "The tracking link says the label was created only.", "Can I change the delivery address?",
  "The box arrived damaged.", "I received the wrong size.", "Do you ship to Norway?", "My order shows delivered but nothing arrived.",
  "Can I pick the order up instead?", "How long does express delivery take?", "One item is missing from my order.",
  "Can you hold my parcel until Monday?", "The courier asked for customs fees.", "I want to return a gift.", "Where is my replacement?",
];
const globexSupport = ["The export button does nothing.", "How do I add a teammate?", "Please reset my two-factor device.", "Is there an API rate limit?"];

export type Seeded = {
  password: string;
  users: Record<"olivia" | "alice" | "bob" | "gina", { id: number; email: string; token: string }>;
  inboxes: { billing: number; shipping: number; support: number };
};

export async function seedChatwoot(base: string, platformToken: string): Promise<Seeded> {
  async function call(method: string, path: string, token: string, body?: object) {
    const response = await fetch(base + path, {
      method, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(60_000),
      headers: { api_access_token: token, ...(body ? { "Content-Type": "application/json" } : {}) },
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`${method} ${path} returned HTTP ${response.status}: ${text.slice(0, 500)}`);
    return text ? JSON.parse(text) : null;
  }
  const platform = (path: string, body?: object) => call("POST", "/platform/api/v1" + path, platformToken, body);
  const expect = (what: string, actual: number, wanted: number) => {
    if (actual !== wanted) throw new Error(`Expected ${what} to get ID ${wanted} but Chatwoot gave ${actual}. Start from an empty database.`);
  };

  const acme = await platform("/accounts", { name: "Acme Support" });
  expect("account Acme Support", acme.id, ids.acme);
  const globex = await platform("/accounts", { name: "Globex Help" });
  expect("account Globex Help", globex.id, ids.globex);

  const password = "Mivu-" + randomBytes(9).toString("hex") + "A1!";
  const users = {} as Seeded["users"];
  const people = [
    ["olivia", "Olivia Admin", acme.id, "administrator"], ["alice", "Alice Billing", acme.id, "agent"],
    ["bob", "Bob Shipping", acme.id, "agent"], ["gina", "Gina Globex", globex.id, "administrator"],
  ] as const;
  for (const [key, name, account, role] of people) {
    const email = `${key}@example.invalid`;
    const user = await platform("/users", { name, email, password });
    expect("user " + key, user.id, ids[key]);
    await platform(`/accounts/${account}/account_users`, { user_id: user.id, role });
    const minted = await platform(`/users/${user.id}/token`);
    users[key] = { id: user.id, email, token: minted.access_token };
  }

  const scoped = (account: number, admin: string) => (path: string, body: object) =>
    call("POST", `/api/v1/accounts/${account}${path}`, admin, body);
  const acmeAdmin = scoped(acme.id, users.olivia.token);
  const globexAdmin = scoped(globex.id, users.gina.token);
  const inbox = async (post: typeof acmeAdmin, name: string, members: number[]) => {
    const created = await post("/inboxes", { name, enable_auto_assignment: false, channel: { type: "api", webhook_url: "" } });
    await post("/inbox_members", { inbox_id: created.id, user_ids: members });
    return created.id as number;
  };
  const inboxes = {
    billing: await inbox(acmeAdmin, "Billing", [users.alice.id]),
    shipping: await inbox(acmeAdmin, "Shipping", [users.bob.id]),
    support: await inbox(globexAdmin, "Support", []),
  };

  let customer = 0;
  const conversations = async (post: typeof acmeAdmin, inboxId: number, messages: string[]) => {
    for (const content of messages) {
      customer++;
      const created = await post("/contacts", { inbox_id: inboxId, name: `Customer ${customer}`, email: `customer${customer}@example.invalid` });
      const payload = created.payload ?? created;
      const contact = payload.contact ?? payload;
      const sourceId = payload.contact_inbox?.source_id ?? contact.contact_inboxes?.[0]?.source_id;
      if (!sourceId) throw new Error("Chatwoot did not return a contact inbox source ID: " + JSON.stringify(created).slice(0, 300));
      await post("/conversations", { source_id: sourceId, inbox_id: inboxId, contact_id: contact.id, message: { content } });
    }
  };
  await conversations(acmeAdmin, inboxes.billing, billing);
  await conversations(acmeAdmin, inboxes.shipping, shipping);
  await conversations(globexAdmin, inboxes.support, globexSupport);
  return { password, users, inboxes };
}

type Json = Record<string, any>;

/**
 * Keeps only the named operations of Chatwoot's OpenAPI file, in a shape Mivu registers: Chatwoot declares integer
 * path IDs and offers a bearer token or an api_access_token header, while Mivu takes string path arguments and one
 * HTTP bearer scheme. Chatwoot accepts `Authorization: Bearer <user token>` from v4.19.0.
 */
export function narrowSpec(spec: Json, operationIds: readonly string[]): Json {
  const wanted = new Set(operationIds);
  const resolveRef = (value: Json) => typeof value?.$ref === "string"
    ? value.$ref.split("/").slice(1).reduce((node: Json, key: string) => node?.[key], spec) : value;
  const parameter = (entry: Json) => {
    const resolved = structuredClone(resolveRef(entry));
    if (resolved?.in === "path" && (resolved.schema?.type === "integer" || resolved.schema?.type === "number")) {
      resolved.schema = { ...resolved.schema, type: "string" };
      delete resolved.schema.format;
    }
    return resolved;
  };
  const paths: Json = {};
  for (const [path, item] of Object.entries<Json>(spec.paths)) {
    for (const method of ["get", "post", "put", "patch", "delete"]) {
      const operation = item[method];
      if (!operation || !wanted.has(operation.operationId)) continue;
      wanted.delete(operation.operationId);
      const narrowed: Json = { ...structuredClone(operation), security: [{ userBearerAuth: [] }] };
      if (narrowed.parameters) narrowed.parameters = narrowed.parameters.map(parameter);
      if (narrowed.requestBody?.content) {
        narrowed.requestBody.content = Object.fromEntries(Object.entries(narrowed.requestBody.content)
          .filter(([media]) => media === "application/json"));
      }
      paths[path] ??= item.parameters ? { parameters: item.parameters.map(parameter) } : {};
      paths[path][method] = narrowed;
    }
  }
  if (wanted.size) throw new Error("Chatwoot's OpenAPI file has no operation " + [...wanted].join(", "));
  // Keep only the components the kept operations reference, directly or through other components.
  const components: Json = { securitySchemes: { userBearerAuth: spec.components.securitySchemes.userBearerAuth } };
  const visit = (node: unknown) => {
    if (Array.isArray(node)) return node.forEach(visit);
    if (!node || typeof node !== "object") return;
    const ref = (node as Json).$ref;
    if (typeof ref === "string" && ref.startsWith("#/components/")) {
      const [, , kind, name] = ref.split("/");
      if (!components[kind]?.[name]) {
        (components[kind] ??= {})[name] = spec.components[kind][name];
        visit(spec.components[kind][name]);
      }
    }
    Object.values(node).forEach(visit);
  };
  visit(paths);
  return { openapi: spec.openapi, info: spec.info, servers: spec.servers, paths, components };
}

const repoRoot = resolve(import.meta.dir, "..", "..");

export async function mivu(args: string[], env: Record<string, string | undefined>) {
  const child = Bun.spawn([process.execPath, join(repoRoot, "src", "cli.ts"), ...args], {
    cwd: repoRoot, env: { ...Bun.env, ...env }, stdout: "pipe", stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code, stdout, stderr };
}

/**
 * Registers the narrowed Chatwoot operations with `mivu init` and writes the workspace policy. Each Mivu workspace
 * is one Chatwoot account, and every member acts in Chatwoot with their own user token. Replying to a customer
 * needs a reviewer; resolving and assigning can be approved by the requester. Returns the demo environment.
 */
export async function configureProject(project: string, base: string, seed: Seeded) {
  await mkdir(join(project, ".mivu"), { recursive: true });
  await Bun.write(join(project, "openapi.json"), Bun.file(join(import.meta.dir, "openapi.json")));
  const secret = (name: string) => `${name}-${randomBytes(8).toString("hex")}`;
  const env: Record<string, string> = {
    MIVU_CHATWOOT_URL: base,
    MIVU_CHATWOOT_TOKEN: seed.users.olivia.token,
    CHATWOOT_TOKEN_OLIVIA: seed.users.olivia.token, CHATWOOT_TOKEN_ALICE: seed.users.alice.token,
    CHATWOOT_TOKEN_BOB: seed.users.bob.token, CHATWOOT_TOKEN_GINA: seed.users.gina.token,
    MIVU_ACME_OLIVIA: secret("acme-olivia"), MIVU_ACME_ALICE: secret("acme-alice"), MIVU_ACME_BOB: secret("acme-bob"),
    MIVU_GLOBEX_GINA: secret("globex-gina"),
  };
  const run = async (args: string[]) => {
    const result = await mivu(["init", "--root", project, ...args], env);
    if (result.code !== 0) throw new Error("mivu init " + args.join(" ") + " failed: " + (result.stderr || result.stdout));
    return result.stdout;
  };
  const proposal = join(project, "proposal.json");
  await Bun.write(proposal, await run(["--openapi", join(project, "openapi.json"),
    "--base-url-env", "MIVU_CHATWOOT_URL", "--bearer-token-env", "MIVU_CHATWOOT_TOKEN", "--json"]));
  const registered = [
    await run(["--apply", proposal, ...reads.flatMap((name) => ["--allow", name])]),
    await run(["--apply", proposal, "--allow", writes.reply, "--reviewer-required"]),
    await run(["--apply", proposal, "--allow", writes.status]),
    await run(["--apply", proposal, "--allow", writes.assign]),
  ].join("");

  await Bun.write(join(project, ".mivu", "skill-policy.json"), JSON.stringify({
    schemaVersion: 1, workspaces: {
      acme: [
        { id: "olivia", role: "reviewer", tokenEnv: "MIVU_ACME_OLIVIA", hostTokenEnv: "CHATWOOT_TOKEN_OLIVIA" },
        { id: "alice", role: "contributor", tokenEnv: "MIVU_ACME_ALICE", hostTokenEnv: "CHATWOOT_TOKEN_ALICE" },
        { id: "bob", role: "contributor", tokenEnv: "MIVU_ACME_BOB", hostTokenEnv: "CHATWOOT_TOKEN_BOB" },
      ],
      globex: [
        { id: "gina", role: "reviewer", tokenEnv: "MIVU_GLOBEX_GINA", hostTokenEnv: "CHATWOOT_TOKEN_GINA" },
      ],
    },
  }, null, 2) + "\n");
  const tools = [...reads, ...Object.values(writes)];
  await Bun.write(join(project, ".mivu", "runtime-policy.json"), JSON.stringify({
    schemaVersion: 1, workspaces: { acme: { tools }, globex: { tools } },
  }, null, 2) + "\n");
  return { env: { ...env, MIVU_SKILLS_TOKEN: env.MIVU_ACME_ALICE, MIVU_EVAL_CONTROL_TOKEN: env.MIVU_GLOBEX_GINA,
    MIVU_EVAL_DENIED_TOKEN: env.MIVU_ACME_BOB }, registered };
}
