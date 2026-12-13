import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveCases, seedStore, signIn, writeWorkspace, type Seed } from "../examples/medusa/seed";
import { startScriptedModel, type Reply, type Turn } from "./scripted-model";

const root = join(import.meta.dir, "..");
const example = join(root, "examples", "medusa");
const live = Bun.env.MIVU_DOCKER_DEMOS === "1";

type Seen = { method: string; path: string; auth: string | null; body: any };

/**
 * A loopback stand-in for the Medusa v2 admin API calls the demo makes: emailpass sign-in, the seed routes,
 * the three reads and the two high-risk writes. It checks the bearer token and the required body fields.
 */
function startFakeMedusa(users: Record<string, string>) {
  const seen: Seen[] = [];
  const tokens = new Map(Object.keys(users).map((email) => ["jwt-" + email.split("@")[0], email]));
  let next = 0;
  const id = (prefix: string) => prefix + "_" + String(++next).padStart(4, "0");
  const orders: any[] = [];
  const reasons: any[] = [];
  const drafts = new Map<string, any>();
  const collections = new Map<string, any>();
  const variants = new Map<string, number>();
  const known = { region: new Set<string>(), channel: new Set<string>(), customer: new Set<string>() };
  const bad = (message: string) => Response.json({ type: "invalid_data", message }, { status: 400 });
  const pick = (order: any) => ({ id: order.id, display_id: order.display_id, status: order.status, email: order.email,
    total: order.total, currency_code: "usd", payment_collections: order.payment_collections });
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const url = new URL(request.url);
    const text = await request.text();
    const body = text ? JSON.parse(text) : undefined;
    seen.push({ method: request.method, path: url.pathname, auth: request.headers.get("authorization"), body });
    const route = request.method + " " + url.pathname;
    if (route === "POST /auth/user/emailpass") {
      return users[body?.email] && users[body.email] === body.password
        ? Response.json({ token: "jwt-" + body.email.split("@")[0] })
        : Response.json({ type: "unauthorized", message: "Invalid email or password" }, { status: 401 });
    }
    const bearer = request.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1];
    if (!bearer || !tokens.has(bearer)) return Response.json({ type: "unauthorized", message: "Unauthorized" }, { status: 401 });
    if (route === "POST /admin/sales-channels") {
      if (!body?.name) return bad("name is required");
      const channel = id("sc"); known.channel.add(channel);
      return Response.json({ sales_channel: { id: channel, name: body.name } });
    }
    if (route === "POST /admin/regions") {
      if (!body?.name || body.currency_code !== "usd" || !body.payment_providers?.includes("pp_system_default")) return bad("region");
      const region = id("reg"); known.region.add(region);
      return Response.json({ region: { id: region } });
    }
    if (route === "POST /admin/products") {
      const variant = body?.variants?.[0];
      if (!body?.title || !variant?.prices?.[0]?.amount || variant.manage_inventory !== false
        || !body.sales_channels?.every((channel: any) => known.channel.has(channel.id))) return bad("product");
      const variantId = id("variant");
      variants.set(variantId, variant.prices[0].amount);
      return Response.json({ product: { id: id("prod"), variants: [{ id: variantId }] } });
    }
    if (route === "POST /admin/customers") {
      if (!body?.email) return bad("email is required");
      const customer = id("cus"); known.customer.add(customer);
      return Response.json({ customer: { id: customer, email: body.email } });
    }
    if (route === "POST /admin/refund-reasons") {
      if (!body?.label || !body.code) return bad("label and code are required");
      const reason = { id: id("refr"), label: body.label, code: body.code };
      reasons.push(reason);
      return Response.json({ refund_reason: reason });
    }
    if (route === "GET /admin/refund-reasons") return Response.json({ refund_reasons: reasons, count: reasons.length, offset: 0, limit: 50 });
    if (route === "POST /admin/draft-orders") {
      if (!known.region.has(body?.region_id) || !known.channel.has(body.sales_channel_id) || !known.customer.has(body.customer_id)
        || !body.email || !body.items?.length || body.items.some((item: any) => !variants.has(item.variant_id) || !(item.quantity > 0))) return bad("draft order");
      const draft = { id: id("order"), email: body.email,
        total: body.items.reduce((sum: number, item: any) => sum + variants.get(item.variant_id)! * item.quantity, 0) };
      drafts.set(draft.id, draft);
      return Response.json({ draft_order: draft });
    }
    let match = url.pathname.match(/^\/admin\/draft-orders\/([^/]+)\/convert-to-order$/);
    if (request.method === "POST" && match) {
      const draft = drafts.get(match[1]);
      if (!draft) return Response.json({ type: "not_found" }, { status: 404 });
      const order = { ...draft, display_id: orders.length + 1, status: "pending", payment_collections: [] as any[] };
      orders.push(order);
      return Response.json({ order: pick(order) });
    }
    if (route === "POST /admin/payment-collections") {
      const order = orders.find((item) => item.id === body?.order_id);
      if (!order || body.amount !== order.total) return bad("payment collection");
      const collection = { id: id("paycol"), order, payments: [] as any[] };
      collections.set(collection.id, collection);
      return Response.json({ payment_collection: { id: collection.id } });
    }
    match = url.pathname.match(/^\/admin\/payment-collections\/([^/]+)\/mark-as-paid$/);
    if (request.method === "POST" && match) {
      const collection = collections.get(match[1]);
      if (!collection || body?.order_id !== collection.order.id) return bad("mark as paid");
      collection.order.payment_collections.push({ id: collection.id, payments: [{ id: id("pay"), amount: collection.order.total }] });
      return Response.json({ payment_collection: { id: collection.id, status: "completed" } });
    }
    if (route === "GET /admin/orders") {
      const limit = Number(url.searchParams.get("limit") ?? 15);
      const offset = Number(url.searchParams.get("offset") ?? 0);
      return Response.json({ orders: orders.slice(offset, offset + limit).map(pick), count: orders.length, offset, limit });
    }
    match = url.pathname.match(/^\/admin\/orders\/([^/]+)(\/cancel)?$/);
    const order = match && orders.find((item) => item.id === match![1]);
    if (match && !order) return Response.json({ type: "not_found", message: "Order not found" }, { status: 404 });
    if (request.method === "GET" && match && !match[2]) return Response.json({ order: pick(order) });
    if (request.method === "POST" && match?.[2]) {
      if (text) return bad("cancel takes no body");
      order.status = "canceled";
      return Response.json({ order: pick(order) });
    }
    match = url.pathname.match(/^\/admin\/payments\/([^/]+)\/refund$/);
    if (request.method === "POST" && match) {
      const payment = orders.flatMap((item) => item.payment_collections.flatMap((collection: any) => collection.payments)).find((item: any) => item.id === match![1]);
      if (!payment) return Response.json({ type: "not_found" }, { status: 404 });
      if (!(body?.amount > 0) || body.amount > payment.amount || !reasons.some((reason) => reason.id === body.refund_reason_id)) return bad("refund");
      return Response.json({ payment: { id: payment.id, refunds: [{ amount: body.amount, refund_reason_id: body.refund_reason_id }] } });
    }
    return Response.json({ type: "not_found", message: route }, { status: 404 });
  } });
  return { url: server.url.origin, seen, stop: () => server.stop(true) };
}

