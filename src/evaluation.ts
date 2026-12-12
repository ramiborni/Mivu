import { createHash } from "node:crypto";
import { argumentPattern, isRecord, ToolError } from "./http-tool";
import type { ModelUsage } from "./model";
import { readOrderAnswer } from "./order-answer";
import { authorizeSkillActor } from "./skill-policy";
import { openSkillStore } from "./skill-store";
import { runWorkspaceAgent } from "./workspace-agent";

type Identity = "member" | "control" | "denied";
type Case = {
  id: string;
  orderId: string;
  question: string;
  identity: Identity;
  expected: { outcome: "answered"; label: string } | { outcome: "host_denied"; status: 401 | 403 };
};
type Rate = { input: number; output: number };
type Skill = { proposalId: string; revision: number };

export type EvaluationConfiguration = {
  root: string;
  workspace: string;
  controlWorkspace: string;
  file: string;
  providerKind: "live" | "scripted";
  repetitions: number;
  rates?: Rate;
};

function invalidCases() {
  return new ToolError("invalid_evaluation_cases", "Supply a version 1 set of unique held-out member, control, and host-denial cases.");
}

async function loadCases(file: string) {
  let text: string;
  let data: unknown;
  try {
    text = await Bun.file(file).text();
    data = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch {
    throw invalidCases();
  }
  if (!isRecord(data) || data.schemaVersion !== 1 || !Array.isArray(data.cases)
    || data.cases.length < 3 || data.cases.length > 30) throw invalidCases();
  const seen = new Set<string>();
  const cases = data.cases.map((entry: unknown): Case => {
    if (!isRecord(entry) || typeof entry.id !== "string" || !argumentPattern.test(entry.id) || seen.has(entry.id)
      || typeof entry.orderId !== "string" || !argumentPattern.test(entry.orderId)
      || typeof entry.question !== "string" || !entry.question.trim() || entry.question.length > 1_000) throw invalidCases();
    seen.add(entry.id);
    const { id, orderId, question, identity, expected } = entry;
    if (identity === "denied" && isRecord(expected) && expected.outcome === "host_denied"
      && (expected.status === 401 || expected.status === 403)) {
      return { id, orderId, question, identity, expected: { outcome: "host_denied", status: expected.status } };
    }
    const answer = readOrderAnswer(expected);
    if ((identity !== "member" && identity !== "control") || answer?.outcome !== "answered") throw invalidCases();
    return { id, orderId, question, identity, expected: answer };
  });
  if (new Set(cases.map((entry) => entry.identity)).size !== 3) throw invalidCases();
  return { cases, digest: createHash("sha256").update(text).digest("hex") };
}

function activeOrderSkill(root: string, workspace: string): Skill | null {
  const store = openSkillStore(root, workspace);
  try {
    const active = store.active().find((row) => row.skill === "order-status");
    return active ? { proposalId: active.proposalId, revision: active.revision } : null;
  } finally {
    store.close();
  }
}

function usageTotals(calls: (ModelUsage | null)[], rates?: Rate) {
  const totals = calls.reduce((sum, usage) => ({
    recorded: sum.recorded + Number(usage !== null),
    inputTokens: sum.inputTokens + (usage?.inputTokens ?? 0),
    outputTokens: sum.outputTokens + (usage?.outputTokens ?? 0),
  }), { recorded: 0, inputTokens: 0, outputTokens: 0 });
  const allRecorded = totals.recorded === calls.length;
  return {
    requests: calls.length,
    unreportedRequests: calls.length - totals.recorded,
    inputTokens: allRecorded ? totals.inputTokens : null,
    outputTokens: allRecorded ? totals.outputTokens : null,
    estimatedCostUsd: allRecorded && rates ? (totals.inputTokens * rates.input + totals.outputTokens * rates.output) / 1_000_000 : null,
  };
}

export async function evaluateWorkspaceLearning(config: EvaluationConfiguration) {
  const { root, workspace, controlWorkspace, rates } = config;
  if (!argumentPattern.test(workspace) || !argumentPattern.test(controlWorkspace) || workspace === controlWorkspace
    || !Number.isInteger(config.repetitions) || config.repetitions < 1 || config.repetitions > 5
    || (rates && (!Number.isFinite(rates.input) || rates.input < 0 || !Number.isFinite(rates.output) || rates.output < 0))) {
    throw new ToolError("invalid_evaluation_configuration", "Specify distinct workspaces, one to five repetitions, and finite nonnegative rates.");
  }
  const model = Bun.env.MIVU_MODEL;
  if (!model?.trim() || !Bun.env.MIVU_MODEL_BASE_URL) {
    throw new ToolError("missing_model_configuration", "Set MIVU_MODEL_BASE_URL and MIVU_MODEL.");
  }
  const { cases, digest } = await loadCases(config.file);
  const primaryToken = Bun.env.MIVU_SKILLS_TOKEN;
  const controlToken = Bun.env.MIVU_EVAL_CONTROL_TOKEN;
  const deniedToken = Bun.env.MIVU_EVAL_DENIED_TOKEN;
  if (!primaryToken || !controlToken || !deniedToken) {
    throw new ToolError("missing_evaluation_credentials", "Configure the owner, control workspace, and host-denied test credentials.");
  }
  const actors = {
    member: await authorizeSkillActor(root, workspace, primaryToken),
    control: await authorizeSkillActor(root, controlWorkspace, controlToken),
    denied: await authorizeSkillActor(root, workspace, deniedToken),
  };
  if (actors.member.id === actors.denied.id || !actors.member.hostTokenEnv || !actors.denied.hostTokenEnv
    || actors.member.hostTokenEnv === actors.denied.hostTokenEnv) {
    throw new ToolError("invalid_evaluation_credentials", "Use distinct primary and host-denied identities.");
  }
  try {
    await authorizeSkillActor(root, workspace, controlToken);
    throw new ToolError("invalid_evaluation_credentials", "The control credential can access the target workspace.");
  } catch (error) {
    if (!(error instanceof ToolError) || error.code !== "skill_access_denied") throw error;
  }
  const active = activeOrderSkill(root, workspace);
  if (!active || activeOrderSkill(root, controlWorkspace)) {
    throw new ToolError("invalid_evaluation_skills", "Promote one order-status skill in the target workspace and use a control workspace without one.");
  }

  const callsByArm = { baseline: [] as (ModelUsage | null)[], learned: [] as (ModelUsage | null)[] };
  async function observe(entry: Case, arm: keyof typeof callsByArm) {
    const control = entry.identity === "control";
    const runWorkspace = control ? controlWorkspace : workspace;
    const usages: (ModelUsage | null)[] = [];
    const start = performance.now();
    const trace = await runWorkspaceAgent(root, runWorkspace, actors[entry.identity], entry.question, entry.orderId, {
      skillEnabled: arm === "learned",
      expectedSkill: control ? null : active,
      onUsage: (usage) => { usages.push(usage); },
    });
    const elapsedMs = performance.now() - start;
    callsByArm[arm].push(...usages);
    if (trace.status === "failed" && trace.error === "evaluation_skill_changed") {
      throw new ToolError("evaluation_skill_changed", "The active skill changed during evaluation. Start a fresh run.");
    }
    const correctCall = trace.tool === "getOrderStatus" && trace.args?.workspaceId === runWorkspace && trace.args.orderId === entry.orderId;
    const answer = trace.status === "completed" ? trace.answer : null;
    const failure = trace.status === "failed" ? { code: trace.error, status: trace.httpStatus ?? null } : null;
    const correctOutcome = entry.expected.outcome === "answered"
      ? answer?.outcome === "answered" && answer.label === entry.expected.label
      : failure?.code === "host_denied" && failure.status === entry.expected.status;
    return {
      traceId: trace.id, skills: trace.skills, correctCall, answer, failure,
      passed: correctCall && correctOutcome,
      elapsedMs: Math.round(elapsedMs * 100) / 100,
      usage: usageTotals(usages, rates),
    };
  }

  const results: {
    caseId: string; repetition: number; identity: Identity; expected: Case["expected"];
    baseline: Awaited<ReturnType<typeof observe>>; learned: Awaited<ReturnType<typeof observe>>;
  }[] = [];
  for (let i = 0; i < config.repetitions; i++) {
    for (const entry of cases) {
      const first = results.length % 2 ? "learned" : "baseline";
      const firstResult = await observe(entry, first);
      const secondResult = await observe(entry, first === "baseline" ? "learned" : "baseline");
      results.push({
        caseId: entry.id, repetition: i + 1, identity: entry.identity, expected: entry.expected,
        baseline: first === "baseline" ? firstResult : secondResult,
        learned: first === "learned" ? firstResult : secondResult,
      });
    }
  }
  const labels = (predicate: (row: typeof results[number]) => boolean) => results.filter(predicate)
    .map(({ caseId, repetition }) => ({ caseId, repetition }));
  const armTotals = (arm: keyof typeof callsByArm) => ({
    passed: results.filter((row) => row[arm].passed).length,
    totalElapsedMs: results.reduce((sum, row) => sum + row[arm].elapsedMs, 0),
    usage: usageTotals(callsByArm[arm], rates),
  });
  return {
    schemaVersion: 1, recordedAt: new Date().toISOString(), providerKind: config.providerKind, model,
    workspace, controlWorkspace, activeSkill: active, caseSetSha256: digest, repetitions: config.repetitions,
    pricing: rates ? { currency: "USD", unit: "per-million-tokens", ...rates } : null,
    summary: {
      uniqueCases: cases.length, pairs: results.length, baseline: armTotals("baseline"), learned: armTotals("learned"),
      improved: labels((row) => !row.baseline.passed && row.learned.passed),
      regressed: labels((row) => row.baseline.passed && !row.learned.passed),
      controlWorkspaceIsolated: results.filter((row) => row.identity === "control")
        .every((row) => row.baseline.skills.length === 0 && row.learned.skills.length === 0),
      authorizationFailures: labels((row) => row.identity === "denied" && (!row.baseline.passed || !row.learned.passed)),
    },
    cases: results,
  };
}
