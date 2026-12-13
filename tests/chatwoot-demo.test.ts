import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { walkthrough } from "./chatwoot-scenario";
import { startFakeChatwoot } from "./chatwoot-fake";
import { configureProject, narrowSpec, parsePlatformToken, platformTokenScript, reads, seedChatwoot, swaggerSha256, swaggerUrl, writes } from "../examples/chatwoot/chatwoot";

test("the seed builds two accounts, inboxes, an administrator and agents, conversations, and per-user tokens through the platform API", async () => {
  const fake = startFakeChatwoot("platform-secret");
  try {
    const seed = await seedChatwoot(fake.url, "platform-secret");
    expect(fake.accounts.map((account) => account.name)).toEqual(["Acme Support", "Globex Help"]);
    expect([...fake.roles.entries()]).toEqual([["1:1", "administrator"], ["1:2", "agent"], ["1:3", "agent"], ["2:4", "administrator"]]);
    expect(fake.inboxes.map((inbox) => [inbox.name, inbox.members])).toEqual([["Billing", [2]], ["Shipping", [3]], ["Support", []]]);
    expect(fake.conversations.filter((entry) => entry.account_id === 1)).toHaveLength(26);
    expect(fake.conversations.filter((entry) => entry.account_id === 1 && entry.inbox_id === 1).map((entry) => entry.display_id))
      .toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    expect(fake.conversations.filter((entry) => entry.account_id === 2)).toHaveLength(4);
    expect(Object.fromEntries(Object.entries(seed.users).map(([name, user]) => [name, user.id]))).toEqual({ olivia: 1, alice: 2, bob: 3, gina: 4 });
    expect(seed.users.alice.token).toBe(fake.users[1].token);
    expect(fake.requests).toContain("POST /platform/api/v1/users/2/token");
  } finally {
    fake.stop();
  }
}, 30_000);

test("the platform app token is read from the Rails runner output and noise around it is ignored", () => {
  expect(platformTokenScript).toContain("PlatformApp.create!");
  const output = "W, [2026-12-13] WARN -- : Skylight disabled\nMIVU_PLATFORM_TOKEN=abcDEF123456789xyz_-\n";
  expect(parsePlatformToken(output)).toBe("abcDEF123456789xyz_-");
  expect(() => parsePlatformToken("ActiveRecord::RecordInvalid")).toThrow("did not print a platform app token");
});

test("narrowing keeps only the demo operations, with string path parameters and one bearer scheme", () => {
  const spec = {
    openapi: "3.1.0", info: { title: "Chatwoot", version: "1" }, servers: [{ url: "https://app.chatwoot.com/" }],
    paths: {
      "/api/v1/accounts/{account_id}/conversations/{conversation_id}/toggle_status": {
        parameters: [{ $ref: "#/components/parameters/account_id" }, { $ref: "#/components/parameters/conversation_id" }],
        post: { operationId: "toggle-status-of-a-conversation", security: [{ userBearerAuth: [] }, { userApiKey: [] }],
          requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/status" } } } } },
      },
      "/platform/api/v1/accounts": { post: { operationId: "create-an-account", security: [{ platformAppBearerAuth: [] }] } },
    },
    components: {
      parameters: {
        account_id: { in: "path", name: "account_id", schema: { type: "integer" }, required: true, description: "The account" },
        conversation_id: { in: "path", name: "conversation_id", schema: { type: "integer" }, required: true },
      },
      schemas: { status: { type: "object", properties: { status: { type: "string" } } } },
      securitySchemes: { userBearerAuth: { type: "http", scheme: "bearer" }, userApiKey: { type: "apiKey", in: "header", name: "api_access_token" } },
    },
  };
  const narrowed = narrowSpec(spec, ["toggle-status-of-a-conversation"]) as any;
  expect(Object.keys(narrowed.paths)).toEqual(["/api/v1/accounts/{account_id}/conversations/{conversation_id}/toggle_status"]);
  const item = narrowed.paths["/api/v1/accounts/{account_id}/conversations/{conversation_id}/toggle_status"];
  expect(item.parameters).toEqual([
    { in: "path", name: "account_id", schema: { type: "string" }, required: true, description: "The account" },
    { in: "path", name: "conversation_id", schema: { type: "string" }, required: true },
  ]);
  expect(item.post.security).toEqual([{ userBearerAuth: [] }]);
  expect(narrowed.components.securitySchemes).toEqual({ userBearerAuth: { type: "http", scheme: "bearer" } });
  expect(narrowed.components.schemas.status).toBeDefined();
  expect(() => narrowSpec(spec, ["missing-operation"])).toThrow("missing-operation");
});

test("against the fake Chatwoot, replies and status changes go through approval and an agent outside the inbox is refused", async () => {
  const fake = startFakeChatwoot("platform-secret");
  const project = await mkdtemp(join(tmpdir(), "mivu-chatwoot-"));
  try {
    const seed = await seedChatwoot(fake.url, "platform-secret");
    const { env, registered } = await configureProject(project, fake.url, seed);
    expect(registered).toContain(writes.reply);
    await walkthrough(project, env);
    expect(fake.conversations[2].status).toBe("resolved");
    expect(fake.conversations[0].messages.at(-1)).toEqual({ content: "Your refund was issued today.", message_type: 1, private: false, sender_id: 2 });
  } finally {
    fake.stop();
    await rm(project, { recursive: true, force: true });
  }
}, 60_000);

const live = Bun.env.MIVU_DOCKER_DEMOS === "1";
if (!live) console.log("Skipping the live Chatwoot demo test: it needs Docker Compose on Linux. Set MIVU_DOCKER_DEMOS=1 to run it (CI does).");

test.skipIf(!live)("the committed openapi.json is Chatwoot's pinned OpenAPI file, narrowed", async () => {
  const response = await fetch(swaggerUrl);
  expect(response.ok).toBe(true);
  const text = await response.text();
  expect(createHash("sha256").update(text).digest("hex")).toBe(swaggerSha256);
  const committed = await Bun.file(join(import.meta.dir, "..", "examples", "chatwoot", "openapi.json")).json();
  expect(narrowSpec(JSON.parse(text), [...reads, ...Object.values(writes)])).toEqual(committed);
}, 30_000);

test.skipIf(!live)("on a live Chatwoot, writes go through approval and Chatwoot refuses an agent outside the inbox", async () => {
  const root = join(import.meta.dir, "..");
  const demo = Bun.spawn([process.execPath, join(root, "examples", "chatwoot", "demo.ts"), "--until-stdin-closes"], {
    cwd: root, stdin: "pipe", stdout: "pipe", stderr: "pipe",
  });
  try {
    let output = "";
    const reader = demo.stdout.getReader();
    while (!output.includes("Press Ctrl+C")) {
      const chunk = await reader.read();
      if (chunk.done) throw new Error("The Chatwoot demo stopped: " + output + await new Response(demo.stderr).text());
      output += new TextDecoder().decode(chunk.value);
    }
    reader.releaseLock();
    const credentials = Object.fromEntries((await Bun.file(join(root, ".demo", "chatwoot", "env.sh")).text())
      .trim().split("\n").map((line) => line.match(/^export (\w+)='(.*)'$/)!.slice(1)));
    await walkthrough(join(root, ".demo", "chatwoot", "project"), credentials);
  } finally {
    demo.stdin.end();
    await demo.exited;
  }
}, 900_000);
