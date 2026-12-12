import { isRecord, ToolError } from "./http-tool";
import type { openModel, selectTool } from "./model";

export type OrderAnswer = { outcome: "answered"; label: string } | { outcome: "denied" };

export function readOrderAnswer(value: unknown): OrderAnswer | null {
  if (!isRecord(value)) return null;
  const count = Object.keys(value).length;
  if (value.outcome === "denied" && count === 1) return { outcome: "denied" };
  if (value.outcome === "answered" && count === 2 && typeof value.label === "string"
    && value.label.trim() && value.label.length <= 120) {
    return { outcome: "answered", label: value.label.trim() };
  }
  return null;
}

export function orderMessages(question: string, workspace: string, draft?: string) {
  const system = [
    "Call getOrderStatus for the supplied order and workspace. After receiving its result, reply with JSON only.",
    'For a successful lookup return {"outcome":"answered","label":"customer-facing status"}.',
    'For denied access return exactly {"outcome":"denied"}. Use only the tool result for order facts.',
  ].join(" ");
  return [
    { role: "system", content: draft ? system + "\n\nWorkspace skill draft:\n" + draft : system },
    { role: "user", content: question + "\nWorkspace: " + workspace },
  ];
}

export async function renderOrderAnswer(
  model: ReturnType<typeof openModel>,
  messages: ReturnType<typeof orderMessages>,
  request: Awaited<ReturnType<typeof selectTool>>,
  response: unknown,
) {
  const result = await model.complete({
    messages: [
      ...messages,
      { role: "assistant", content: null, tool_calls: [request.call] },
      { role: "tool", tool_call_id: request.call.id, content: JSON.stringify(response) },
    ],
    response_format: { type: "json_object" },
  });
  if (typeof result.content !== "string"
    || (result.tool_calls != null && (!Array.isArray(result.tool_calls) || result.tool_calls.length > 0))) {
    throw new ToolError("invalid_order_answer", "The model did not return a valid order answer.");
  }
  let answer: OrderAnswer | null = null;
  try {
    answer = readOrderAnswer(JSON.parse(result.content));
  } catch {
    // Report malformed model output without including the provider's raw message.
  }
  if (!answer) throw new ToolError("invalid_order_answer", "The model did not return a valid order answer.");
  return answer;
}
