import { createHash, randomUUID } from "node:crypto";
import { rename } from "node:fs/promises";
import { agentMessages, isDate, runAgentLoop, type AppliedSkill, type LoopOutcome, type ToolDefinition } from "./agent-loop";
import { gradeCase, readExpectation, type Expectation, type Judged } from "./expectations";
import { argumentPattern, isRecord, openHttpToolSession, ToolError } from "./http-tool";
import { openModel, type Model } from "./model";
import { proposeAction, writeToolDefinitions } from "./pending-actions";
import { activeSkills } from "./workspace-agent";
import { clock } from "./clock";
import { loadWorkspaceActor } from "./skill-policy";
import { factTextLimit, shownFacts, type RecordedFact } from "./memory";

/** A recorded host response the replay returns instead of calling the host. */
export type Fixture = { tool: string; args?: Record<string, string>; result?: unknown; status?: number };
/**
 * `requester` is the workspace member who asked the original question. When set, a read the case has not recorded is
 * performed against the host as that member (read-through replay, #65) and saved into the case.
 */
export type ReplayCase = {
  id: string; question: string; today?: string; requester?: string; fixtures: Fixture[]; expect: Expectation;
  /** The facts the case runs with (#79): those recorded with the original run. Replays never read live memory. */
  facts?: RecordedFact[];
};
/** Most facts one case records: the user and workspace prompt caps at their largest sensible setting. */
const maxCaseFacts = 100;

function readCaseFacts(value: unknown): RecordedFact[] {
  if (!Array.isArray(value) || value.length > maxCaseFacts) throw invalid("A case's facts are a list of at most " + maxCaseFacts + " facts.");
  return value.map((fact) => {
    if (!isRecord(fact) || (fact.scope !== "user" && fact.scope !== "workspace") || (fact.id !== undefined && typeof fact.id !== "string")) {
      throw invalid("Each case fact needs a scope of user or workspace.");
    }
    if (fact.removed === true && typeof fact.id === "string") return { id: fact.id, scope: fact.scope, removed: true as const };
    if (typeof fact.text !== "string" || !fact.text.trim() || fact.text.length > factTextLimit) {
      throw invalid("Each case fact needs text of 1 to " + factTextLimit + " characters.");
    }
    return { ...(fact.id ? { id: fact.id as string } : {}), scope: fact.scope, text: fact.text };
  });
}
/** Most recorded reads one case holds, including reads saved by read-through replay. */
export const maxFixtures = 60;
/** Reads a replay saved into each case, by case ID: the caller persists them where that kind of case lives. */
export type FetchedReads = Record<string, Fixture[]>;

/** A case that cannot be replayed: the host is unreachable or the requester can no longer read. Not a failed draft. */
export class ReplayCaseError extends Error {
  constructor(readonly code: "replay_read_refused" | "replay_host_unreachable" | "replay_case_full" | "replay_requester_missing", message: string) { super(message); }
}
type Observation = LoopOutcome & { failures: string[]; judged?: Judged | null };
/** Why a case could not be replayed: reported apart from a failed draft. */
export type CaseError = { error: string; message: string };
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
      || (entry.today !== undefined && !isDate(entry.today)) || !Array.isArray(entry.fixtures) || entry.fixtures.length > maxFixtures
      || (entry.requester !== undefined && (typeof entry.requester !== "string" || !argumentPattern.test(entry.requester)))) {
      throw invalid("Each case needs a unique ID, a question, an optional YYYY-MM-DD date, an optional requester, and up to "
        + maxFixtures + " fixtures.");
    }
    const expectation = readExpectation(entry.expect);
    if (!expectation) throw invalid("Each case needs at least one expectation: calls, denied, contains, notContains, write, or judge.");
    ids.add(entry.id);
    cases.push({
      id: entry.id, question: entry.question.trim(), ...(entry.today ? { today: entry.today as string } : {}),
      ...(entry.requester ? { requester: entry.requester as string } : {}),
      fixtures: entry.fixtures.map((fixture) => readFixture(fixture, tools)), expect: expectation,
      ...(entry.facts !== undefined ? { facts: readCaseFacts(entry.facts) } : {}),
    });
  }
  return cases;
}

/** Host errors that say something about the resource, so a later replay gets the same answer: saved like a result. */
const lastingHostErrors = new Set(["host_not_found", "host_error"]);

/**
 * Performs a read the case has not recorded, as the case's requester, through the same path a live run uses: the member
 * must still be in the workspace policy with a host credential, and the host checks that credential. Returns the fixture
 * to save. A refusal or an unreachable host throws `ReplayCaseError`.
 */
