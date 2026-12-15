import { expect, test } from "bun:test";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { project, runJson, withEnv } from "./runtime-harness";
import { startScriptedModel, type Reply, type Turn } from "./scripted-model";
import { runWorkspaceAgent } from "../src/workspace-agent";
import { addFact, decideFact, editFact, listFacts, resolveFactHighlight } from "../src/memory";
import { correctRun, showCorrection } from "../src/corrections";
import { startRuntimeServer } from "../src/server";
import type { ContractApproval } from "../src/binding-registry";

const sha = "a".repeat(64);
const getIssue = { method: "GET", path: "/repos/{repo}/issues/{id}", baseUrlEnv: "TEST_MR_HOST_URL", bearerTokenEnv: "TEST_MR_HOST_TOKEN", query: [] };
const approval: ContractApproval = { source: { path: "openapi.json", sha256: sha }, binding: getIssue as never, inputs: [],
  auth: { fingerprint: sha, schemes: ["Token"], mappedBearer: null } };
const lena = { id: "lena", role: "contributor" as const, hostTokenEnv: "TEST_MR_HOST_TOKEN" };
const lead = { id: "lead-a", role: "reviewer" as const, hostTokenEnv: "TEST_MR_HOST_TOKEN" };
const ctx = (root: string, actor: typeof lena | typeof lead) => ({ root, workspace: "team-a", actor });

/** Reads issue 7, then makes each `remember` call in `plan` one turn at a time, then answers. */
function rememberer(plan: { scope: string; text: string }[]) {
  return (turn: Turn): Reply => {
    const done = turn.toolResults.length;
    if (done === 0) return { calls: [{ name: "getIssue", args: { repo: "mivu", id: "7" } }] };
    if (done <= plan.length) return { calls: [{ name: "remember", args: plan[done - 1] }] };
    return { answer: "Done." };
  };
}

async function withProject(reply: (turn: Turn) => Reply, run: (root: string, model: ReturnType<typeof startScriptedModel>, env: Record<string, string | undefined>) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "mivu-remember-"));
  const host = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ id: 7, reporter: "lena.k@example.com", team: "Platform Core" }) });
  const model = startScriptedModel(reply);
  try {
    await mkdir(join(root, ".mivu"));
    await Bun.write(join(root, ".mivu", "skill-policy.json"), JSON.stringify({ schemaVersion: 1, workspaces: { "team-a": [
      { id: "lena", role: "contributor", tokenEnv: "TEST_MR_LENA", hostTokenEnv: "TEST_MR_HOST_TOKEN" },
      { id: "omar", role: "contributor", tokenEnv: "TEST_MR_OMAR", hostTokenEnv: "TEST_MR_HOST_TOKEN" },
      { id: "lead-a", role: "reviewer", tokenEnv: "TEST_MR_LEAD", hostTokenEnv: "TEST_MR_HOST_TOKEN" },
    ] } }));
    await Bun.write(join(root, ".mivu", "bindings.json"), JSON.stringify({ schemaVersion: 1, tools: { getIssue },
      contractSync: { revision: "r1", approvals: { getIssue: approval } } }));
    const vars = { TEST_MR_LENA: "mr-lena", TEST_MR_OMAR: "mr-omar", TEST_MR_LEAD: "mr-lead", TEST_MR_HOST_TOKEN: "host", TEST_MR_HOST_URL: host.url.origin,
      MIVU_MODEL: "remember-scripted", MIVU_MODEL_API_KEY: "unused", MIVU_MODEL_BASE_URL: model.url };
    await withEnv(vars, () => run(root, model, { ...process.env, ...vars }));
  } finally {
    model.stop();
    host.stop(true);
    await rm(root, { recursive: true, force: true });
  }
}

const offered = (request: any) => (request.tools ?? []).map((tool: any) => tool.function.name);