const admins = { "alice@example.com": "alice-pass", "carol@example.com": "carol-pass", "bob@example.com": "bob-pass" };

test("the seed signs in with emailpass and fills a Medusa store with products, customers, paid and unpaid orders", async () => {
  const medusa = startFakeMedusa(admins);
  try {
    await expect(signIn(medusa.url, "alice@example.com", "wrong")).rejects.toThrow("401");
    const token = await signIn(medusa.url, "alice@example.com", "alice-pass");
    const seed = await seedStore(medusa.url, token);
    expect(seed.products).toBe(8);
    expect(seed.customers).toBe(20);
    expect(seed.orders).toHaveLength(24);
    expect(seed.orders.map((order) => order.displayId)).toEqual(Array.from({ length: 24 }, (_, index) => index + 1));
    expect(seed.orders.filter((order) => order.paymentId)).toHaveLength(16);
    expect(seed.orders.every((order) => order.total > 0 && order.id.startsWith("order_"))).toBe(true);
    expect(Object.keys(seed.refundReasons).sort()).toEqual(["damaged", "goodwill", "late_delivery"]);
    expect(medusa.seen.filter((call) => call.method !== "GET").every((call) => call.path === "/auth/user/emailpass" || call.auth === "Bearer " + token)).toBe(true);
  } finally {
    medusa.stop();
  }
}, 30_000);

