/**
 * A small webhook receiver for the Gitea demo. It verifies each delivery's `Mivu-Signature`
 * (`t=<unix>,v1=<hex HMAC-SHA256 of "t.body">`), rejects deliveries older than 5 minutes, discards repeated
 * `Mivu-Delivery-Id`s, and prints one JSON line per request.
 *
 *   MIVU_WEBHOOK_SECRET=whsec_... bun examples/gitea/receiver.ts --port 8787
 *
 * MIVU_WEBHOOK_SECRET may hold several secrets separated by commas, for the 24 hours after a rotation.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { parseArgs } from "node:util";

const { values } = parseArgs({ args: Bun.argv.slice(2), options: { port: { type: "string" } } });
const secrets = (Bun.env.MIVU_WEBHOOK_SECRET ?? "").split(",").map((item) => item.trim()).filter(Boolean);
if (!secrets.length) {
  console.error("Set MIVU_WEBHOOK_SECRET to the secret `mivu destination add` printed.");
  process.exit(1);
}
const toleranceSeconds = 300;
const seen = new Set<string>();

/** True when one of the `v1` values is the HMAC of `t.body` under one of the secrets. */
function verify(header: string | null, body: string, keys: string[], now = Date.now()) {
  const parts = (header ?? "").split(",").map((part) => part.trim().split("="));
  const t = Number(parts.find(([key]) => key === "t")?.[1]);
  if (!Number.isInteger(t) || Math.abs(now / 1000 - t) > toleranceSeconds) return false;
  const given = parts.filter(([key]) => key === "v1").map(([, value]) => Buffer.from(value ?? ""));
  return keys.some((key) => {
    const expected = Buffer.from(createHmac("sha256", key).update(t + "." + body).digest("hex"));
    return given.some((value) => value.length === expected.length && timingSafeEqual(value, expected));
  });
}

const print = (line: object) => console.log(JSON.stringify(line));
const server = Bun.serve({
  hostname: "127.0.0.1", port: Number(values.port ?? 0),
  async fetch(request) {
    if (request.method !== "POST") return new Response(null, { status: 405 });
    const body = await request.text();
    const deliveryId = request.headers.get("mivu-delivery-id");
    if (!deliveryId || !verify(request.headers.get("mivu-signature"), body, secrets)) {
      print({ received: "rejected", reason: "bad or stale signature", deliveryId });
      return new Response(null, { status: 401 });
    }
    if (seen.has(deliveryId)) {
      print({ received: "duplicate", deliveryId });
      return new Response(null, { status: 200 });
    }
    seen.add(deliveryId);
    const event = JSON.parse(body);
    print({ received: "verified", deliveryId, event: event.event, workspace: event.workspace,
      ...(event.action ? { action: event.action } : {}),
      ...(event.job ? { job: event.job, automation: event.automation, notification: event.notification,
        approvedBy: event.approvedBy, proposedActionIds: event.proposedActionIds } : {}) });
    return new Response(null, { status: 200 });
  },
});
console.error(`Listening on http://127.0.0.1:${server.port}/hook`);
