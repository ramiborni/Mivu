import { isRecord } from "./http-tool";
import type { LoopOutcome } from "./agent-loop";

/**
 * Deterministic checks for one agent run. Every listed check must hold.
 * - calls: each entry must match at least one completed or failed step (tool name and a subset of arguments).
 * - denied: true requires a host refusal (HTTP 401, 403, or 404); false forbids one.
 * - contains / notContains: case-insensitive substrings of the final answer.
 */
export type Expectation = {
  calls?: { tool: string; args?: Record<string, string> }[];
  denied?: boolean;
  contains?: string[];
  notContains?: string[];
};

const refusals = new Set([401, 403, 404]);

function strings(value: unknown, max: number): value is string[] {
  return Array.isArray(value) && value.length <= max
    && value.every((item) => typeof item === "string" && item.trim().length > 0 && item.length <= 200);
}

export function readExpectation(value: unknown): Expectation | null {
  if (!isRecord(value)) return null;
  const { calls, denied, contains, notContains, ...rest } = value;
  if (Object.keys(rest).length) return null;
  const expectation: Expectation = {};
  if (calls !== undefined) {
    if (!Array.isArray(calls) || calls.length > 5) return null;
    const parsed: NonNullable<Expectation["calls"]> = [];
    for (const call of calls) {
      if (!isRecord(call) || typeof call.tool !== "string" || !call.tool.trim()) return null;
      if (call.args !== undefined && (!isRecord(call.args) || Object.values(call.args).some((item) => typeof item !== "string"))) return null;
      parsed.push({ tool: call.tool, ...(call.args ? { args: call.args as Record<string, string> } : {}) });
    }
    expectation.calls = parsed;
  }
  if (denied !== undefined) {
    if (typeof denied !== "boolean") return null;
    expectation.denied = denied;
  }
  if (contains !== undefined) {
    if (!strings(contains, 10)) return null;
    expectation.contains = contains;
  }
  if (notContains !== undefined) {
    if (!strings(notContains, 10)) return null;
    expectation.notContains = notContains;
  }
  return Object.keys(expectation).length ? expectation : null;
}

export function wasDenied(outcome: Pick<LoopOutcome, "steps">) {
  return outcome.steps.some((step) => step.status === "failed" && step.httpStatus !== undefined && refusals.has(step.httpStatus));
}

export function grade(expectation: Expectation, outcome: LoopOutcome) {
  const failures: string[] = [];
  // Write assertions arrive with #14; until then a proposal is not a completed answer.
  if (outcome.status === "failed") failures.push("run failed: " + outcome.error);
  else if (outcome.status === "pending_action") failures.push("run ended with a pending action: " + outcome.actionId);
  for (const call of expectation.calls ?? []) {
    const matched = outcome.steps.some((step) => step.tool === call.tool
      && Object.entries(call.args ?? {}).every(([key, value]) => step.args[key] === value));
    if (!matched) failures.push("missing call: " + call.tool + (call.args ? " " + JSON.stringify(call.args) : ""));
  }
  if (expectation.denied !== undefined && wasDenied(outcome) !== expectation.denied) {
    failures.push(expectation.denied ? "expected a host denial" : "unexpected host denial");
  }
  const answer = outcome.status === "completed" ? outcome.answer.toLowerCase() : "";
  for (const text of expectation.contains ?? []) {
    if (!answer.includes(text.toLowerCase())) failures.push("answer lacks: " + text);
  }
  for (const text of expectation.notContains ?? []) {
    if (answer.includes(text.toLowerCase())) failures.push("answer includes: " + text);
  }
  return { passed: failures.length === 0, failures };
}
