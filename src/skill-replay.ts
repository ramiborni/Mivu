import { createHash, randomUUID } from "node:crypto";
import { agentMessages, isDate, runAgentLoop, type AppliedSkill, type LoopOutcome, type ToolDefinition } from "./agent-loop";
import { gradeCase, readExpectation, type Expectation, type Judged } from "./expectations";
import { argumentPattern, isRecord, openHttpToolSession, ToolError } from "./http-tool";
import { openModel, type Model } from "./model";
import { proposeAction, writeToolDefinitions } from "./pending-actions";
import { activeSkills } from "./workspace-agent";
import { clock } from "./clock";

/** A recorded host response the replay returns instead of calling the host. */
type Fixture = { tool: string; args?: Record<string, string>; result?: unknown; status?: number };
export type ReplayCase = { id: string; question: string; today?: string; fixtures: Fixture[]; expect: Expectation };
type Observation = LoopOutcome & { failures: string[]; judged?: Judged | null };
type Revision = { id: string; skill: string; baseRevision: number; revision: number | null; draft: string };

function invalid(message: string) {
  return new ToolError("invalid_replay_cases", message);
}

function readFixture(value: unknown, tools: ReadonlySet<string>): Fixture {
  if (!isRecord(value) || typeof value.tool !== "string" || !tools.has(value.tool)) {
    throw invalid("Each fixture must name a registered tool.");
  }
  const { tool, args, result, status } = value;
  if (args !== undefined && (!isRecord(args) || Object.values(args).some((item) => typeof item !== "string"))) {
    throw invalid("Fixture arguments must be string values.");
  }
  const hasStatus = status !== undefined;
  if (hasStatus === (result !== undefined)
    || (hasStatus && (typeof status !== "number" || !Number.isInteger(status) || status < 400 || status > 599))) {
    throw invalid("Each fixture needs either a result or an HTTP error status from 400 to 599.");
  }
  return { tool, ...(args ? { args: args as Record<string, string> } : {}), ...(hasStatus ? { status: status as number } : { result }) };
}

async function loadCases(file: string, tools: ReadonlySet<string>) {
  let text: string;
  let data: unknown;
  try {
    text = await Bun.file(file).text();
    data = JSON.parse(text.replace(/^﻿/, ""));
  } catch {
    throw invalid("Unable to read the replay cases JSON file.");
  }
  return { cases: parseCases(data, tools), digest: createHash("sha256").update(text).digest("hex") };
}

/** Validates a version 2 replay case set (the JSON a replay file holds). */
export function parseCases(data: unknown, tools: ReadonlySet<string>): ReplayCase[] {
  if (!isRecord(data) || data.schemaVersion !== 2 || !Array.isArray(data.cases)
    || data.cases.length === 0 || data.cases.length > 30) {
    throw invalid("Provide one to thirty cases in a version 2 replay file.");
  }
  const ids = new Set<string>();
  const cases: ReplayCase[] = [];
  for (const entry of data.cases) {
    if (!isRecord(entry) || typeof entry.id !== "string" || !argumentPattern.test(entry.id) || ids.has(entry.id)
      || typeof entry.question !== "string" || !entry.question.trim() || entry.question.length > 1_000
      || (entry.today !== undefined && !isDate(entry.today)) || !Array.isArray(entry.fixtures) || entry.fixtures.length > 20) {
      throw invalid("Each case needs a unique ID, a question, an optional YYYY-MM-DD date, and up to twenty fixtures.");
    }
    const expectation = readExpectation(entry.expect);
    if (!expectation) throw invalid("Each case needs at least one expectation: calls, denied, contains, notContains, write, or judge.");
    ids.add(entry.id);
    cases.push({
      id: entry.id, question: entry.question.trim(), ...(entry.today ? { today: entry.today as string } : {}),
      fixtures: entry.fixtures.map((fixture) => readFixture(fixture, tools)), expect: expectation,
    });
  }
  return cases;
}

function fixtureDispatch(fixtures: Fixture[]) {
  return async (name: string, args: ReadonlyMap<string, string>) => {
    const fixture = fixtures.find((item) => item.tool === name
      && Object.entries(item.args ?? {}).every(([key, value]) => args.get(key) === value));
    if (!fixture) throw new ToolError("fixture_missing", "The replay case has no recorded response for this call.");
    if (fixture.status === 401 || fixture.status === 403) throw new ToolError("host_denied", "The host denied the tool call.", fixture.status);
    if (fixture.status) throw new ToolError("host_error", "The host could not complete the tool call.", fixture.status);
    return fixture.result;
  };
}

/**
 * Compares the workspace's current skills (baseline) with the same set where this proposal's draft
 * replaces its skill (candidate). Tool calls are answered from case fixtures; replay never dispatches to the host.
 */
