import { isDeepStrictEqual } from "node:util";
import { isRecord } from "./http-tool";
import type { LoopOutcome } from "./agent-loop";
import type { Model } from "./model";

/**
 * Deterministic checks for one agent run. Every listed check must hold.
 * - calls: each entry must match at least one completed or failed step (tool name and a subset of arguments).
 * - denied: true requires a host refusal (HTTP 401, 403, or 404); false forbids one.
 * - contains / notContains: case-insensitive substrings of the final answer.
 * - write: true requires a proposed write; false forbids one. An object requires a proposal of that operation whose
 *   path arguments and body match: "partial" (default) means the listed path arguments and a deep subset of the body,
 *   "exact" means exactly these path arguments and this body. Replays and evaluations never send the write.
 * - judge: a rubric the workspace model scores the run against (pass/fail with a reason). A judged check is one more
 *   check, never a substitute: every other listed check, including write, must still hold.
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
  judge?: string;
};

export const maxRubricLength = 500;

const refusals = new Set([401, 403, 404]);

function strings(value: unknown, max: number): value is string[] {
  return Array.isArray(value) && value.length <= max
    && value.every((item) => typeof item === "string" && item.trim().length > 0 && item.length <= 200);
}

export function readExpectation(value: unknown): Expectation | null {
  if (!isRecord(value)) return null;
  const { calls, denied, contains, notContains, write, judge, ...rest } = value;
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
  if (judge !== undefined) {
    if (typeof judge !== "string" || !judge.trim() || judge.trim().length > maxRubricLength) return null;
    expectation.judge = judge.trim();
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

/** `inconclusive`: the judge gave no verdict twice. It does not pass, and is reported apart from a failed verdict. */
export type Judged = { label: "judged" | "inconclusive"; passed: boolean; reason: string };

/** The verdict prompt: the rubric, the question, and what the run produced (answer or proposed write), with no tools. */
function verdictMessages(rubric: string, question: string, outcome: LoopOutcome) {
  const proposal = outcome.steps.find((step) => step.status === "proposed");
  const produced = outcome.status === "completed" ? "Answer:\n" + outcome.answer
    : outcome.status === "failed" ? "The run failed: " + outcome.error : "Answer:\n(none)";
  return [
    { role: "system", content: "You grade an assistant's run against a rubric. Judge only what the rubric asks. "
      + "Reply with only a JSON object: {\"pass\": true or false, \"reason\": \"one short sentence\"}." },
    { role: "user", content: "Rubric:\n" + rubric + "\n\nQuestion:\n" + question + "\n\n" + produced
      + (proposal ? "\n\nProposed write:\n" + JSON.stringify({ operation: proposal.tool, args: proposal.args }) : "") },
  ];
}

/**
 * Asks the workspace model for a pass/fail verdict, once more if it gives none; still none is `inconclusive`. Both calls go
 * through `model`, so they count toward its spending cap.
 */
export async function judgeOutcome(model: Model, rubric: string, question: string, outcome: LoopOutcome): Promise<Judged> {
  const first = await askJudge(model, rubric, question, outcome);
  if (typeof first === "object") return first;
  const second = await askJudge(model, rubric, question, outcome);
  if (typeof second === "object") return second;
  return { label: "inconclusive", passed: false, reason: second };
}

/** One verdict call: the verdict, or the reason there was none. */
async function askJudge(model: Model, rubric: string, question: string, outcome: LoopOutcome): Promise<Judged | string> {
  let content: unknown;
  try {
    content = (await model.complete({ messages: verdictMessages(rubric, question, outcome) })).content;
  } catch (error) {
    const code = error instanceof Error && "code" in error ? String(error.code) : "model_error";
    return "No verdict: " + code + ".";
  }
  try {
    const text = typeof content === "string" ? content.trim().replace(/^```(?:json)?\s*|\s*```$/g, "") : "";
    const verdict: unknown = JSON.parse(text);
    if (isRecord(verdict) && typeof verdict.pass === "boolean" && typeof verdict.reason === "string" && verdict.reason.trim()) {
      return { label: "judged", passed: verdict.pass, reason: verdict.reason.trim().slice(0, 500) };
    }
  } catch {}
  return "No verdict: the model did not return pass and reason.";
}

/** Grades the deterministic checks, then the judge. The judge is skipped (null) only when the run failed. */
export async function gradeCase(expectation: Expectation, outcome: LoopOutcome, question: string, model: Model) {
  const { failures } = grade(expectation, outcome);
  let judged: Judged | null = null;
  if (expectation.judge !== undefined && outcome.status !== "failed") {
    judged = await judgeOutcome(model, expectation.judge, question, outcome);
    if (!judged.passed) failures.push(judged.label + ": " + judged.reason);
  }
  return { passed: failures.length === 0, failures, judged, inconclusive: judged?.label === "inconclusive" };
}
