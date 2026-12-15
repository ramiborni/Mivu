import { createHash } from "node:crypto";
import { argumentPattern, isRecord, ToolError } from "./http-tool";
import { isDate } from "./agent-loop";
import { gradeCase, readExpectation, wasDenied, type Expectation } from "./expectations";
import { openModel, type ModelUsage } from "./model";
import { authorizeSkillActor } from "./skill-policy";
import { activeSkills, runWorkspaceAgent, type SkillReference } from "./workspace-agent";

type Identity = "member" | "control" | "denied";
type Case = { id: string; question: string; today?: string; identity: Identity; expect: Expectation };
type Rate = { input: number; output: number };

export type EvaluationConfiguration = {
  root: string;
  workspace: string;
  controlWorkspace: string;
  file: string;
  providerKind: "live" | "scripted";
  repetitions: number;
  rates?: Rate;
  /** Stops the evaluation once the estimated cost reaches this amount. Requires rates. */
  maxUsd?: number;
};

function invalidCases() {
  return new ToolError("invalid_evaluation_cases", "Supply a version 2 set of unique member, control, and denied cases with expectations.");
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
  if (!isRecord(data) || data.schemaVersion !== 2 || !Array.isArray(data.cases)
    || data.cases.length < 3 || data.cases.length > 30) throw invalidCases();
  const seen = new Set<string>();
  const cases = data.cases.map((entry: unknown): Case => {
    if (!isRecord(entry) || typeof entry.id !== "string" || !argumentPattern.test(entry.id) || seen.has(entry.id)
      || typeof entry.question !== "string" || !entry.question.trim() || entry.question.length > 1_000
      || (entry.today !== undefined && !isDate(entry.today))
      || (entry.identity !== "member" && entry.identity !== "control" && entry.identity !== "denied")) throw invalidCases();
    const expectation = readExpectation(entry.expect);
    if (!expectation || (entry.identity === "denied" && expectation.denied !== true)) throw invalidCases();
    seen.add(entry.id);
    return { id: entry.id, question: entry.question.trim(), identity: entry.identity, expect: expectation,
      ...(entry.today ? { today: entry.today as string } : {}) };
  });
  if (new Set(cases.map((entry) => entry.identity)).size !== 3) throw invalidCases();
  return { cases, digest: createHash("sha256").update(text).digest("hex") };
}

async function references(root: string, workspace: string): Promise<SkillReference[]> {
  return (await activeSkills(root, workspace)).map(({ skill, proposalId, revision }) => ({ skill, proposalId, revision }));
}

function usageTotals(calls: (ModelUsage | null)[], rates?: Rate) {
  const totals = calls.reduce<{ recorded: number; inputTokens: number; outputTokens: number; priced: number; costUsd: number }>(
    (sum, usage) => ({
      recorded: sum.recorded + Number(usage !== null),
      inputTokens: sum.inputTokens + (usage?.inputTokens ?? 0),
      outputTokens: sum.outputTokens + (usage?.outputTokens ?? 0),
      priced: sum.priced + Number(usage?.costUsd !== undefined),
      costUsd: sum.costUsd + (usage?.costUsd ?? 0),
    }), { recorded: 0, inputTokens: 0, outputTokens: 0, priced: 0, costUsd: 0 });
  const allRecorded = totals.recorded === calls.length;
  // Without configured rates, use the cost the provider reported (Claude Code does) when every call has one.
  const reported = !rates && calls.length > 0 && totals.priced === calls.length ? totals.costUsd : null;
  return {
    requests: calls.length,
    unreportedRequests: calls.length - totals.recorded,
    inputTokens: allRecorded ? totals.inputTokens : null,
    outputTokens: allRecorded ? totals.outputTokens : null,
    estimatedCostUsd: allRecorded && rates ? (totals.inputTokens * rates.input + totals.outputTokens * rates.output) / 1_000_000 : reported,
  };
}