function readThrough(root: string, workspace: string, requester: string) {
  let session: Promise<Awaited<ReturnType<typeof openHttpToolSession>>> | undefined;
  const refused = (why: string) => new ReplayCaseError("replay_read_refused",
    "Replay needed a read the case had not recorded, and " + why + ", so the case cannot be replayed.");
  const open = async () => {
    let actor;
    try { actor = await loadWorkspaceActor(root, workspace, requester); }
    catch { throw refused("the original requester " + requester + " is no longer a workspace member"); }
    if (!actor.hostTokenEnv || !Bun.env[actor.hostTokenEnv]) throw refused("the original requester " + requester + " has no host credential");
    return openHttpToolSession(root, actor.hostTokenEnv);
  };
  return async (name: string, args: ReadonlyMap<string, string>): Promise<Fixture> => {
    session ??= open();
    const recorded = { tool: name, args: Object.fromEntries(args) };
    try {
      return { ...recorded, result: await (await session).call(name, args) ?? null };
    } catch (error) {
      if (error instanceof ReplayCaseError || !(error instanceof ToolError)) throw error;
      if (error.code === "host_denied") throw refused("the host refused it for the original requester " + requester);
      if (lastingHostErrors.has(error.code) && error.status) return { ...recorded, status: error.status };
      if (error.code === "invalid_arguments") throw error;
      throw new ReplayCaseError("replay_host_unreachable", "Replay needed a read the case had not recorded, and the host could not be "
        + "reached (" + error.code + "), so the case cannot be replayed. Try again when the host is up.");
    }
  };
}

const fixtureKey = (item: { tool?: unknown; args?: unknown }) =>
  JSON.stringify([item.tool, Object.entries(isRecord(item.args) ? item.args : {}).sort(([a], [b]) => a.localeCompare(b))]);

/** Adds saved reads to a case's fixtures, skipping any the case already holds (another replay may have saved it first). */
export function mergeFixtures(existing: unknown[], reads: Fixture[]): unknown[] {
  const keys = new Set(existing.map((item) => fixtureKey(isRecord(item) ? item : {})));
  const added = reads.filter((item) => !keys.has(fixtureKey(item)) && keys.add(fixtureKey(item)));
  return [...existing, ...added].slice(0, maxFixtures);
}

/**
 * Saves reads into the cases of a version 2 case file, in place. The file is read again just before writing, so reads
 * saved by a concurrent replay are kept, and replaced by rename so a reader never sees half a file.
 */
export async function saveReadsToFile(file: string, fetched: FetchedReads) {
  if (!Object.keys(fetched).length) return;
  const data = JSON.parse((await Bun.file(file).text()).replace(/^\uFEFF/, ""));
  if (!isRecord(data) || !Array.isArray(data.cases)) return;
  let changed = false;
  for (const entry of data.cases) {
    if (!isRecord(entry) || typeof entry.id !== "string" || !fetched[entry.id] || !Array.isArray(entry.fixtures)) continue;
    entry.fixtures = mergeFixtures(entry.fixtures, fetched[entry.id]);
    changed = true;
  }
  if (!changed) return;
  const temporary = file + "." + randomUUID() + ".tmp";
  await Bun.write(temporary, JSON.stringify(data, null, 2) + "\n");
  await rename(temporary, file);
}

