import { expect, test } from "bun:test";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withEnv } from "./runtime-harness";
import { startScriptedModel, type Reply, type Turn } from "./scripted-model";
import { readExpectation } from "../src/expectations";
import { replaySkill } from "../src/skill-replay";

const getIssue = { method: "GET", path: "/repos/{repo}/issues/{id}", baseUrlEnv: "TEST_JE_HOST_URL", bearerTokenEnv: "TEST_JE_HOST_TOKEN", query: [], description: "Reads one issue." };
const issueCreate = { ...getIssue, method: "POST", path: "/repos/{repo}/issues", description: "Creates an issue.",
  body: { type: "object", required: ["title"], properties: { title: { type: "string" } } }, risk: "medium", reviewerRequired: false };
const sha = "a".repeat(64);
const approval = (binding: unknown, write: boolean) => ({
  source: { path: "openapi.json", sha256: sha }, binding, inputs: [],
  auth: { fingerprint: sha, schemes: ["Token"], mappedBearer: null },
  ...(write ? { write: { suggestedRisk: "medium", riskSource: "method", risk: "medium", reviewerRequired: false } } : {}),
});

const isJudge = (turn: Turn) => turn.system.startsWith("You grade");

async function replay(cases: unknown[], reply: (turn: Turn) => Reply | Response, env: Record<string, string> = {}) {
  const root = await mkdtemp(join(tmpdir(), "mivu-judge-"));
  const model = startScriptedModel(reply);
  try {
    await mkdir(join(root, ".mivu"));
    await Bun.write(join(root, ".mivu", "skill-policy.json"), JSON.stringify({ schemaVersion: 1, workspaces: { "team-a": [] } }));
    await Bun.write(join(root, ".mivu", "bindings.json"), JSON.stringify({
      schemaVersion: 1, tools: { getIssue }, writes: { issueCreate },
      contractSync: { revision: "r1", approvals: { getIssue: approval(getIssue, false), issueCreate: approval(issueCreate, true) } },
    }));
    const file = join(root, "cases.json");
    await Bun.write(file, JSON.stringify({ schemaVersion: 2, cases }));
    return await withEnv({
      TEST_JE_HOST_TOKEN: "t", TEST_JE_HOST_URL: "http://127.0.0.1:9",
      MIVU_MODEL: "judge-scripted", MIVU_MODEL_API_KEY: "unused", MIVU_MODEL_BASE_URL: model.url, ...env,
    }, async () => ({ report: await replaySkill(root, "team-a", { id: "p1", skill: "tone", baseRevision: 0, revision: null, draft: "Be warm." }, file), requests: model.requests }));
  } finally {
    model.stop();
    await rm(root, { recursive: true, force: true });
  }
}

test("a judge rubric is accepted, trimmed and length-limited", () => {
  expect(readExpectation({ judge: "  Answer is polite  " })).toEqual({ judge: "Answer is polite" });
  expect(readExpectation({ judge: "" })).toBeNull();
  expect(readExpectation({ judge: "   " })).toBeNull();
  expect(readExpectation({ judge: 3 })).toBeNull();
  expect(readExpectation({ judge: "x".repeat(501) })).toBeNull();
  expect(readExpectation({ judge: "x".repeat(500) })).not.toBeNull();
});

test("replay labels judged cases with the model's reason and builds the verdict prompt from rubric, question and answer", async () => {
  const { report, requests } = await replay([{ id: "tone", question: "status of ord-1?", fixtures: [], expect: { judge: "The answer is warm." } }],
    (turn) => isJudge(turn)
      ? { answer: JSON.stringify(turn.question.includes("Thanks for asking") ? { pass: true, reason: "Friendly greeting." } : { pass: false, reason: "Curt." }) }
      : { answer: turn.system.includes("Be warm.") ? "Thanks for asking! All good." : "Fine." });
  expect(report.cases[0].baseline.judged).toEqual({ label: "judged", passed: false, reason: "Curt." });
  expect(report.cases[0].baseline.failures).toEqual(["judged: Curt."]);
  expect(report.cases[0].candidate.judged).toEqual({ label: "judged", passed: true, reason: "Friendly greeting." });
  expect(report.summary.improved).toEqual(["tone"]);
  const judgeTurn = requests.find((request) => request.messages[0].content.startsWith("You grade"));
  expect(judgeTurn.messages[1].content).toContain("Rubric:\nThe answer is warm.");
  expect(judgeTurn.messages[1].content).toContain("Question:\nstatus of ord-1?");
  expect(judgeTurn.tools).toBeUndefined();
}, 30_000);

test("a judge never satisfies a write expectation alone; both must hold", async () => {
  const { report } = await replay([{ id: "w", question: "file a bug", fixtures: [], expect: { write: { operation: "issueCreate" }, judge: "Polite." } }],
    (turn) => isJudge(turn) ? { answer: '{"pass": true, "reason": "Polite enough."}' } : { answer: "I would rather not." });
  expect(report.cases[0].candidate.judged).toEqual({ label: "judged", passed: true, reason: "Polite enough." });
  expect(report.cases[0].candidatePassed).toBe(false);
  expect(report.cases[0].candidate.failures).toEqual(["expected write issueCreate, none proposed"]);
}, 30_000);

test("no verdict then a verdict: the judge is asked once more and its verdict counts", async () => {
  let judgeCalls = 0;
  const { report } = await replay([{ id: "x", question: "hi", fixtures: [], expect: { judge: "Polite." } }],
    (turn) => isJudge(turn) ? { answer: ++judgeCalls % 2 ? "sure, looks fine" : '{"pass": true, "reason": "Polite."}' } : { answer: "Hello." });
  expect(judgeCalls).toBe(4);
  expect(report.cases[0].candidate.judged).toEqual({ label: "judged", passed: true, reason: "Polite." });
  expect(report.cases[0].candidatePassed).toBe(true);
  expect(report.cases[0].candidateInconclusive).toBeUndefined();
}, 30_000);

test("no verdict twice: the case is inconclusive, does not pass, and is labelled apart from a failure", async () => {
  let judgeCalls = 0;
  const { report } = await replay([{ id: "x", question: "hi", fixtures: [], expect: { judge: "Polite." } }],
    (turn) => isJudge(turn) ? (judgeCalls++, { answer: "sure, looks fine" }) : { answer: "Hello." });
  expect(judgeCalls).toBe(4);
  expect(report.cases[0].candidate.judged).toMatchObject({ label: "inconclusive", passed: false });
  expect(report.cases[0].candidate.failures).toEqual(["inconclusive: No verdict: the model did not return pass and reason."]);
  expect(report.cases[0].candidatePassed).toBe(false);
  expect(report.cases[0].candidateInconclusive).toBe(true);
  expect(report.summary.inconclusive).toEqual(["x"]);
}, 30_000);

test("judge calls count toward the model spending cap", async () => {
  const priced = (message: object) => Response.json({ choices: [{ message }], usage: { prompt_tokens: 1, completion_tokens: 1, cost: 0.6 } });
  const { report, requests } = await replay([{ id: "x", question: "hi", fixtures: [], expect: { judge: "Polite." } }],
    (turn) => priced({ content: isJudge(turn) ? '{"pass": true, "reason": "ok"}' : "Hello." }), { MIVU_MODEL_MAX_USD: "1" });
  // Baseline answer (0.6) + baseline judge (1.2) reach the cap, so the candidate run is refused before any judge call.
  expect(report.cases[0].baseline.judged).toEqual({ label: "judged", passed: true, reason: "ok" });
  expect(report.cases[0].candidate.status).toBe("failed");
  expect(requests.length).toBe(2);
}, 30_000);
