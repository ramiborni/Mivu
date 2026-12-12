import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { argumentPattern, isRecord, openHttpToolSession, ToolError } from "./http-tool";
import { openModel, selectTool } from "./model";

import { orderMessages, readOrderAnswer, renderOrderAnswer, type OrderAnswer as Answer } from "./order-answer";
type Observation = Answer | { outcome: "error"; code: string };
type Fixture = { outcome: "ok"; status: string } | { outcome: "denied" };
type ReplayCase = { id: string; orderId: string; question: string; host: Fixture; expected: Answer };
type CaseResult = {
  id: string;
  orderId: string;
  question: string;
  fixture: Fixture;
  expected: Answer;
  baseline: Observation;
  candidate: Observation;
  baselinePassed: boolean;
  candidatePassed: boolean;
};
type Revision = { id: string; skill: string; baseRevision: number; revision: number | null; draft: string };

function validText(value: unknown, max: number): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= max;
}

async function loadCases(file: string) {
  let text: string;
  let data: unknown;
  try {
    text = await Bun.file(file).text();
    data = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch {
    throw new ToolError("invalid_replay_cases", "Unable to read the replay cases JSON file.");
  }
  if (!isRecord(data) || data.schemaVersion !== 1 || !Array.isArray(data.cases)
    || data.cases.length === 0 || data.cases.length > 30) {
    throw new ToolError("invalid_replay_cases", "Provide one to thirty cases in a version 1 replay file.");
  }
  const ids = new Set<string>();
  const cases: ReplayCase[] = [];
  for (const entry of data.cases) {
    if (!isRecord(entry) || typeof entry.id !== "string" || !argumentPattern.test(entry.id) || ids.has(entry.id)
      || typeof entry.orderId !== "string" || !argumentPattern.test(entry.orderId) || !validText(entry.question, 1_000)
      || !isRecord(entry.host)) {
      throw new ToolError("invalid_replay_cases", "Each case needs a unique ID, order ID, question, and synthetic host outcome.");
    }
    const expected = readOrderAnswer(entry.expected);
    const host: Fixture | null = entry.host.outcome === "denied" ? { outcome: "denied" }
      : entry.host.outcome === "ok" && validText(entry.host.status, 120)
        ? { outcome: "ok", status: entry.host.status } : null;
    if (!expected || !host || (host.outcome === "denied") !== (expected.outcome === "denied")) {
      throw new ToolError("invalid_replay_cases", "Expected results must match the case's allowed or denied host outcome.");
    }
    ids.add(entry.id);
    cases.push({ id: entry.id, orderId: entry.orderId, question: entry.question, host, expected });
  }
  return { cases, digest: createHash("sha256").update(text).digest("hex") };
}

function score(expected: Answer, observed: Observation) {
  return isDeepStrictEqual(expected, observed);
}

export async function replaySkill(root: string, workspace: string, proposal: Revision, file: string) {
  const { cases, digest } = await loadCases(file);
  // Only the public tool definition is used. Replay has no HTTP tool dispatch path.
  const { definitions } = await openHttpToolSession(root);
  const tool = definitions.find(({ function: definition }) => definition.name === "getOrderStatus");
  if (!tool || !isDeepStrictEqual([...tool.function.parameters.required].sort(), ["orderId", "workspaceId"])) {
    throw new ToolError("invalid_replay_tool", "Replay requires a registered getOrderStatus tool with workspaceId and orderId.");
  }

  const model = openModel();
  async function observe(entry: ReplayCase, draft?: string): Promise<Observation> {
    const messages = orderMessages(entry.question + "\nOrder: " + entry.orderId, workspace, draft);
    try {
      const request = await selectTool(model, messages, [tool]);
      if (request.name !== "getOrderStatus" || request.args.size !== 2 || request.args.get("workspaceId") !== workspace
        || request.args.get("orderId") !== entry.orderId) {
        return { outcome: "error", code: "unexpected_fixture_call" };
      }
      const response = entry.host.outcome === "denied" ? { error: "host_denied", status: 403 }
        : { orderId: entry.orderId, status: entry.host.status };
      return await renderOrderAnswer(model, messages, request, response);
    } catch (error) {
      return { outcome: "error", code: error instanceof ToolError ? (error.code === "invalid_order_answer" ? "invalid_replay_answer" : error.code) : "replay_error" };
    }
  }

  const results: CaseResult[] = [];
  for (const entry of cases) {
    const baseline = await observe(entry);
    const candidate = await observe(entry, proposal.draft);
    results.push({
      id: entry.id, orderId: entry.orderId, question: entry.question, fixture: entry.host,
      expected: entry.expected, baseline, candidate,
      baselinePassed: score(entry.expected, baseline), candidatePassed: score(entry.expected, candidate),
    });
  }
  const improved = results.filter((row) => !row.baselinePassed && row.candidatePassed).map((row) => row.id);
  const regressed = results.filter((row) => row.baselinePassed && !row.candidatePassed).map((row) => row.id);
  const errors = results.filter((row) => row.baseline.outcome === "error" || row.candidate.outcome === "error").map((row) => row.id);
  const candidateFailures = results.filter((row) => !row.candidatePassed).map((row) => row.id);
  const verdict = regressed.length ? "regressed"
    : (!errors.length && !candidateFailures.length && improved.length ? "passed" : "inconclusive");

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
    host: "synthetic-order-fixture",
    baseline: "agent-without-skill",
    verdict,
    summary: {
      caseCount: results.length,
      baselinePassed: results.filter((row) => row.baselinePassed).length,
      candidatePassed: results.length - candidateFailures.length,
      improved, regressed, errors, candidateFailures,
    },
    cases: results,
  };
}
