/**
 * Seeds a Medusa v2 store through its admin API and writes the Mivu project that connects to it.
 * Used by examples/medusa/demo.ts against a live Medusa, and by tests/medusa-demo.test.ts against a fake one.
 * All accounts and passwords are throwaway values for a loopback-only demo.
 */
import { randomBytes } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";

export type SeededOrder = { id: string; displayId: number; email: string; total: number; paymentId: string | null };
export type Seed = { products: number; customers: number; orders: SeededOrder[]; refundReasons: Record<string, string> };

const repoRoot = resolve(import.meta.dir, "..", "..");

async function call(base: string, method: string, path: string, token: string | null, body?: object) {
  let response: Response;
  try {
    response = await fetch(base + path, {
      method,
      headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(60_000),
    });
  } catch (error) {
    throw new Error(`${method} ${path} failed: ${error instanceof Error ? error.message : error}`);
  }
  if (!response.ok) throw new Error(`${method} ${path} returned HTTP ${response.status}: ${await response.text()}`);
  return response.json() as Promise<any>;
}

/** Signs an admin user in with the emailpass provider and returns the JWT. */
export async function signIn(base: string, email: string, password: string): Promise<string> {
  const { token } = await call(base, "POST", "/auth/user/emailpass", null, { email, password });
  if (typeof token !== "string") throw new Error("Medusa sign-in returned no token for " + email);
  return token;
}

const catalog: [string, number][] = [
  ["Linen shirt", 49], ["Wool beanie", 25], ["Canvas tote", 19], ["Leather belt", 39],
  ["Rain jacket", 129], ["Trail socks", 12], ["Denim jacket", 89], ["Cotton hoodie", 59],
];
const firstNames = ["Ada", "Ben", "Chloe", "Dev", "Elena", "Femi", "Grace", "Hugo", "Iris", "Jon",
  "Kemi", "Liam", "Maya", "Noah", "Omar", "Pia", "Quinn", "Rosa", "Sami", "Tara"];
const reasons: [string, string][] = [["damaged", "Item arrived damaged"], ["late_delivery", "Late delivery"], ["goodwill", "Goodwill gesture"]];

/**
 * Creates a sales channel, a USD region with the system payment provider, 8 products, 20 customers, 3 refund
 * reasons and 24 orders (draft order converted to order). Two in three orders are marked paid, which captures
 * a payment that can be refunded; the rest stay unpaid, which keeps them cancellable.
 */
export async function seedStore(base: string, token: string): Promise<Seed> {
  const admin = (method: string, path: string, body?: object) => call(base, method, path, token, body);
  const { sales_channel: channel } = await admin("POST", "/admin/sales-channels", { name: "Mivu demo web store" });
  const { region } = await admin("POST", "/admin/regions", {
    name: "United States", currency_code: "usd", countries: ["us"], payment_providers: ["pp_system_default"],
  });
  const variants: string[] = [];
  for (const [index, [title, amount]] of catalog.entries()) {
    const { product } = await admin("POST", "/admin/products", {
      title, status: "published", options: [{ title: "Size", values: ["One size"] }],
      variants: [{ title: "One size", sku: "MIVU-" + (index + 1), manage_inventory: false, options: { Size: "One size" },
        prices: [{ currency_code: "usd", amount }] }],
      sales_channels: [{ id: channel.id }],
    });
    variants.push(product.variants[0].id);
  }
  const customers: { id: string; email: string }[] = [];
  for (const name of firstNames) {
    const { customer } = await admin("POST", "/admin/customers", {
      email: name.toLowerCase() + "@customers.example.com", first_name: name, last_name: "Shopper",
    });
    customers.push({ id: customer.id, email: customer.email });
  }
  const refundReasons: Record<string, string> = {};
  for (const [code, label] of reasons) {
    const { refund_reason: reason } = await admin("POST", "/admin/refund-reasons", { code, label });
    refundReasons[code] = reason.id;
  }
  const orders: SeededOrder[] = [];
  for (let i = 0; i < 24; i++) {
    const customer = customers[i % customers.length];
    const items = [{ variant_id: variants[i % variants.length], quantity: 1 + (i % 3) },
      ...(i % 4 === 0 ? [{ variant_id: variants[(i + 3) % variants.length], quantity: 1 }] : [])];
    const { draft_order: draft } = await admin("POST", "/admin/draft-orders", {
      email: customer.email, customer_id: customer.id, region_id: region.id, sales_channel_id: channel.id, items,
    });
    const { order } = await admin("POST", `/admin/draft-orders/${draft.id}/convert-to-order`);
    let paymentId: string | null = null;
    if (i % 3 !== 2) {
      const { payment_collection: collection } = await admin("POST", "/admin/payment-collections", { order_id: order.id, amount: order.total });
      await admin("POST", `/admin/payment-collections/${collection.id}/mark-as-paid`, { order_id: order.id });
      const { order: paid } = await admin("GET", `/admin/orders/${order.id}?fields=id,payment_collections.payments.id`);
      paymentId = paid.payment_collections?.flatMap((item: any) => item.payments ?? [])[0]?.id ?? null;
      if (!paymentId) throw new Error("Medusa order " + order.id + " has no payment after it was marked paid.");
    }
    orders.push({ id: order.id, displayId: order.display_id, email: order.email, total: order.total, paymentId });
  }
  return { products: catalog.length, customers: customers.length, orders, refundReasons };
}