export async function evaluateWorkspaceLearning(config: EvaluationConfiguration) {
  const { root, workspace, controlWorkspace, rates } = config;
  if (!argumentPattern.test(workspace) || !argumentPattern.test(controlWorkspace) || workspace === controlWorkspace
    || !Number.isInteger(config.repetitions) || config.repetitions < 1 || config.repetitions > 5
    || (rates && (!Number.isFinite(rates.input) || rates.input < 0 || !Number.isFinite(rates.output) || rates.output < 0))
    || (config.maxUsd !== undefined && (!Number.isFinite(config.maxUsd) || config.maxUsd <= 0))) {
    throw new ToolError("invalid_evaluation_configuration",
      "Specify distinct workspaces, one to five repetitions, finite nonnegative rates, and a positive budget.");
  }
  const model = openModel().model;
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
  const active = await references(root, workspace);
  if (!active.length || (await references(root, controlWorkspace)).length) {
    throw new ToolError("invalid_evaluation_skills", "Promote a skill in the target workspace and use a control workspace without one.");
  }

  const callsByArm = { baseline: [] as (ModelUsage | null)[], learned: [] as (ModelUsage | null)[] };
  async function observe(entry: Case, arm: keyof typeof callsByArm) {
    const control = entry.identity === "control";
    const runWorkspace = control ? controlWorkspace : workspace;
    const usages: (ModelUsage | null)[] = [];
    const start = performance.now();
    const trace = await runWorkspaceAgent(root, runWorkspace, actors[entry.identity], entry.question, {
      today: entry.today,
      review: { skillEnabled: arm === "learned", expectedSkills: control ? [] : active, onUsage: (usage) => { usages.push(usage); } },
    });
    const elapsedMs = performance.now() - start;
    callsByArm[arm].push(...usages);
    if (trace.status === "failed" && trace.error === "evaluation_skill_changed") {
      throw new ToolError("evaluation_skill_changed", "The active skill changed during evaluation. Start a fresh run.");
    }
    // The judge's usage joins this arm's calls, so it counts toward --max-usd; its own model also enforces MIVU_MODEL_MAX_USD.
    const { failures, judged } = await gradeCase(entry.expect, trace, entry.question,
      openModel((usage) => { usages.push(usage); callsByArm[arm].push(usage); }));
    return {
      traceId: trace.id, skills: trace.skills, status: trace.status,
      answer: trace.status === "completed" ? trace.answer : null,
      error: trace.status === "failed" ? trace.error : null,
      steps: trace.steps, denied: wasDenied(trace), passed: failures.length === 0, failures,
      ...(entry.expect.judge !== undefined ? { judged } : {}),
      elapsedMs: Math.round(elapsedMs * 100) / 100,
      usage: usageTotals(usages, rates),
    };
  }

  const spent = () => {
    const usage = usageTotals([...callsByArm.baseline, ...callsByArm.learned], rates);
    return usage.estimatedCostUsd;
  };
  let stoppedForBudget = false;
  const results: {
    caseId: string; repetition: number; identity: Identity; expect: Expectation;
    baseline: Awaited<ReturnType<typeof observe>>; learned: Awaited<ReturnType<typeof observe>>;
  }[] = [];
  run: for (let i = 0; i < config.repetitions; i++) {
    for (const entry of cases) {
      const cost = spent();
      // Without reported usage the cost is unknown, so a budgeted run stops after the first pair.
      if (config.maxUsd !== undefined && (cost === null ? results.length > 0 : cost >= config.maxUsd)) {
        stoppedForBudget = true;
        break run;
      }
      const first = results.length % 2 ? "learned" : "baseline";
      const firstResult = await observe(entry, first);
      const secondResult = await observe(entry, first === "baseline" ? "learned" : "baseline");
      results.push({
        caseId: entry.id, repetition: i + 1, identity: entry.identity, expect: entry.expect,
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
    workspace, controlWorkspace, activeSkills: active, caseSetSha256: digest, repetitions: config.repetitions,
    pricing: rates ? { currency: "USD", unit: "per-million-tokens", ...rates } : null,
    budget: config.maxUsd !== undefined ? { maxUsd: config.maxUsd, stopped: stoppedForBudget, spentUsd: spent() } : null,
    summary: {
      uniqueCases: cases.length, pairs: results.length, plannedPairs: cases.length * config.repetitions, baseline: armTotals("baseline"), learned: armTotals("learned"),
      improved: labels((row) => !row.baseline.passed && row.learned.passed),
      regressed: labels((row) => row.baseline.passed && !row.learned.passed),
      controlWorkspaceIsolated: results.filter((row) => row.identity === "control")
        .every((row) => row.baseline.skills.length === 0 && row.learned.skills.length === 0),
      authorizationFailures: labels((row) => row.identity === "denied" && (!row.baseline.passed || !row.learned.passed)),
    },
    cases: results,
  };
}
