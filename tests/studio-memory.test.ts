// Studio's memory and automatic drafting actions, called as each workspace role. Studio uses the same functions as
// `mivu memory` and `mivu correction`, and adds the reason each blocked step is refused.
import { expect, test } from "bun:test";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { withEnv } from "./runtime-harness";
import { startStudio } from "../src/studio";
import { openOperations } from "../src/operations";
import { openSkillStore } from "../src/skill-store";
import { correctRun } from "../src/corrections";
import { addFact } from "../src/memory";

const tokens = { requester: "sm-dev-a", other: "sm-dev-b", reviewer: "sm-lead" };
type Api = (who: keyof typeof tokens, body: Record<string, unknown>) => Promise<{ status: number; data: any }>;

async function withStudio(run: (api: Api, root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "mivu-studio-memory-"));
  let studio: ReturnType<typeof startStudio> | undefined;
  try {
    await mkdir(join(root, ".mivu"));
    await Bun.write(join(root, ".mivu", "skill-policy.json"), JSON.stringify({ schemaVersion: 1, workspaces: { "team-a": [
      { id: "dev-a", role: "contributor", tokenEnv: "TEST_SM_DEV_A", hostTokenEnv: "TEST_SM_HOST" },
      { id: "dev-b", role: "contributor", tokenEnv: "TEST_SM_DEV_B", hostTokenEnv: "TEST_SM_HOST" },
      { id: "lead-a", role: "reviewer", tokenEnv: "TEST_SM_LEAD", hostTokenEnv: "TEST_SM_HOST" },
    ] } }));
    await Bun.write(join(root, ".mivu", "bindings.json"), JSON.stringify({ schemaVersion: 1, tools: {} }));
    await withEnv({ TEST_SM_DEV_A: tokens.requester, TEST_SM_DEV_B: tokens.other, TEST_SM_LEAD: tokens.reviewer, TEST_SM_HOST: "host" }, async () => {
      studio = startStudio(root, 0);
      const api: Api = async (who, body) => {
        const response = await fetch(new URL("/api", studio!.url), { method: "POST",
          headers: { "Content-Type": "application/json", Authorization: "Bearer " + tokens[who] },
          body: JSON.stringify({ workspace: "team-a", ...body }) });
        return { status: response.status, data: await response.json() };
      };
      await run(api, root);
    });
  } finally {
    studio?.stop(true);
    await rm(root, { recursive: true, force: true });
  }
}

