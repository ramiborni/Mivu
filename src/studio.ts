import { approveOrReject, checkApproval, checkPromotion, deployGated, learningOf, resolveHighlight } from "./skill-learning";
import { correctionToFact, correctRun, draftThreshold, listCorrections, setDraftThreshold, skillHealth, type Correction } from "./corrections";
import { addFact, decideFact, editFact, factBlocks, factHistory, factStates, listFacts, removeFact, resolveFactHighlight, type Fact, type FactScope, type RecordedFact } from "./memory";
import { listDraftingJobs } from "./auto-drafting";
import { draftAfterCorrection, listDrafts } from "./skill-drafting";
import { destinationAction } from "./destinations";
import { conflicts } from "./server";
import type { SkillActor } from "./skill-policy";
import { automationAction } from "./automation";
import { isRecord, ToolError } from "./http-tool";
import { automations, openOperations } from "./operations";
import { authorizeSkillActor, requireReviewer } from "./skill-policy";
import { openSkillStore } from "./skill-store";
import { runWorkspaceAgent } from "./workspace-agent";
import { readRegistry } from "./binding-registry";
import { actionBlocks, decidePendingAction, listPendingActions, reconcilePendingAction, showPendingAction, type PendingAction } from "./pending-actions";
import app from "../studio/index.html";