test("the model proposes facts that wait for confirmation, at most 3 per run, duplicates refused and the model told", async () => {
  const plan = [
    { scope: "user", text: "Lena wants short triage summaries" },
    { scope: "user", text: "lena wants SHORT triage summaries" },
    { scope: "workspace", text: "Stale means 30 days without activity" },
    { scope: "user", text: "Lena reviews on Mondays" },
    { scope: "user", text: "One fact too many" },
  ];
  await withProject(rememberer(plan), async (root, model) => {
    await addFact(ctx(root, lead), { scope: "workspace", text: "Stale means 30 days without activity" });
    const run: any = await runWorkspaceAgent(root, "team-a", lena, "Is issue 7 stale?");
    expect(offered(model.requests[0])).toEqual(["getIssue", "remember"]);
    const results = run.steps.filter((step: any) => step.tool === "remember").map((step: any) => step.result);
    expect(results[0]).toMatchObject({ state: "proposed", proposedFact: expect.stringMatching(/^fact-/) });
    expect(results[1]).toMatchObject({ refused: "fact_duplicate" });
    expect(results[2]).toMatchObject({ refused: "fact_duplicate" });
    expect(results[3]).toMatchObject({ state: "proposed" });
    // The tool result the model read says so.
    const told = model.requests.at(-1).messages.filter((message: any) => message.role === "tool").map((message: any) => message.content);
    expect(told.some((content: string) => content.includes("fact_duplicate"))).toBe(true);

    // Lena's own user fact still waits: the model never confirms, even for the user it ran as.
    const mine = await listFacts(ctx(root, lena), { scope: "user" });
    expect(mine.map((fact) => [fact.text, fact.state, fact.source])).toEqual([
      ["Lena reviews on Mondays", "proposed", { kind: "model", runId: run.id }],
      ["Lena wants short triage summaries", "proposed", { kind: "model", runId: run.id }],
    ]);
    expect((await decideFact(ctx(root, lena), mine[1].id, "confirmed")).state).toBe("confirmed");
  });
  const many = [1, 2, 3, 4].map((n) => ({ scope: "user", text: "Fact number " + n }));
  await withProject(rememberer(many), async (root) => {
    const run: any = await runWorkspaceAgent(root, "team-a", lena, "Remember these");
    const results = run.steps.filter((step: any) => step.tool === "remember").map((step: any) => step.result);
    expect(results.map((result: any) => result.refused ?? result.state)).toEqual(["proposed", "proposed", "proposed", "remember_limit"]);
  });
}, 60_000);

test("automation and evaluation runs are not offered the tool", async () => {
  await withProject(rememberer([{ scope: "user", text: "Never stored" }]), async (root, model) => {
    await runWorkspaceAgent(root, "team-a", lena, "Is issue 7 stale?",
      { automation: { allowedWrites: new Set(), propose: async () => ({ skipped: "write_not_allowed", message: "No." }) } });
    expect(offered(model.requests[0])).toEqual(["getIssue"]);
    expect(await listFacts(ctx(root, lead), { state: "all" })).toEqual([]);
  });
}, 60_000);

test("values copied from tool results are highlighted, and confirming waits until each is kept or removed", async () => {
  await withProject(rememberer([{ scope: "workspace", text: "Escalate Platform Core issues to lena.k@example.com" }]), async (root, model, env) => {
    await runWorkspaceAgent(root, "team-a", lena, "Who handles issue 7?");
    const [fact] = await listFacts(ctx(root, lead));
    expect(fact.highlights).toEqual([
      { id: "h1", value: "lena.k@example.com", source: "getIssue (step 1) result.reporter", decision: null, decidedBy: null },
      { id: "h2", value: "Platform Core", source: "getIssue (step 1) result.team", decision: null, decidedBy: null },
    ]);
    await expect(decideFact(ctx(root, lead), fact.id, "confirmed")).rejects.toThrow(expect.objectContaining({ code: "highlights_unresolved" }));
    await expect(resolveFactHighlight(ctx(root, lena), fact.id, "h1", "remove")).rejects.toThrow(expect.objectContaining({ code: "fact_denied" }));
    const removed = await resolveFactHighlight(ctx(root, lead), fact.id, "h1", "remove");
    expect(removed.text).toBe("Escalate Platform Core issues to");
    // The CLI resolves the other one; then the fact can be confirmed.
    const kept = await runJson([process.execPath, "run", "--silent", "mivu", "memory", "highlight", fact.id, "h2", "keep",
      "--root", root, "--workspace", "team-a"], { ...env, MIVU_SKILLS_TOKEN: "mr-lead" }, project);
    expect(kept.highlights.map((item: any) => item.decision)).toEqual(["remove", "keep"]);
    await editFact(ctx(root, lead), fact.id, "Escalate Platform Core issues to the team lead");
    expect((await decideFact(ctx(root, lead), fact.id, "confirmed")).state).toBe("confirmed");
    expect(model.requests.length).toBeGreaterThan(0);
  });
}, 60_000);

