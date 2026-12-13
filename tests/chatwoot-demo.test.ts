import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { walkthrough } from "./chatwoot-scenario";
import { startFakeChatwoot } from "./chatwoot-fake";
import { configureProject, parsePlatformToken, platformTokenScript, seedChatwoot, swaggerSha256, swaggerUrl, writes } from "../examples/chatwoot/chatwoot";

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

test("the committed openapi.json is Chatwoot's pinned OpenAPI file, unmodified", async () => {
  const bytes = await Bun.file(join(import.meta.dir, "..", "examples", "chatwoot", "openapi.json")).bytes();
  expect(createHash("sha256").update(bytes).digest("hex")).toBe(swaggerSha256);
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

test.skipIf(!live)("Chatwoot still publishes the pinned OpenAPI file at its tag", async () => {
  const response = await fetch(swaggerUrl);
  expect(response.ok).toBe(true);
  expect(createHash("sha256").update(new Uint8Array(await response.arrayBuffer())).digest("hex")).toBe(swaggerSha256);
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