export function startStudio(root: string, port: number) {
  return Bun.serve({
    hostname: "127.0.0.1", port,
    // MIVU_STUDIO_DEV=1 serves unminified code with hot reload while working on Studio itself.
    development: Bun.env.MIVU_STUDIO_DEV === "1",
    routes: { "/": app },
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (request.method !== "POST" || path !== "/api") return new Response(null, { status: 404 });
      const data: unknown = await request.json().catch(() => null);
      if (!isRecord(data) || typeof data.workspace !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(data.workspace)) {
        return Response.json({ error: "invalid_workspace" }, { status: 400 });
      }
      const workspace = data.workspace;
      const token = request.headers.get("authorization")?.match(/^Bearer (.+)$/i)?.[1] ?? "";
      const id = typeof data.id === "string" ? data.id.trim() : "";
      try {
        const actor = await authorizeSkillActor(root, workspace, token);
        if (data.action === "run" && typeof data.question === "string" && data.question.trim()) {
          return Response.json(await runWorkspaceAgent(root, workspace, actor, data.question.trim()));
        }
        if (data.action === "run-stream" && typeof data.question === "string" && data.question.trim()) {
          // Newline-delimited JSON: one {"type":"step"} line per tool call, then one {"type":"trace"} line.
          const question = data.question.trim();
          const encoder = new TextEncoder();
          const body = new ReadableStream<Uint8Array>({
            async start(controller) {
              const send = (value: unknown) => controller.enqueue(encoder.encode(JSON.stringify(value) + "\n"));
              try {
                const start = performance.now();
                const trace = await runWorkspaceAgent(root, workspace, actor, question, {
                  onStep(step) {
                    // Stamp the recorded step before the run is saved. Includes model time.
                    Object.assign(step, { elapsedMs: Math.round(performance.now() - start) });
                    send({ type: "step", step });
                  },
                });
                send({ type: "trace", trace });
              } catch {
                send({ type: "error", error: "studio_error", message: "The run could not finish." });
              } finally { controller.close(); }
            },
          });
          return new Response(body, { headers: { "Content-Type": "application/x-ndjson", "Cache-Control": "no-store" } });
        }
        if (id && data.action === "run-correct") {
          // "Correct this" always drafts; the correction stays recorded when drafting fails (same as `mivu run correct`).
          const correction = correctRun(root, workspace, actor, id, typeof data.correction === "string" ? data.correction : "");
          return Response.json({ ...correction, ...await draftAfterCorrection(root, workspace, actor, correction.id) });
        }
        if (id && (data.action === "automation-resume" || data.action === "automation-run")) {
          // Run now is `mivu automation run`: one job at once for the owner or a reviewer, the next due time unchanged.
          return Response.json(await automationAction(root, workspace, actor, data.action === "automation-run" ? "run" : "resume", id));
        }
        if (data.action === "destination-list") return Response.json(await destinationAction(root, workspace, actor, "list"));
        if (data.action === "destination-add" || data.action === "destination-remove" || data.action === "destination-rotate") {
          const events = Array.isArray(data.events) && data.events.every((event) => typeof event === "string") ? data.events as string[] : undefined;
          return Response.json(await destinationAction(root, workspace, actor, data.action.slice("destination-".length) as "add" | "remove" | "rotate", {
            name: typeof data.name === "string" ? data.name.trim() : "", url: typeof data.url === "string" ? data.url.trim() : "",
            events, allowPrivate: data.allowPrivate === true }));
        }
        if (id && (data.action === "job-approve" || data.action === "job-reject")) {
          return Response.json(await automationAction(root, workspace, actor, data.action === "job-approve" ? "approve" : "reject", id));
        }
        // Pending actions: the same functions as `mivu action`, so the approval rules are identical.
        const withBlocks = (action: PendingAction) => ({ ...action, blocked: actionBlocks(action, actor) });
        if (data.action === "action-list") return Response.json({ actions: (await listPendingActions(root, workspace)).map(withBlocks) });
        if (id && data.action === "action-show") return Response.json(withBlocks(await showPendingAction(root, workspace, id)));
        if (id && (data.action === "action-approve" || data.action === "action-reject")) {
          const note = typeof data.note === "string" && data.note.trim() ? data.note.trim().slice(0, 4_000) : undefined;
          if (data.action === "action-approve") return Response.json(withBlocks(await decidePendingAction(root, workspace, actor, id, "approved", { note })));
          // A rejection may carry a suggested body and "Draft a skill from this" (off by default), as in `mivu action reject`.
          const draft = data.draft === true;
          const judge = data.judge === true;
          const decided = withBlocks(await decidePendingAction(root, workspace, actor, id, "rejected", {
            note, ...(data.suggestedBody === undefined ? {} : { suggestedBody: data.suggestedBody }), ...(draft ? { draft } : {}), ...(judge ? { judge } : {}) }));
          const correction = draft ? listCorrections(root, workspace).find((item) => item.actionId === id) : undefined;
          return Response.json(correction ? { ...decided, correctionId: correction.id, ...await draftAfterCorrection(root, workspace, actor, correction.id) } : decided);
        }
        if (id && data.action === "action-reconcile" && (data.outcome === "done" || data.outcome === "not_done")) {
          const check = typeof data.check === "string" && data.check.trim() ? data.check.trim() : undefined;
          return Response.json(withBlocks(await reconcilePendingAction(root, workspace, actor, id, data.outcome, { check })));
        }
        // Memory: the same functions as `mivu memory`, so who may add, confirm, edit or remove is identical.
        const context = { root, workspace, actor };
        const withFactBlocks = (fact: Fact) => ({ ...fact, blocked: factBlocks(actor, fact) });
        const text = typeof data.text === "string" ? data.text : "";
        const scope = data.scope === "user" || data.scope === "workspace" ? data.scope as FactScope : undefined;
        if (data.action === "memory-list") return Response.json({ facts: listFacts(context, { state: "all" }).map(withFactBlocks) });
        if (data.action === "memory-add") {
          if (!scope) throw new ToolError("invalid_fact", "The scope is user or workspace.");
          const user = typeof data.user === "string" && data.user.trim() ? data.user.trim() : undefined;
          return Response.json(withFactBlocks(addFact(context, { scope, text, ...(user ? { user } : {}) })));
        }
        if (id && data.action === "memory-history") return Response.json(factHistory(context, id));
        if (id && (data.action === "memory-confirm" || data.action === "memory-reject")) {
          return Response.json(withFactBlocks(decideFact(context, id, data.action === "memory-confirm" ? "confirmed" : "rejected")));
        }
        if (id && data.action === "memory-edit") return Response.json(withFactBlocks(editFact(context, id, text)));
        if (id && data.action === "memory-remove") return Response.json(withFactBlocks(removeFact(context, id)));
        if (id && data.action === "memory-highlight" && typeof data.highlight === "string") {
          return Response.json(withFactBlocks(resolveFactHighlight(context, id, data.highlight, typeof data.decision === "string" ? data.decision : "")));
        }
        if (id && data.action === "correction-fact") {
          if (!scope) throw new ToolError("invalid_fact", "The scope is user or workspace.");
          return Response.json(correctionToFact(context, id, { scope, text }));
        }
        if (data.action === "threshold-set") return Response.json(setDraftThreshold(context, data.threshold));
        const skills = openSkillStore(root, workspace);
        try {
          if (data.action === "overview") {
            const operations = openOperations(root, workspace);
            try {
              const { manifest } = await readRegistry(root);
              const destinations = await blockedByAsync(() => destinationAction(root, workspace, actor, "list"));
              const listed = await automationAction(root, workspace, actor, "list") as { owner: string; status: string }[];
              const mayAct = (schedule: { owner: string }) => schedule.owner === actor.id || actor.role === "reviewer";
              const schedules = listed.map((schedule) => ({ ...schedule,
                blocked: { resume: schedule.status !== "paused" ? "The schedule is not paused."
                  : mayAct(schedule) ? null : "Only the schedule's owner or a workspace reviewer may resume it.",
                // Same order as `automationAction(..., "run")`: who may run it, then whether it is active.
                run: !mayAct(schedule) ? "Only the schedule's owner or a workspace reviewer may run it now."
                  : schedule.status !== "active" ? "Only an active schedule can run; this one is a draft or paused." : null } }));
              return Response.json({ workspace, actor: { id: actor.id, role: actor.role }, tools: Object.keys(manifest.tools).sort(),
                proposals: skills.list(), active: skills.active(), health: skillHealth(root, workspace),
                runs: withFactStates(root, workspace, operations.runs()).map((run) => ({ ...run, blocked: { correct: correctBlock(run, actor) } })),
                facts: listFacts(context).map(withFactBlocks), threshold: draftThreshold(root, workspace), draftingJobs: listDraftingJobs(root, workspace),
                actions: (await listPendingActions(root, workspace)).map(withBlocks),
                schedules, jobs: await automations(root, workspace).jobs(),
                destinations: destinations.value ?? [], blocked: { destinations: destinations.reason } });
            } finally { operations.close(); }
          }
          if (id && data.action === "skill-show") {
            const proposal = skills.show(id);
            const drafts = listDrafts(root, workspace, { proposalId: id });
            const revises = drafts[0]?.revises;
            const reviewer = actor.role === "reviewer" ? null : "A workspace reviewer must make this decision.";
            const promote = proposal.status !== "approved" ? "Only an approved proposal can be promoted."
              : reviewer ?? (await blockedByAsync(() => checkPromotion(root, workspace, skills, id))).reason;
            // The corrections the proposal was drafted from, each with whether the actor may turn it into a fact.
            const sourceIds = new Set(drafts.flatMap((draft) => draft.correctionIds ?? [draft.correctionId]));
            const operations = openOperations(root, workspace);
            let requesters: Map<string, unknown>;
            try { requesters = new Map(operations.runs().map((run: { id: string; actor?: unknown }) => [run.id, run.actor])); }
            finally { operations.close(); }
            const corrections = listCorrections(root, workspace).filter((item) => sourceIds.has(item.id)).reverse()
              .map((item) => ({ ...item, blocked: correctionFactBlock(item, requesters.get(item.runId), actor) }));
            return Response.json({ ...proposal, replays: skills.replays(id), drafts, learning: learningOf(root, workspace, id), corrections,
              baseDraft: revises ? skills.show(revises.proposalId).draft : null,
              blocked: { highlight: proposal.status !== "pending" ? "Highlights can be resolved only on a pending proposal." : reviewer,
                approve: proposal.status !== "pending" ? "The proposal is already decided." : reviewer ?? blockedBy(() => checkApproval(root, workspace, skills, id)).reason,
                promote } });
          }
          if (id && data.action === "skill-highlight" && typeof data.highlight === "string") {
            return Response.json(await resolveHighlight(root, workspace, skills, actor, id, data.highlight, typeof data.decision === "string" ? data.decision : ""));
          }
          if (id && (data.action === "skill-approve" || data.action === "skill-reject")) {
            requireReviewer(actor);
            return Response.json(approveOrReject(root, workspace, skills, id, data.action === "skill-approve" ? "approved" : "rejected", actor.id, null));
          }
          if (id && isDeployAction(data.action)) {
            requireReviewer(actor);
            return Response.json(await deployGated(root, workspace, skills, id, actor.id, data.action === "skill-rollback"));
          }
          return Response.json({ error: "invalid_action" }, { status: 400 });
        } finally { skills.close(); }
      } catch (error) {
        const failure = error instanceof ToolError ? error : new ToolError("studio_error", "The Studio operation failed.");
        const status = failure.code.endsWith("_denied") ? 403 : failure.code.endsWith("_not_found") ? 404
          : conflicts.includes(failure.code) || gateRefusals.includes(failure.code) ? 409 : 400;
        return Response.json({ error: failure.code, message: failure.message }, { status });
      }
    },
  });
}

