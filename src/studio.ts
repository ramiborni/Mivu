import { approveOrReject, deployGated } from "./skill-learning";
import { automationAction } from "./automation";
import { isRecord, ToolError } from "./http-tool";
import { openOperations } from "./operations";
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
        if (id && (data.action === "job-approve" || data.action === "job-reject")) {
          return Response.json(await automationAction(root, workspace, actor, data.action === "job-approve" ? "approve" : "reject", id));
        }
        // Pending actions: the same functions as `mivu action`, so the approval rules are identical.
        const withBlocks = (action: PendingAction) => ({ ...action, blocked: actionBlocks(action, actor) });
        if (data.action === "action-list") return Response.json({ actions: listPendingActions(root, workspace).map(withBlocks) });
        if (id && data.action === "action-show") return Response.json(withBlocks(showPendingAction(root, workspace, id)));
        if (id && (data.action === "action-approve" || data.action === "action-reject")) {
          const note = typeof data.note === "string" && data.note.trim() ? data.note.trim().slice(0, 4_000) : undefined;
          return Response.json(withBlocks(await decidePendingAction(root, workspace, actor, id,
            data.action === "action-approve" ? "approved" : "rejected", { note })));
        }
        if (id && data.action === "action-reconcile" && (data.outcome === "done" || data.outcome === "not_done")) {
          const check = typeof data.check === "string" && data.check.trim() ? data.check.trim() : undefined;
          return Response.json(withBlocks(await reconcilePendingAction(root, workspace, actor, id, data.outcome, { check })));
        }
        const skills = openSkillStore(root, workspace);
        try {
          if (data.action === "overview") {
            const operations = openOperations(root, workspace);
            try {
              const { manifest } = await readRegistry(root);
              return Response.json({ workspace, actor: { id: actor.id, role: actor.role }, tools: Object.keys(manifest.tools).sort(),
                proposals: skills.list(), active: skills.active(), runs: operations.runs(),
                actions: listPendingActions(root, workspace).map(withBlocks),
                schedules: operations.schedules(), jobs: operations.jobs() });
            } finally { operations.close(); }
          }
          if (id && data.action === "skill-show") return Response.json({ ...skills.show(id), replays: skills.replays(id) });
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
        const status = failure.code.endsWith("_denied") ? 403 : failure.code.endsWith("_not_found") ? 404 : 400;
        return Response.json({ error: failure.code, message: failure.message }, { status });
      }
    },
  });
}

/** The Studio actions that change which revision of a skill is active; mirrors `SkillDeployAction` in studio/api.ts. */
type SkillDeployAction = "skill-promote" | "skill-rollback";

function isDeployAction(action: unknown): action is SkillDeployAction {
  return action === "skill-promote" || action === "skill-rollback";
}
