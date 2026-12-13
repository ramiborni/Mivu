import { afterEach, expect, test } from "bun:test";
import { openModel, type ModelUsage } from "../src/model";
import { withEnv } from "./runtime-harness";

type Seen = { body: Record<string, any>; authorization: string | null; path: string };
let server: ReturnType<typeof Bun.serve> | undefined;
afterEach(() => { server?.stop(true); server = undefined; });

/** A Chat Completions endpoint that answers every request with the given usage block. */
function fakeProvider(usage: (n: number) => Record<string, unknown> | undefined) {
  const seen: Seen[] = [];
  server = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    async fetch(request) {
      seen.push({ body: await request.json(), authorization: request.headers.get("authorization"), path: new URL(request.url).pathname });
      const block = usage(seen.length);
      return Response.json({ choices: [{ message: { role: "assistant", content: "ok" } }], ...(block ? { usage: block } : {}) });
    },
  });
  return { url: "http://127.0.0.1:" + server.port + "/api/v1", seen };
}

const ask = { messages: [{ role: "user", content: "hi" }] };

test("OpenRouter configuration: base URL, model and key reach the endpoint; usage cost is reported", async () => {
  const provider = fakeProvider(() => ({ prompt_tokens: 10, completion_tokens: 2, cost: 0.004 }));
  const usages: (ModelUsage | null)[] = [];
  await withEnv({ MIVU_MODEL_PROVIDER: undefined, MIVU_MODEL_BASE_URL: provider.url, MIVU_MODEL: "vendor/small", MIVU_MODEL_API_KEY: "k-1", MIVU_MODEL_MAX_USD: undefined }, async () => {
    const model = openModel((u) => usages.push(u));
    expect(await model.complete(ask)).toEqual({ role: "assistant", content: "ok" });
  });
  expect(provider.seen[0].path).toBe("/api/v1/chat/completions");
  expect(provider.seen[0].authorization).toBe("Bearer k-1");
  expect(provider.seen[0].body.model).toBe("vendor/small");
  expect(provider.seen[0].body.usage).toBeUndefined();
  expect(usages).toEqual([{ inputTokens: 10, outputTokens: 2, costUsd: 0.004 }]);
});

test("Ollama configuration: loopback HTTP with no key sends no Authorization header", async () => {
  const provider = fakeProvider(() => ({ prompt_tokens: 5, completion_tokens: 1 }));
  const usages: (ModelUsage | null)[] = [];
  await withEnv({ MIVU_MODEL_PROVIDER: "chat-completions", MIVU_MODEL_BASE_URL: provider.url, MIVU_MODEL: "qwen3:4b", MIVU_MODEL_API_KEY: undefined, MIVU_MODEL_MAX_USD: undefined }, async () => {
    await openModel((u) => usages.push(u)).complete(ask);
  });
  expect(provider.seen[0].authorization).toBeNull();
  expect(usages).toEqual([{ inputTokens: 5, outputTokens: 1 }]);
});

test("spending cap: asks the provider for cost and refuses the next request once the run reaches the cap", async () => {
  const provider = fakeProvider(() => ({ prompt_tokens: 10, completion_tokens: 2, cost: 0.03 }));
  await withEnv({ MIVU_MODEL_PROVIDER: undefined, MIVU_MODEL_BASE_URL: provider.url, MIVU_MODEL: "m", MIVU_MODEL_API_KEY: "k", MIVU_MODEL_MAX_USD: "0.05" }, async () => {
    const model = openModel();
    await model.complete(ask);               // spent 0.03
    await model.complete(ask);               // spent 0.06, over the cap
    await expect(model.complete(ask)).rejects.toMatchObject({ code: "model_budget_exceeded" });
    // a fresh run starts with its own budget
    await openModel().complete(ask);
  });
  expect(provider.seen.length).toBe(3);
  expect(provider.seen[0].body.usage).toEqual({ include: true });
});

test("spending cap: fails closed when the provider does not report cost", async () => {
  const provider = fakeProvider(() => ({ prompt_tokens: 10, completion_tokens: 2 }));
  await withEnv({ MIVU_MODEL_PROVIDER: undefined, MIVU_MODEL_BASE_URL: provider.url, MIVU_MODEL: "m", MIVU_MODEL_API_KEY: "k", MIVU_MODEL_MAX_USD: "1" }, async () => {
    const model = openModel();
    await expect(model.complete(ask)).rejects.toMatchObject({ code: "model_cost_unreported" });
    await expect(model.complete(ask)).rejects.toMatchObject({ code: "model_cost_unreported" });
  });
  expect(provider.seen.length).toBe(1);
});

test("spending cap: rejects a value that is not a positive amount", async () => {
  for (const value of ["0", "-1", "abc", "1e999"]) {
    await withEnv({ MIVU_MODEL_PROVIDER: undefined, MIVU_MODEL_BASE_URL: "http://127.0.0.1:9/v1", MIVU_MODEL: "m", MIVU_MODEL_MAX_USD: value }, async () => {
      expect(() => openModel()).toThrow(expect.objectContaining({ code: "invalid_model_budget" }));
    });
  }
});

test("spending cap applies only to Chat Completions providers", async () => {
  await withEnv({ MIVU_MODEL_PROVIDER: "codex", MIVU_MODEL_MAX_USD: "1" }, async () => {
    expect(() => openModel()).toThrow(expect.objectContaining({ code: "invalid_model_budget" }));
  });
});
