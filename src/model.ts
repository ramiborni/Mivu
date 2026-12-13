import { isRecord, ToolError } from "./http-tool";
import { openCliModel } from "./model-cli";

export type ModelUsage = { inputTokens: number; outputTokens: number; costUsd?: number };
export type Model = { model: string; complete(request: Record<string, unknown>): Promise<Record<string, unknown>> };
const providers = ["chat-completions", "claude-code", "codex"] as const;

function readUsage(payload: unknown): ModelUsage | null {
  if (!isRecord(payload) || !isRecord(payload.usage)) return null;
  const input = payload.usage.prompt_tokens;
  const output = payload.usage.completion_tokens;
  if (typeof input !== "number" || !Number.isSafeInteger(input) || input < 0
    || typeof output !== "number" || !Number.isSafeInteger(output) || output < 0) return null;
  const cost = payload.usage.cost;
  return typeof cost === "number" && Number.isFinite(cost) && cost >= 0
    ? { inputTokens: input, outputTokens: output, costUsd: cost }
    : { inputTokens: input, outputTokens: output };
}

/** Reads MIVU_MODEL_MAX_USD, the spending cap for one run, or null when it is unset. */
function readBudget(): number | null {
  const raw = Bun.env.MIVU_MODEL_MAX_USD?.trim();
  if (!raw) return null;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    throw new ToolError("invalid_model_budget", "Set MIVU_MODEL_MAX_USD to a positive amount in US dollars.");
  }
  return value;
}

/**
 * Opens the configured model. MIVU_MODEL_PROVIDER selects a Chat Completions endpoint (default) or an
 * installed Claude Code or Codex CLI, which use their own saved sign-in.
 */
export function openModel(onUsage?: (usage: ModelUsage | null) => void): Model {
  const provider = Bun.env.MIVU_MODEL_PROVIDER?.trim() || "chat-completions";
  if (!(providers as readonly string[]).includes(provider)) {
    throw new ToolError("invalid_model_provider", "Set MIVU_MODEL_PROVIDER to chat-completions, claude-code, or codex.");
  }
  const budget = readBudget();
  if (provider === "claude-code" || provider === "codex") {
    if (budget !== null) {
      throw new ToolError("invalid_model_budget", "MIVU_MODEL_MAX_USD applies only to Chat Completions providers.");
    }
    return openCliModel(provider, Bun.env.MIVU_MODEL?.trim() || undefined, onUsage);
  }
  return openChatCompletions(budget, onUsage);
}

function openChatCompletions(budget: number | null, onUsage?: (usage: ModelUsage | null) => void): Model {
  const model = Bun.env.MIVU_MODEL;
  let endpoint: URL;
  try {
    endpoint = new URL(Bun.env.MIVU_MODEL_BASE_URL ?? "");
  } catch {
    throw new ToolError("missing_model_configuration", "Set MIVU_MODEL_BASE_URL and MIVU_MODEL.");
  }
  if (!model) throw new ToolError("missing_model_configuration", "Set MIVU_MODEL_BASE_URL and MIVU_MODEL.");
  const loopback = endpoint.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname);
  if ((!loopback && endpoint.protocol !== "https:") || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new ToolError("invalid_model_endpoint", "Use an HTTPS base URL or a loopback HTTP base URL.");
  }
  endpoint.pathname = endpoint.pathname.replace(/\/+$/, "") + "/chat/completions";
  const key = Bun.env.MIVU_MODEL_API_KEY;
  const headers = new Headers({ "Content-Type": "application/json" });
  if (key) headers.set("Authorization", "Bearer " + key);

  async function requestCompletion(request: Record<string, unknown>): Promise<unknown> {
    let response: Response;
    try {
      response = await fetch(endpoint, {
        method: "POST", headers, redirect: "manual", signal: AbortSignal.timeout(30_000),
        // OpenRouter reports each request's cost in usage.cost when asked to.
        body: JSON.stringify(budget === null ? { ...request, model } : { ...request, model, usage: { include: true } }),
      });
    } catch {
      throw new ToolError("model_unreachable", "The configured model provider did not return a response.");
    }
    if (!response.ok) throw new ToolError("model_error", "The model provider rejected the request.", response.status);
    try {
      return await response.json();
    } catch {
      throw new ToolError("invalid_model_response", "The model provider returned invalid JSON.");
    }
  }

  // Spending for this run. The cap is checked before each request, so the request that crosses it
  // completes and the next one is refused.
  let spentUsd = 0;
  let costUnreported = false;

  async function complete(request: Record<string, unknown>) {
    if (budget !== null) {
      if (costUnreported) throw new ToolError("model_cost_unreported", "The model provider did not report cost, so MIVU_MODEL_MAX_USD cannot be enforced.");
      if (spentUsd >= budget) throw new ToolError("model_budget_exceeded", "This run reached its MIVU_MODEL_MAX_USD spending cap.");
    }
    let payload: unknown;
    let usage: ModelUsage | null = null;
    try {
      payload = await requestCompletion(request);
    } finally {
      usage = readUsage(payload);
      onUsage?.(usage);
    }
    if (budget !== null) {
      if (usage?.costUsd === undefined) {
        costUnreported = true;
        throw new ToolError("model_cost_unreported", "The model provider did not report cost, so MIVU_MODEL_MAX_USD cannot be enforced.");
      }
      spentUsd += usage.costUsd;
    }
    if (!isRecord(payload) || !Array.isArray(payload.choices) || !isRecord(payload.choices[0])
      || !isRecord(payload.choices[0].message)) {
      throw new ToolError("invalid_model_response", "The model did not return a message.");
    }
    return payload.choices[0].message;
  }

  return { model, complete };
}
