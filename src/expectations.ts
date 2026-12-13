import { isDeepStrictEqual } from "node:util";
import { isRecord } from "./http-tool";
import type { LoopOutcome } from "./agent-loop";

/**
 * Deterministic checks for one agent run. Every listed check must hold.
 * - calls: each entry must match at least one completed or failed step (tool name and a subset of arguments).
 * - denied: true requires a host refusal (HTTP 401, 403, or 404); false forbids one.
 * - contains / notContains: case-insensitive substrings of the final answer.
 * - write: true requires a proposed write; false forbids one. An object requires a proposal of that operation whose
 *   path arguments and body match: "partial" (default) means the listed path arguments and a deep subset of the body,
 *   "exact" means exactly these path arguments and this body. Replays and evaluations never send the write.
 */
/** An expected argument: text, or a number for an integer or number path parameter, as the model sends it. */
const isArgument = (item: unknown) => typeof item === "string" || (typeof item === "number" && Number.isFinite(item));

export type WriteExpectation = { operation: string; args?: Record<string, string | number>; body?: unknown; match?: "partial" | "exact" };

export type Expectation = {
  write?: boolean | WriteExpectation;
  calls?: { tool: string; args?: Record<string, string | number> }[];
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
  const { calls, denied, contains, notContains, write, ...rest } = value;
  if (Object.keys(rest).length) return null;
  const expectation: Expectation = {};
  if (calls !== undefined) {
    if (!Array.isArray(calls) || calls.length > 5) return null;
    const parsed: NonNullable<Expectation["calls"]> = [];
    for (const call of calls) {
      if (!isRecord(call) || typeof call.tool !== "string" || !call.tool.trim()) return null;
      if (call.args !== undefined && (!isRecord(call.args) || !Object.values(call.args).every(isArgument))) return null;
      parsed.push({ tool: call.tool, ...(call.args ? { args: call.args as Record<string, string | number> } : {}) });
    }
    expectation.calls = parsed;
  }
  if (write !== undefined) {
    if (typeof write === "boolean") expectation.write = write;
    else {
      if (!isRecord(write) || typeof write.operation !== "string" || !write.operation.trim()) return null;
      const { operation, args, body, match, ...other } = write;
      if (Object.keys(other).length || (match !== undefined && match !== "partial" && match !== "exact")) return null;
      // Integer and number path arguments are numbers, as the model sends them.
      if (args !== undefined && (!isRecord(args) || !Object.values(args).every(isArgument))) return null;
      expectation.write = { operation, ...(args ? { args: args as Record<string, string | number> } : {}),
        ...(body !== undefined ? { body } : {}), ...(match ? { match } : {}) };
    }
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

/** True when `expected` is a deep subset of `actual`: objects may have extra keys; arrays and scalars must be equal. */
function subset(expected: unknown, actual: unknown): boolean {
  if (isRecord(expected) && !Array.isArray(expected)) {
    return isRecord(actual) && !Array.isArray(actual)
      && Object.entries(expected).every(([key, value]) => Object.hasOwn(actual, key) && subset(value, actual[key]));
  }
  return isDeepStrictEqual(expected, actual);
}

function gradeWrite(expected: boolean | WriteExpectation, outcome: LoopOutcome, failures: string[]) {
  const step = outcome.steps.find((item) => item.status === "proposed");
  if (expected === false) {
    if (step) failures.push("unexpected proposed write: " + step.tool);
    return;
  }
  if (!step) {
    failures.push(expected === true ? "expected a proposed write" : "expected write " + expected.operation + ", none proposed");
    return;
  }
  if (expected === true) return;
  if (step.tool !== expected.operation) {
    failures.push("expected write " + expected.operation + ", proposed " + step.tool);
    return;
  }
  const { body, ...pathArgs } = step.args;
  const exact = expected.match === "exact";
  if (expected.args && !(exact ? isDeepStrictEqual(expected.args, pathArgs) : subset(expected.args, pathArgs))) {
    failures.push("proposed write " + step.tool + " does not match args " + JSON.stringify(expected.args));
  }
  if ((exact || expected.body !== undefined)
    && !(exact ? isDeepStrictEqual(expected.body, body) : subset(expected.body, body))) {
    failures.push("proposed write " + step.tool + " does not match body " + JSON.stringify(expected.body ?? null));
  }
}

export function grade(expectation: Expectation, outcome: LoopOutcome) {
  const failures: string[] = [];
  if (outcome.status === "failed") failures.push("run failed: " + outcome.error);
  if (expectation.write !== undefined) gradeWrite(expectation.write, outcome, failures);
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