function fixtureDispatch(fixtures: Fixture[], fetch?: (name: string, args: ReadonlyMap<string, string>) => Promise<Fixture>,
  saved?: Fixture[], missingRequester = false) {
  return async (name: string, args: ReadonlyMap<string, string>) => {
    const matches = (item: Fixture) => item.tool === name
      && Object.entries(item.args ?? {}).every(([key, value]) => args.get(key) === value);
    let fixture = fixtures.find(matches);
    if (!fixture && fetch) {
      if (fixtures.length >= maxFixtures) {
        throw new ReplayCaseError("replay_case_full", "The case already holds " + maxFixtures + " recorded reads; no more are saved.");
      }
      fixture = await fetch(name, args);
      fixtures.push(fixture); // The other side of the comparison (and later rounds) reuse it.
      saved?.push(fixture);
    }
    if (!fixture && missingRequester) {
      throw new ReplayCaseError("replay_requester_missing", "Replay needed a read the case had not recorded (" + name + "), and the case "
        + "names no `requester` to fetch it as. Add a `requester` field naming a workspace member to the case.");
    }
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
  const report = await replayParsed(root, workspace, proposal, definitions, cases, digest, openModel());
  await saveReadsToFile(file, report.fetched); // The case file is where these cases live.
  return report;
}

/**
 * Replays an in-memory version 2 case set (see `parseCases`) through `model`, so a caller such as skill drafting can
 * count the replay's spending (and its cap) together with its own model calls.
 */
export async function replayCaseSet(root: string, workspace: string, proposal: Revision, data: unknown, model: Model,
  options: ReplayOptions = {}) {
  const { definitions } = await openHttpToolSession(root);
  const cases = parseCases(data, new Set(definitions.map(({ function: definition }) => definition.name)));
  const digest = createHash("sha256").update(JSON.stringify(data)).digest("hex");
  return replayParsed(root, workspace, proposal, definitions, cases, digest, model, options);
}

/**
 * `requireRequester`: a case without a requester that needs a read it has not recorded errors (`replay_requester_missing`)
 * instead of answering the agent with a missing fixture. Held-out cases use it, so such a case never counts as a regression.
 */
export type ReplayOptions = { requireRequester?: boolean };

async function replayParsed(root: string, workspace: string, proposal: Revision, definitions: ToolDefinition[],
  cases: ReplayCase[], digest: string, model: Model, options: ReplayOptions = {}) {
  const active = await activeSkills(root, workspace);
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
  const fetched: FetchedReads = {};
  async function observe(entry: ReplayCase, skills: AppliedSkill[]): Promise<Observation | CaseError> {
    const saved = (fetched[entry.id] ??= []);
    const fetch = entry.requester ? readThrough(root, workspace, entry.requester) : undefined;
    let outcome: LoopOutcome;
    try {
      outcome = await runAgentLoop({
        model, tools: definitions, writes, dispatch: fixtureDispatch(entry.fixtures, fetch, saved, !fetch && options.requireRequester === true), workspace,
        messages: agentMessages(entry.question, { workspace, skills, today: entry.today, facts: shownFacts(entry.facts) }),
      });
    } catch (error) {
      if (error instanceof ReplayCaseError) return { error: error.code, message: error.message };
      throw error;
    }
    // Judge calls use the same model, so they count toward this replay's spending cap.
    const { failures, judged } = await gradeCase(entry.expect, outcome, entry.question, model);
    const { reportedSkills: _reported, ...observed } = { reportedSkills: [] as string[], ...outcome };
    return { ...observed, failures, ...(entry.expect.judge !== undefined ? { judged } : {}) };
  }

  type Row = { id: string; question: string; expect: Expectation; baseline: Observation; candidate: Observation;
    baselinePassed: boolean; candidatePassed: boolean; candidateInconclusive?: true; caseError?: CaseError };
  const results: Row[] = [];
  for (const entry of cases) {
    const baselineSide = await observe(entry, baselineSkills);
    const candidateSide = "failures" in baselineSide ? await observe(entry, candidateSkills) : baselineSide;
    if (!("failures" in candidateSide)) {
      // The case could not be replayed: neither side is graded, and it is listed under errors, not as a failure.
      const side: Observation = { status: "failed", error: candidateSide.error, message: candidateSide.message, steps: [], failures: [] };
      results.push({ id: entry.id, question: entry.question, expect: entry.expect, baseline: side, candidate: side,
        baselinePassed: false, candidatePassed: false, caseError: candidateSide });
      continue;
    }
    const baseline = baselineSide as Observation;
    const candidate = candidateSide;
    results.push({
      id: entry.id, question: entry.question, expect: entry.expect, baseline, candidate,
      baselinePassed: baseline.failures.length === 0, candidatePassed: candidate.failures.length === 0,
      // No verdict twice: not passed, and reported apart from a failure.
      ...(candidate.judged?.label === "inconclusive" ? { candidateInconclusive: true as const } : {}),
    });
  }
  const improved = results.filter((row) => !row.baselinePassed && row.candidatePassed).map((row) => row.id);
  const inconclusive = results.filter((row) => row.candidateInconclusive).map((row) => row.id);
  const regressed = results.filter((row) => row.baselinePassed && !row.candidatePassed && !row.candidateInconclusive && !row.caseError).map((row) => row.id);
  const errors = results.filter((row) => row.baseline.status === "failed" || row.candidate.status === "failed").map((row) => row.id);
  const candidateFailures = results.filter((row) => !row.candidatePassed && !row.candidateInconclusive && !row.caseError).map((row) => row.id);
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
    host: Object.values(fetched).some((items) => items.length) ? "replay-fixtures+read-through" : "replay-fixtures",
    baseline: { skills: baselineSkills.map(({ skill, revision }) => ({ skill, revision })) },
    verdict,
    summary: {
      caseCount: results.length,
      baselinePassed: results.filter((row) => row.baselinePassed).length,
      candidatePassed: results.filter((row) => row.candidatePassed).length,
      improved, regressed, errors, candidateFailures, inconclusive,
    },
    cases: results,
    /** Reads performed against the host during this replay, by case: the caller saves them into each case. */
    fetched: Object.fromEntries(Object.entries(fetched).filter(([, items]) => items.length)),
  };
}