test("a fact a person types is never highlighted", async () => {
  await withProject(rememberer([]), async (root) => {
    expect((await addFact(ctx(root, lead), { scope: "workspace", text: "Email lena.k@example.com for Platform Core" })).highlights).toBeUndefined();
  });
}, 30_000);

test("a person turns a correction that is really a fact into a proposed fact, once", async () => {
  await withProject(rememberer([]), async (root, _model, env) => {
    const run: any = await runWorkspaceAgent(root, "team-a", lena, "Who reviews issue 7?");
    const correction = await correctRun(root, "team-a", lena, run.id, "I am on leave until March, ask Omar.");
    const cli = async (args: string[], token: string) => {
      const child = Bun.spawn([process.execPath, "run", "--silent", "mivu", "correction", ...args, "--root", root, "--workspace", "team-a"],
        { cwd: project, env: { ...env, MIVU_SKILLS_TOKEN: token }, stdout: "pipe", stderr: "pipe" });
      const [exit, out, err] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
      return JSON.parse(exit === 0 ? out : err);
    };
    // Another member may not, and only a reviewer may make it a workspace fact.
    expect(await cli(["fact", correction.id, "--scope", "user", "--text", "Lena is on leave until March"], "mr-omar"))
      .toMatchObject({ error: "correction_denied" });
    expect(await cli(["fact", correction.id, "--scope", "workspace", "--text", "Ask Omar while Lena is away"], "mr-lena"))
      .toMatchObject({ error: "correction_denied" });
    const made = await cli(["fact", correction.id, "--scope", "user", "--text", "Lena is on leave until March"], "mr-lead");
    expect(made.fact).toMatchObject({ scope: "user", userId: "lena", state: "proposed", text: "Lena is on leave until March",
      source: { kind: "correction", correctionId: correction.id }, createdBy: "lead-a" });
    expect(made.correction.factId).toBe(made.fact.id);
    expect((await showCorrection(root, "team-a", correction.id)).factId).toBe(made.fact.id);
    expect(await cli(["fact", correction.id, "--scope", "user", "--text", "Again"], "mr-lena")).toMatchObject({ error: "correction_already_fact" });
    // Lena confirms the fact about herself.
    expect((await decideFact(ctx(root, lena), made.fact.id, "confirmed")).state).toBe("confirmed");
  });
}, 60_000);

