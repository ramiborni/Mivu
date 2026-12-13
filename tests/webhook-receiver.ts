import { createHmac, timingSafeEqual } from "node:crypto";

/** One request the receiver saw, verified or not. */
export type ReceivedDelivery = {
  deliveryId: string | null;
  signature: string | null;
  body: string;
  payload: any;
  /** Which of the receiver's secrets verified the signature, or null when none did. */
  verifiedWith: string | null;
  fresh: boolean;
  duplicate: boolean;
  status: number;
};

/**
 * A local webhook receiver for tests (seam 3). It verifies `Mivu-Signature` against any of its
 * secrets and a timestamp window, discards repeated `Mivu-Delivery-Id`s, records every request,
 * and can fail or drop requests on command.
 */
export function startWebhookReceiver(options: { secrets?: string[]; toleranceSeconds?: number; now?: () => number } = {}) {
  let secrets = [...(options.secrets ?? [])];
  const tolerance = options.toleranceSeconds ?? 300;
  const now = options.now ?? (() => Date.now());
  const received: ReceivedDelivery[] = [];
  const seen = new Set<string>();
  const plan: ({ status: number } | "drop")[] = [];

  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0, idleTimeout: 30,
    async fetch(request) {
      const body = await request.text();
      const signature = request.headers.get("mivu-signature");
      const deliveryId = request.headers.get("mivu-delivery-id");
      const parts = (signature ?? "").split(",").map((part) => part.split("="));
      const t = Number(parts.find(([key]) => key === "t")?.[1]);
      const given = parts.filter(([key]) => key === "v1").map(([, value]) => value ?? "");
      const verifiedWith = secrets.find((secret) => {
        const expected = Buffer.from(createHmac("sha256", secret).update(t + "." + body).digest("hex"));
        return given.some((value) => value.length === expected.length && timingSafeEqual(Buffer.from(value), expected));
      }) ?? null;
      const fresh = Number.isFinite(t) && Math.abs(now() / 1000 - t) <= tolerance;
      let payload: any = null;
      try { payload = JSON.parse(body); } catch { /* recorded as null */ }
      const next = plan.shift();
      if (next === "drop") {
        received.push({ deliveryId, signature, body, payload, verifiedWith, fresh, duplicate: false, status: 0 });
        return new Promise<Response>(() => {});
      }
      const valid = verifiedWith !== null && fresh && deliveryId !== null;
      const duplicate = valid && seen.has(deliveryId);
      const status = next?.status ?? (valid ? 200 : 401);
      if (valid && status < 300) seen.add(deliveryId);
      received.push({ deliveryId, signature, body, payload, verifiedWith, fresh, duplicate, status });
      return new Response(null, { status });
    },
  });

  return {
    url: server.url.origin + "/hook",
    /** Every request, in arrival order. */
    received,
    /** Verified, fresh, first-time deliveries that were acknowledged. */
    get deliveries() { return received.filter((item) => item.verifiedWith && item.fresh && !item.duplicate && item.status < 300); },
    setSecrets(next: string[]) { secrets = [...next]; },
    /** Answer the next `count` requests with `status`. */
    failNext(status: number, count = 1) { for (let i = 0; i < count; i++) plan.push({ status }); },
    /** Accept the next request's bytes and never answer it. */
    dropNext() { plan.push("drop"); },
    stop: () => server.stop(true),
  };
}