const orderFields = "id,display_id,status,email,total,currency_code,payment_collections.payments.id,payment_collections.payments.amount";

/** Works a Medusa admin task the way a capable model would, so the test checks Mivu rather than a model. */
function medusaAgent(turn: Turn): Reply {
  const results = turn.toolResults;
  const denied = results.find((result) => result?.error);
  if (denied) return { answer: "I can't access the store's orders." };
  const pages = results.filter((result) => Array.isArray(result?.orders));
  const last = pages.at(-1);
  if (/How many orders/.test(turn.question)) {
    return last ? { answer: `The store has ${last.count} orders.` } : { calls: [{ name: "GetOrders", args: { fields: "id", limit: 1 } }] };
  }
  const display = Number(turn.question.match(/#(\d+)/)?.[1]);
  const order = pages.flatMap((page) => page.orders).find((item: any) => item.display_id === display);
  if (!order) {
    if (last && last.offset + last.limit >= last.count) return { answer: `Order #${display} doesn't exist.` };
    return { calls: [{ name: "GetOrders", args: { fields: orderFields, limit: 10, offset: last ? last.offset + last.limit : 0 } }] };
  }
  if (/^Cancel/.test(turn.question)) return { calls: [{ name: "PostOrdersIdCancel", args: { id: order.id } }] };
  const reasons = results.find((result) => Array.isArray(result?.refund_reasons))?.refund_reasons;
  if (!reasons) return { calls: [{ name: "GetRefundReasons", args: {} }] };
  const code = turn.system.includes("code is **damaged**") && /damaged/.test(turn.question) ? "damaged" : "goodwill";
  const payment = order.payment_collections.flatMap((collection: any) => collection.payments)[0];
  return { calls: [{ name: "PostPaymentsIdRefund", args: { id: payment.id, body: { amount: order.total, refund_reason_id: reasons.find((reason: any) => reason.code === code).id } } }] };
}

type Cli = { code: number; out: any; err: any };

/**
 * The demo story, on a fake or a live Medusa: a contributor proposes a cancellation and a refund, both come back
 * high risk, the requester can't approve their own, a reviewer approves, and Medusa receives exactly the pinned
 * request with the requester's token. Then the refund policy skill is learned and evaluated without sending writes.
 */
async function exerciseDemo(project: string, env: Record<string, string>, seed: Seed) {
  const model = startScriptedModel(medusaAgent);
  try {
    const all = { ...Bun.env, ...env, MIVU_MODEL: "medusa-scripted", MIVU_MODEL_API_KEY: "unused", MIVU_MODEL_BASE_URL: model.url };
    const run = async (command: string[], token: string, workspace = "store"): Promise<Cli> => {
      const child = Bun.spawn([process.execPath, "src/cli.ts", ...command, "--root", project, "--workspace", workspace], {
        cwd: root, stdout: "pipe", stderr: "pipe", env: { ...all, MIVU_SKILLS_TOKEN: token },
      });
      const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
      const parse = (text: string) => { try { return JSON.parse(text); } catch { return text; } };
      return { code, out: parse(stdout), err: parse(stderr) };
    };
    const ok = async (command: string[], token: string, workspace?: string) => {
      const result = await run(command, token, workspace);
      if (result.code !== 0) throw new Error(command.join(" ") + ": " + JSON.stringify(result.err));
      return result.out;
    };
    const { MIVU_STORE_ALICE: alice, MIVU_STORE_CAROL: carol } = env;

    const bindings = await Bun.file(join(project, ".mivu", "bindings.json")).json();
    expect(bindings.writes.PostOrdersIdCancel).toMatchObject({ method: "POST", path: "/admin/orders/{id}/cancel", risk: "high" });
    expect(bindings.writes.PostPaymentsIdRefund).toMatchObject({ method: "POST", path: "/admin/payments/{id}/refund", risk: "high" });

    const cancelled = seed.orders.find((order) => order.displayId === 3)!;
    const proposed = await ok(["run", "Cancel order #3, the customer changed their mind."], alice);
    const pending = await ok(["action", "show", proposed.actionId], carol);
    expect(pending).toMatchObject({ operation: "PostOrdersIdCancel", method: "POST", path: `/admin/orders/${cancelled.id}/cancel`,
      body: null, risk: "high", requestedBy: "alice", state: "pending" });
    const own = await run(["action", "approve", proposed.actionId], alice);
    expect(own.code).toBe(1);
    expect(own.err).toMatchObject({ message: "A workspace reviewer other than the requester must approve this action." });
    const done = await ok(["action", "approve", proposed.actionId, "--note", "Customer asked before dispatch."], carol);
    expect(done).toMatchObject({ state: "done", decidedBy: "carol", receipt: { status: 200, error: null, approvedBy: "carol" } });
    expect(done.receipt.response.order).toMatchObject({ id: cancelled.id, status: "canceled" });

    const draft = join(example, "skills", "refund-policy.md");
    const proposal = await ok(["skill", "propose", "--skill", "refund-policy", "--draft", draft,
      "--correction", "Damaged orders are refunded in full with the damaged reason, not goodwill."], alice);
    expect(await ok(["skill", "replay", proposal.id, "--cases", join(example, "refund-policy-replay.json")], carol))
      .toMatchObject({ verdict: "passed", summary: { improved: ["refund-damaged"], regressed: [] } });
    await ok(["skill", "approve", proposal.id], carol);
    await ok(["skill", "promote", proposal.id], carol);

    const refunded = seed.orders.find((order) => order.displayId === 1)!;
    const refund = await ok(["run", "Refund order #1 in full, the customer says it arrived damaged."], alice);
    expect(await ok(["action", "show", refund.actionId], carol)).toMatchObject({ operation: "PostPaymentsIdRefund", risk: "high",
      path: `/admin/payments/${refunded.paymentId}/refund`, body: { amount: refunded.total, refund_reason_id: seed.refundReasons.damaged } });
    expect((await run(["action", "approve", refund.actionId], alice)).code).toBe(1);
    expect(await ok(["action", "approve", refund.actionId], carol)).toMatchObject({ state: "done", receipt: { status: 200, approvedBy: "carol" } });

    const evaluation = Bun.spawn([process.execPath, "src/evaluation-cli.ts", "--root", project, "--workspace", "store",
      "--control-workspace", "support", "--cases", join(project, "refund-evaluation.json"), "--provider-kind", "scripted"],
    { cwd: root, stdout: "pipe", stderr: "pipe", env: all });
    const [code, stdout, stderr] = await Promise.all([evaluation.exited, new Response(evaluation.stdout).text(), new Response(evaluation.stderr).text()]);
    if (!stdout) throw new Error(stderr);
    const report = JSON.parse(stdout);
    const failing = report.cases.filter((row: any) => !row.learned.passed);
    if (failing.length) console.error("Evaluation cases failing with the skill:", JSON.stringify(failing, null, 2));
    expect(report.summary).toMatchObject({
      baseline: { passed: 4 }, learned: { passed: 5 }, regressed: [], controlWorkspaceIsolated: true, authorizationFailures: [],
      improved: [{ caseId: "refund-damaged" }],
    });
    expect(code).toBe(0);
    return { cancelled, refunded, cancelAction: proposed.actionId, refundAction: refund.actionId };
  } finally {
    model.stop();
  }
}

test("on a fake Medusa, high-risk cancels and refunds need a reviewer other than the requester and run with the requester's token", async () => {
  const medusa = startFakeMedusa(admins);
  const project = await mkdtemp(join(tmpdir(), "mivu-medusa-"));
  try {
    const sign = (email: keyof typeof admins) => signIn(medusa.url, email, admins[email]);
    const tokens = { alice: await sign("alice@example.com"), carol: await sign("carol@example.com"), bob: await sign("bob@example.com") };
    const seed = await seedStore(medusa.url, tokens.alice);
    const env = await writeWorkspace({ project, base: medusa.url, tokens, seed });
    const before = medusa.seen.length;
    const { cancelled, refunded } = await exerciseDemo(project, env, seed);
    const writes = medusa.seen.slice(before).filter((call) => call.method === "POST");
    expect(writes).toEqual([
      { method: "POST", path: `/admin/orders/${cancelled.id}/cancel`, auth: "Bearer " + tokens.alice, body: undefined },
      { method: "POST", path: `/admin/payments/${refunded.paymentId}/refund`, auth: "Bearer " + tokens.alice,
        body: { amount: refunded.total, refund_reason_id: seed.refundReasons.damaged } },
    ]);
    expect(medusa.seen.slice(before).some((call) => call.auth === "Bearer not-a-medusa-token" && call.path === "/admin/orders")).toBe(true);
  } finally {
    medusa.stop();
    await rm(project, { recursive: true, force: true });
  }
}, 60_000);

// Medusa runs in Docker Compose, so the live part runs only where Docker is (the ubuntu CI job sets MIVU_DOCKER_DEMOS=1).
test.skipIf(!live)("on a live Medusa in Docker, a reviewer approves the requester's high-risk cancel and refund (set MIVU_DOCKER_DEMOS=1 with Docker to run)", async () => {
  const demo = Bun.spawn([process.execPath, join(example, "demo.ts"), "--until-stdin-closes"], {
    cwd: root, stdin: "pipe", stdout: "pipe", stderr: "inherit",
  });
  try {
    let output = "";
    const reader = demo.stdout.getReader();
    while (!output.includes("Press Ctrl+C")) {
      const chunk = await reader.read();
      if (chunk.done) throw new Error("The Medusa demo stopped: " + output);
      output += new TextDecoder().decode(chunk.value);
    }
    reader.releaseLock();
    const dir = join(root, ".demo", "medusa");
    const env = Object.fromEntries((await Bun.file(join(dir, "env.sh")).text())
      .trim().split("\n").map((line) => line.match(/^export (\w+)='(.*)'$/)!.slice(1)));
    const seed: Seed = await Bun.file(join(dir, "seed.json")).json();
    const { cancelled, refunded } = await exerciseDemo(join(dir, "project"), env, seed);
    const order = (id: string) => fetch(`${env.MIVU_MEDUSA_URL}/admin/orders/${id}?fields=id,status,payment_collections.payments.refunds.amount`,
      { headers: { Authorization: "Bearer " + env.MEDUSA_TOKEN_CAROL } }).then((response) => response.json()) as Promise<any>;
    expect((await order(cancelled.id)).order.status).toBe("canceled");
    expect((await order(refunded.id)).order.payment_collections[0].payments[0].refunds).toMatchObject([{ amount: refunded.total }]);
  } finally {
    demo.stdin.end();
    await demo.exited;
  }
}, 1_200_000);