test("members and reviewers manage facts from Studio, and each blocked step carries its reason", async () => {
  await withStudio(async (api) => {
    const mine = await api("requester", { action: "memory-add", scope: "user", text: "I prefer short answers." });
    expect(mine).toMatchObject({ status: 200, data: { state: "confirmed", userId: "dev-a",
      blocked: { confirm: "Only a proposed fact can be confirmed or rejected.", edit: null, remove: null } } });
    const shared = await api("requester", { action: "memory-add", scope: "workspace", text: "Releases ship on Tuesdays." });
    expect(shared.data).toMatchObject({ state: "proposed", blocked: { confirm: "A workspace reviewer must decide on a workspace fact.",
      edit: "Only the user this fact is about or a reviewer may change it." } });

    const overview = (await api("requester", { action: "overview" })).data;
    expect(overview.facts.map((fact: any) => fact.text)).toEqual(["Releases ship on Tuesdays.", "I prefer short answers."]);
    expect({ threshold: overview.threshold, jobs: overview.draftingJobs }).toEqual({ threshold: 3, jobs: [] });
    expect((await api("reviewer", { action: "overview" })).data.facts.find((fact: any) => fact.id === shared.data.id).blocked.confirm).toBeNull();

    expect(await api("requester", { action: "memory-confirm", id: shared.data.id })).toMatchObject({ status: 403, data: { error: "fact_denied" } });
    expect(await api("reviewer", { action: "memory-confirm", id: shared.data.id })).toMatchObject({ status: 200, data: { state: "confirmed" } });

    // Another member sees workspace facts but never dev-a's own.
    const others = (await api("other", { action: "memory-list" })).data.facts;
    expect(others.map((fact: any) => fact.id)).toEqual([shared.data.id]);
    expect(await api("other", { action: "memory-edit", id: mine.data.id, text: "Long answers." })).toMatchObject({ status: 404, data: { error: "fact_not_found" } });
    expect(await api("other", { action: "memory-remove", id: shared.data.id })).toMatchObject({ status: 403, data: { error: "fact_denied" } });

    expect(await api("requester", { action: "memory-edit", id: mine.data.id, text: "I prefer short answers with links." }))
      .toMatchObject({ status: 200, data: { state: "confirmed", text: "I prefer short answers with links." } });
    expect(await api("requester", { action: "memory-add", scope: "user", text: "i prefer SHORT answers with links." }))
      .toMatchObject({ status: 409, data: { error: "fact_duplicate" } });
    const history = (await api("requester", { action: "memory-history", id: mine.data.id })).data.history;
    expect(history.map((event: any) => event.event)).toEqual(["added", "confirmed", "edited"]);

    // Reviewers see every user's facts, removed ones included in the full list.
    expect(await api("reviewer", { action: "memory-remove", id: mine.data.id })).toMatchObject({ status: 200, data: { state: "removed" } });
    const all = (await api("reviewer", { action: "memory-list" })).data.facts;
    expect(all.map((fact: any) => [fact.userId, fact.state]).sort()).toEqual([[null, "confirmed"], ["dev-a", "removed"]].sort());
    expect(all.find((fact: any) => fact.id === mine.data.id).blocked).toMatchObject({ edit: "Only a proposed or confirmed fact can be edited.", remove: "The fact is already removed." });
  });
}, 30_000);

test("a proposed fact with copied values is confirmed only after each value is kept or removed", async () => {
  await withStudio(async (api, root) => {
    const proposed = addFact({ root, workspace: "team-a", actor: { id: "dev-a", role: "contributor" } }, { scope: "user", text: "Lena's manager is ana@example.com.",
      source: { kind: "model", runId: "run-1" }, highlights: [{ value: "ana@example.com", source: "getUser" }] });
    const listed = (await api("requester", { action: "overview" })).data.facts[0];
    expect(listed).toMatchObject({ state: "proposed", blocked: { confirm: "Keep or remove each highlighted value before confirming.", highlight: null } });
    expect(await api("requester", { action: "memory-confirm", id: proposed.id })).toMatchObject({ status: 409, data: { error: "highlights_unresolved" } });
    expect((await api("other", { action: "memory-highlight", id: proposed.id, highlight: "h1", decision: "keep" })).status).toBe(404);
    expect(await api("requester", { action: "memory-highlight", id: proposed.id, highlight: "h1", decision: "remove" }))
      .toMatchObject({ status: 200, data: { text: "Lena's manager is.", blocked: { confirm: null } } });
    expect(await api("requester", { action: "memory-confirm", id: proposed.id })).toMatchObject({ status: 200, data: { state: "confirmed" } });
  });
}, 30_000);

test("the run view marks facts removed or erased since, and only reviewers set the drafting threshold", async () => {
  await withStudio(async (api, root) => {
    const fact = (await api("requester", { action: "memory-add", scope: "user", text: "I work on the mobile app." })).data;
    const ops = openOperations(root, "team-a");
    try {
      ops.saveRun("run-1", { id: "run-1", workspace: "team-a", actor: "dev-a", question: "Hi", status: "completed", answer: "Hello.", steps: [],
        memory: { facts: [{ id: fact.id, scope: "user", text: fact.text }, { id: "fact-gone", scope: "user", removed: true }], leftOut: { user: 0, workspace: 1 } } });
    } finally { ops.close(); }
    const states = async () => (await api("requester", { action: "overview" })).data.runs[0].memory.facts.map((item: any) => item.now);
    expect(await states()).toEqual(["confirmed", "erased"]);
    await api("requester", { action: "memory-remove", id: fact.id });
    expect(await states()).toEqual(["removed", "erased"]);

    expect(await api("requester", { action: "threshold-set", threshold: 5 })).toMatchObject({ status: 403, data: { error: "skill_review_denied" } });
    expect(await api("reviewer", { action: "threshold-set", threshold: 21 })).toMatchObject({ status: 400, data: { error: "invalid_threshold" } });
    expect(await api("reviewer", { action: "threshold-set", threshold: 5 })).toMatchObject({ status: 200, data: { threshold: 5 } });
    expect((await api("requester", { action: "overview" })).data.threshold).toBe(5);
  });
}, 30_000);