/** Approval and promotion gates: Studio shows them as 409 refusals with the gate's reasons. */
const gateRefusals = ["highlights_unresolved", "skill_replay_required", "skill_promotion_refused"];

/** Runs a check that throws a ToolError when the actor may not act, returning its value or the reason. */
function blockedBy<T>(check: () => T): { value: T | null; reason: string | null } {
  try { return { value: check(), reason: null }; }
  catch (error) { if (error instanceof ToolError) return { value: null, reason: error.message }; throw error; }
}
async function blockedByAsync<T>(check: () => Promise<T>): Promise<{ value: T | null; reason: string | null }> {
  try { return { value: await check(), reason: null }; }
  catch (error) { if (error instanceof ToolError) return { value: null, reason: error.message }; throw error; }
}

/** Mirrors `correctionToFact`: who may turn a correction into a user fact (about the run's requester) or a workspace fact. */
function correctionFactBlock(correction: Correction, requester: unknown, actor: SkillActor) {
  const done = correction.factId ? "This correction was already turned into a fact." : null;
  const reviewer = actor.role === "reviewer";
  return {
    user: done ?? (typeof requester !== "string" ? "The corrected run has no requester to make a user fact about."
      : reviewer || requester === actor.id ? null : "Only the run's requester or a workspace reviewer may turn this correction into a fact."),
    workspace: done ?? (reviewer ? null : "Only a workspace reviewer may turn a correction into a workspace fact."),
  };
}