test("the runtime API manages memory, corrections into facts, the threshold and drafting jobs (#85)", async () => {
  await withProject(rememberer([{ scope: "workspace", text: "Escalate to lena.k@example.com" }]), async (root) => {
    const server = startRuntimeServer(root, 0, { schedulerIntervalMs: 0 });
    try {
      const call = async (path: string, init: { body?: unknown; token?: string; method?: string } = {}) => {
        const response = await fetch(new URL("/v1/workspaces/team-a" + path, server.url), {
          method: init.method ?? (init.body === undefined ? "GET" : "POST"),
          headers: { Authorization: "Bearer " + (init.token ?? "mr-lena"), "Content-Type": "application/json" },
          body: init.body === undefined ? undefined : JSON.stringify(init.body),
        });
        return { status: response.status, body: await response.json() };
      };
      expect(await (await fetch(new URL("/v1/capabilities", server.url))).json()).toMatchObject({ memory: true, autoDrafting: true });

      const mine = await call("/memory", { body: { scope: "user", text: "Lena wants short summaries" } });
      expect(mine).toMatchObject({ status: 200, body: { state: "confirmed", userId: "lena" } });
      expect((await call("/memory", { body: { scope: "user", text: "lena wants SHORT summaries" } })).status).toBe(409);
      expect((await call("/memory", { body: { scope: "user", text: "" } })).status).toBe(400);
      expect((await call("/memory", { body: { scope: "team", text: "x" } })).status).toBe(400);
      expect((await call("/memory", { body: { scope: "user", text: "About Omar", user: "omar" } })).status).toBe(403);
      const ws = await call("/memory", { body: { scope: "workspace", text: "Stale means 30 days" } });
      expect(ws.body.state).toBe("proposed");
      expect((await call("/memory/" + ws.body.id + "/confirm", { body: {} })).status).toBe(403);
      expect((await call("/memory/" + ws.body.id + "/confirm", { body: {}, token: "mr-lead" })).body.state).toBe("confirmed");
      expect((await call("/memory/" + mine.body.id + "/edit", { body: { text: "Lena wants very short summaries" } })).body.text).toBe("Lena wants very short summaries");
      expect((await call("/memory/" + mine.body.id, { token: "mr-omar" })).status).toBe(404);
      expect((await call("/memory/" + mine.body.id)).body.history.map((item: any) => item.event)).toEqual(["added", "confirmed", "edited"]);
      expect((await call("/memory?scope=user")).body.map((fact: any) => fact.id)).toEqual([mine.body.id]);
      expect((await call("/memory?state=bogus")).status).toBe(400);
      expect((await call("/memory/" + mine.body.id, { method: "POST", body: {} })).status).toBe(405);

      // The model proposes a fact with a highlighted value; the reviewer resolves it over the API.
      await runWorkspaceAgent(root, "team-a", lena, "Who handles issue 7?");
      const proposed = (await call("/memory?state=proposed", { token: "mr-lead" })).body[0];
      expect((await call("/memory/" + proposed.id + "/confirm", { body: {}, token: "mr-lead" }))).toMatchObject({ status: 409, body: { error: "highlights_unresolved" } });
      const resolved = await call("/memory/" + proposed.id + "/highlights/h1", { body: { decision: "remove" }, token: "mr-lead" });
      expect(resolved.body.text).toBe("Escalate to");
      expect((await call("/memory/" + proposed.id + "/reject", { body: {}, token: "mr-lead" })).body.state).toBe("rejected");
      expect((await call("/memory/" + mine.body.id + "/remove", { body: {} })).body.state).toBe("removed");

      // A correction becomes a fact; the threshold and drafting jobs are readable, the threshold settable by reviewers.
      const run: any = await runWorkspaceAgent(root, "team-a", lena, "Who reviews?");
      const correction = await correctRun(root, "team-a", lena, run.id, "I am away until March.");
      const fact = await call("/corrections/" + correction.id + "/fact", { body: { scope: "user", text: "Lena is away until March" } });
      expect(fact.body).toMatchObject({ fact: { state: "proposed", source: { kind: "correction" } }, correction: { factId: fact.body.fact.id } });
      expect((await call("/corrections/" + correction.id + "/fact", { body: { scope: "user", text: "Again" } })).status).toBe(409);
      expect((await call("/skills/threshold")).body).toEqual({ threshold: 3 });
      expect((await call("/skills/threshold", { body: { threshold: 5 } })).status).toBe(403);
      expect((await call("/skills/threshold", { body: { threshold: 50 }, token: "mr-lead" })).status).toBe(400);
      expect((await call("/skills/threshold", { body: { threshold: 0 }, token: "mr-lead" })).body).toEqual({ threshold: 0, updatedBy: "lead-a" });
      expect((await call("/drafting-jobs")).body).toEqual([]);

      // Erasing a user's facts: the user or a reviewer.
      expect((await call("/memory/users/lena", { method: "DELETE", token: "mr-omar" })).status).toBe(403);
      const erased = await call("/memory/users/lena", { method: "DELETE" });
      expect(erased.body).toMatchObject({ userId: "lena", erased: expect.arrayContaining([mine.body.id]) });
    } finally {
      await server.stop(true);
    }
  });
}, 90_000);