test("an automatic proposal lists its source corrections, and who may turn each into a fact", async () => {
  await withStudio(async (api, root) => {
    const ops = openOperations(root, "team-a");
    try {
      for (const id of ["run-1", "run-2"]) ops.saveRun(id, { id, workspace: "team-a", actor: "dev-a", question: "Is issue 7 stale?", status: "completed", answer: "No.", steps: [] });
    } finally { ops.close(); }
    const dev = { id: "dev-a", role: "contributor" as const };
    const first = correctRun(root, "team-a", dev, "run-1", "Issues idle for 40 days are stale.");
    const second = correctRun(root, "team-a", dev, "run-2", "Count from the last comment, not the last edit.");
    const store = openSkillStore(root, "team-a");
    let proposalId: string;
    try { proposalId = store.propose("issue-status", "# issue-status\nIssues idle for 40 days are stale.", first.correction!, "mivu (2 corrections)").id; }
    finally { store.close(); }
    const db = new Database(join(root, ".mivu", "operations.sqlite"));
    try {
      db.run("CREATE TABLE IF NOT EXISTS skill_drafts (id TEXT PRIMARY KEY, workspace TEXT NOT NULL, correctionId TEXT NOT NULL, proposalId TEXT, record TEXT NOT NULL)");
      db.run("INSERT INTO skill_drafts (id, workspace, correctionId, proposalId, record) VALUES (?, ?, ?, ?, ?)", ["d-1", "team-a", first.id, proposalId,
        JSON.stringify({ id: "d-1", correctionId: first.id, correctionIds: [first.id, second.id], status: "proposed", proposalId, skill: "issue-status",
          revises: null, createdBy: "mivu", createdAt: new Date().toISOString(), model: "scripted", rounds: [] })]);
    } finally { db.close(); }

    const shown = async (who: keyof typeof tokens) => (await api(who, { action: "skill-show", id: proposalId })).data;
    const asOther = await shown("other");
    expect(asOther.proposedBy).toBe("mivu (2 corrections)");
    expect(asOther.corrections.map((item: any) => item.id)).toEqual([first.id, second.id]);
    expect(asOther.corrections[0].blocked).toEqual({ user: "Only the run's requester or a workspace reviewer may turn this correction into a fact.",
      workspace: "Only a workspace reviewer may turn a correction into a workspace fact." });
    expect((await shown("requester")).corrections[0].blocked).toEqual({ user: null, workspace: "Only a workspace reviewer may turn a correction into a workspace fact." });

    expect(await api("requester", { action: "correction-fact", id: first.id, scope: "workspace", text: "Stale means 40 days." }))
      .toMatchObject({ status: 403, data: { error: "correction_denied" } });
    expect(await api("requester", { action: "correction-fact", id: first.id, scope: "user", text: "I count staleness from 40 days." }))
      .toMatchObject({ status: 200, data: { fact: { state: "proposed", userId: "dev-a", source: { kind: "correction", correctionId: first.id } } } });
    expect((await shown("reviewer")).corrections[0].blocked).toEqual({ user: "This correction was already turned into a fact.", workspace: "This correction was already turned into a fact." });
    expect(await api("reviewer", { action: "correction-fact", id: first.id, scope: "workspace", text: "Stale means 40 days." }))
      .toMatchObject({ status: 409, data: { error: "correction_already_fact" } });
  });
}, 30_000);