/**
 * Fills the placeholders in an evaluation case template with the IDs Medusa generated:
 * "{{order:N}}", "{{payment:N}}" and "{{total:N}}" for the order with display ID N, and "{{reason:code}}".
 * A total replaces its quotes too, so it becomes a JSON number.
 */
export function resolveCases(template: string, seed: Seed): string {
  const order = (display: string) => {
    const found = seed.orders.find((item) => item.displayId === Number(display));
    if (!found) throw new Error("The seed has no order #" + display);
    return found;
  };
  return template
    .replace(/"\{\{total:(\d+)\}\}"/g, (_, n) => String(order(n).total))
    .replace(/\{\{(order|payment|reason):([\w]+)\}\}/g, (_, kind, key) => {
      const value = kind === "order" ? order(key).id : kind === "payment" ? order(key).paymentId : seed.refundReasons[key];
      if (!value) throw new Error(`The seed has no ${kind} for ${key}`);
      return value;
    });
}

export type WorkspaceOptions = {
  project: string;
  base: string;
  /** Medusa JWTs: alice requests, carol reviews, bob is the control workspace's reviewer. */
  tokens: { alice: string; carol: string; bob: string };
  seed: Seed;
};

async function mivu(args: string[], env: Record<string, string>) {
  const child = Bun.spawn([process.execPath, join(repoRoot, "src", "cli.ts"), ...args], {
    cwd: repoRoot, env: { ...Bun.env, ...env }, stdout: "pipe", stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  if (code !== 0) throw new Error(`mivu ${args[0]} failed: ${stderr || stdout}`);
  return stdout;
}

export const tools = ["GetOrders", "GetOrdersId", "GetRefundReasons", "PostOrdersIdCancel", "PostPaymentsIdRefund"];

/**
 * Registers the Medusa operations with `mivu init` (the two writes come back high risk from x-mivu-risk),
 * writes the workspace actors and the resolved evaluation cases, and returns the demo environment.
 * Workspace "store": alice (contributor) requests, carol (reviewer) approves, eve (contributor) has no
 * Medusa account. Workspace "support" is the control workspace, with bob as reviewer.
 */
export async function writeWorkspace({ project, base, tokens, seed }: WorkspaceOptions): Promise<Record<string, string>> {
  await mkdir(project, { recursive: true });
  const example = join(repoRoot, "examples", "medusa");
  await Bun.write(join(project, "openapi.json"), Bun.file(join(example, "openapi.json")));
  const secret = (name: string) => name + "-" + randomBytes(8).toString("hex");
  const env: Record<string, string> = {
    MIVU_MEDUSA_URL: base, MIVU_MEDUSA_TOKEN: tokens.alice,
    MEDUSA_TOKEN_ALICE: tokens.alice, MEDUSA_TOKEN_CAROL: tokens.carol, MEDUSA_TOKEN_BOB: tokens.bob,
    MEDUSA_TOKEN_EVE: "not-a-medusa-token",
    MIVU_STORE_ALICE: secret("store-alice"), MIVU_STORE_CAROL: secret("store-carol"), MIVU_STORE_EVE: secret("store-eve"),
    MIVU_SUPPORT_BOB: secret("support-bob"),
  };
  const proposal = await mivu(["init", "--root", project, "--openapi", join(project, "openapi.json"),
    "--base-url-env", "MIVU_MEDUSA_URL", "--bearer-token-env", "MIVU_MEDUSA_TOKEN", "--json"], env);
  await Bun.write(join(project, "proposal.json"), proposal);
  await mivu(["init", "--root", project, "--apply", join(project, "proposal.json"), ...tools.flatMap((tool) => ["--allow", tool])], env);
  await Bun.write(join(project, ".mivu", "skill-policy.json"), JSON.stringify({
    schemaVersion: 1, workspaces: {
      store: [
        { id: "alice", role: "contributor", tokenEnv: "MIVU_STORE_ALICE", hostTokenEnv: "MEDUSA_TOKEN_ALICE" },
        { id: "carol", role: "reviewer", tokenEnv: "MIVU_STORE_CAROL", hostTokenEnv: "MEDUSA_TOKEN_CAROL" },
        { id: "eve", role: "contributor", tokenEnv: "MIVU_STORE_EVE", hostTokenEnv: "MEDUSA_TOKEN_EVE" },
      ],
      support: [{ id: "bob", role: "reviewer", tokenEnv: "MIVU_SUPPORT_BOB", hostTokenEnv: "MEDUSA_TOKEN_BOB" }],
    },
  }, null, 2) + "\n");
  const template = await Bun.file(join(example, "refund-evaluation.json")).text();
  await Bun.write(join(project, "refund-evaluation.json"), resolveCases(template, seed));
  return { ...env, MIVU_SKILLS_TOKEN: env.MIVU_STORE_ALICE, MIVU_EVAL_CONTROL_TOKEN: env.MIVU_SUPPORT_BOB, MIVU_EVAL_DENIED_TOKEN: env.MIVU_STORE_EVE };
}
