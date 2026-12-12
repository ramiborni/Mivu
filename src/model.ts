import { isRecord, ToolError } from "./http-tool";

export type ModelUsage = { inputTokens: number; outputTokens: number };

function readUsage(payload: unknown): ModelUsage | null {
  if (!isRecord(payload) || !isRecord(payload.usage)) return null;
  const input = payload.usage.prompt_tokens;
  const output = payload.usage.completion_tokens;
  if (typeof input !== "number" || !Number.isSafeInteger(input) || input < 0
    || typeof output !== "number" || !Number.isSafeInteger(output) || output < 0) return null;
  return { inputTokens: input, outputTokens: output };
}

export function openModel(onUsage?: (usage: ModelUsage | null) => void) {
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
        body: JSON.stringify({ ...request, model }),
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

  async function complete(request: Record<string, unknown>) {
    let payload: unknown;
    try {
      payload = await requestCompletion(request);
    } finally {
      onUsage?.(readUsage(payload));
    }
    if (!isRecord(payload) || !Array.isArray(payload.choices) || !isRecord(payload.choices[0])
      || !isRecord(payload.choices[0].message)) {
      throw new ToolError("invalid_model_response", "The model did not return a message.");
    }
    return payload.choices[0].message;
  }

  return { model, complete };
}

export async function selectTool(model: ReturnType<typeof openModel>, messages: unknown[], tools: unknown[]) {
  const message = await model.complete({ messages, tools, tool_choice: "required", parallel_tool_calls: false });
  const calls = message.tool_calls;
  if (!Array.isArray(calls)) throw new ToolError("invalid_model_response", "The model did not request a tool call.");
  if (calls.length !== 1) throw new ToolError("tool_call_limit", "This prototype requires exactly one tool call.");
  const call: unknown = calls[0];
  if (!isRecord(call) || call.type !== "function" || !isRecord(call.function)
    || typeof call.id !== "string" || typeof call.function.name !== "string" || typeof call.function.arguments !== "string") {
    throw new ToolError("invalid_model_response", "The model returned an invalid tool call.");
  }
  let values: unknown;
  try {
    values = JSON.parse(call.function.arguments);
  } catch {
    throw new ToolError("invalid_arguments", "The model's tool arguments must be JSON.");
  }
  if (!isRecord(values)) throw new ToolError("invalid_arguments", "The model's tool arguments must be a JSON object.");
  const args = new Map<string, string>();
  for (const [name, value] of Object.entries(values)) {
    if (typeof value !== "string") throw new ToolError("invalid_arguments", "Tool arguments must be strings.");
    args.set(name, value);
  }
  return { call, name: call.function.name, args };
}