/**
 * Marks each fact a run recorded with its state now: erased facts (text gone, or no longer stored) and facts removed
 * since the run, so the run view can show what the run used and what has changed.
 */
function withFactStates<T extends { memory?: unknown }>(root: string, workspace: string, runs: T[]): T[] {
  const recorded = (run: T) => (isRecord(run.memory) && Array.isArray(run.memory.facts) ? run.memory.facts : []) as RecordedFact[];
  const states = factStates(root, workspace, [...new Set(runs.flatMap((run) => recorded(run).flatMap((fact) => fact.id ? [fact.id] : [])))]);
  return runs.map((run) => {
    const facts = recorded(run);
    if (!facts.length) return run;
    return { ...run, memory: { ...run.memory as object, facts: facts.map((fact) => ({ ...fact,
      now: "removed" in fact || !fact.id || !states.has(fact.id) ? (fact.id ? "erased" : "unknown") : states.get(fact.id)! })) } };
  });
}

/** Mirrors `correctRun`: a run's requester or a workspace reviewer may correct it. */
function correctBlock(run: { actor?: unknown }, actor: SkillActor) {
  return run.actor === actor.id || actor.role === "reviewer" ? null : "Only the run's requester or a workspace reviewer may correct this run.";
}

/** The Studio actions that change which revision of a skill is active; mirrors `SkillDeployAction` in studio/api.ts. */
type SkillDeployAction = "skill-promote" | "skill-rollback";

function isDeployAction(action: unknown): action is SkillDeployAction {
  return action === "skill-promote" || action === "skill-rollback";
}