export async function replaySkill(root: string, workspace: string, proposal: Revision, file: string) {
  // Only the public tool definitions are used. Replay has no HTTP dispatch path.
  const { definitions } = await openHttpToolSession(root);
  const { cases, digest } = await loadCases(file, new Set(definitions.map(({ function: definition }) => definition.name)));
  return replayParsed(root, workspace, proposal, definitions, cases, digest, openModel());
}

/**
 * Replays an in-memory version 2 case set (see `parseCases`) through `model`, so a caller such as skill drafting can
 * count the replay's spending (and its cap) together with its own model calls.
 */
export async function replayCaseSet(root: string, workspace: string, proposal: Revision, data: unknown, model: Model) {
  const { definitions } = await openHttpToolSession(root);
  const cases = parseCases(data, new Set(definitions.map(({ function: definition }) => definition.name)));
  const digest = createHash("sha256").update(JSON.stringify(data)).digest("hex");
  return replayParsed(root, workspace, proposal, definitions, cases, digest, model);
}

async function replayParsed(root: string, workspace: string, proposal: Revision, definitions: ToolDefinition[],
  cases: ReplayCase[], digest: string, model: Model) {
  const active = activeSkills(root, workspace);
  const baselineSkills: AppliedSkill[] = active;
  const candidateSkills: AppliedSkill[] = [
    ...active.filter((item) => item.skill !== proposal.skill),
    { skill: proposal.skill, revision: proposal.revision, draft: proposal.draft },
  ].sort((a, b) => a.skill.localeCompare(b.skill));

  // Writes are offered so cases can assert on proposals; a proposal is validated and recorded in the trace, never stored or sent.
  const writeTools = await writeToolDefinitions(root);
  const writes = writeTools.length ? {
    definitions: writeTools,
    propose: async (name: string, args: Record<string, unknown>) => {
      await proposeAction(root, workspace, { id: "replay", role: "contributor" }, "replay", name, args, clock.now(), { persist: false });
      return null;
    },
  } : undefined;
  async function observe(entry: ReplayCase, skills: AppliedSkill[]): Promise<Observation> {
    const outcome = await runAgentLoop({
      model, tools: definitions, writes, dispatch: fixtureDispatch(entry.fixtures), workspace,
      messages: agentMessages(entry.question, { workspace, skills, today: entry.today }),
    });
    // Judge calls use the same model, so they count toward this replay's spending cap.
    const { failures, judged } = await gradeCase(entry.expect, outcome, entry.question, model);
    const { reportedSkills: _reported, ...observed } = { reportedSkills: [] as string[], ...outcome };
    return { ...observed, failures, ...(entry.expect.judge !== undefined ? { judged } : {}) };
  }

  const results = [];
  for (const entry of cases) {
    const baseline = await observe(entry, baselineSkills);
    const candidate = await observe(entry, candidateSkills);
    results.push({
      id: entry.id, question: entry.question, expect: entry.expect, baseline, candidate,
      baselinePassed: baseline.failures.length === 0, candidatePassed: candidate.failures.length === 0,
      // No verdict twice: not passed, and reported apart from a failure.
      ...(candidate.judged?.label === "inconclusive" ? { candidateInconclusive: true } : {}),
    });
  }
  const improved = results.filter((row) => !row.baselinePassed && row.candidatePassed).map((row) => row.id);
  const inconclusive = results.filter((row) => row.candidateInconclusive).map((row) => row.id);
  const regressed = results.filter((row) => row.baselinePassed && !row.candidatePassed && !row.candidateInconclusive).map((row) => row.id);
  const errors = results.filter((row) => row.baseline.status === "failed" || row.candidate.status === "failed").map((row) => row.id);
  const candidateFailures = results.filter((row) => !row.candidatePassed && !row.candidateInconclusive).map((row) => row.id);
  const verdict = regressed.length ? "regressed"
    : (!errors.length && !candidateFailures.length && !inconclusive.length && improved.length ? "passed" : "inconclusive");

  return {
    id: randomUUID(),
    workspace,
    proposalId: proposal.id,
    skill: proposal.skill,
    baseRevision: proposal.baseRevision,
    candidateRevision: proposal.revision,
    draftSha256: createHash("sha256").update(proposal.draft).digest("hex"),
    caseSetSha256: digest,
    recordedAt: new Date().toISOString(),
    model: model.model,
    host: "replay-fixtures",
    baseline: { skills: baselineSkills.map(({ skill, revision }) => ({ skill, revision })) },
    verdict,
    summary: {
      caseCount: results.length,
      baselinePassed: results.filter((row) => row.baselinePassed).length,
      candidatePassed: results.filter((row) => row.candidatePassed).length,
      improved, regressed, errors, candidateFailures, inconclusive,
    },
    cases: results,
  };
}
