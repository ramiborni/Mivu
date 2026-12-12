import { automationAction } from "./automation";
import { isRecord, ToolError } from "./http-tool";
import { openOperations } from "./operations";
import { authorizeSkillActor, requireReviewer } from "./skill-policy";
import { openSkillStore } from "./skill-store";
import { runWorkspaceAgent } from "./workspace-agent";

const page = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Mivu Studio</title>
<style>
body{font:16px system-ui,sans-serif;background:#f5f7fa;color:#17243b;margin:0}
main{max-width:900px;margin:36px auto;padding:0 20px}
h1{font-size:30px;margin:0 0 24px}h2{font-size:18px;margin-top:0}
section{background:white;border:1px solid #d7deeb;border-radius:12px;padding:18px;margin:12px 0}
.row{display:flex;flex-wrap:wrap;gap:10px;margin:10px 0;align-items:end}
label{display:grid;gap:6px;flex:1 1 220px}
input,button{font:inherit;padding:9px;border:1px solid #97a7bf;border-radius:6px;box-sizing:border-box}
button{background:#e9effb;color:#17243b;cursor:pointer}button:hover{background:#dce7fc}
pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#18273e;color:#eff5ff;padding:16px;border-radius:8px;min-height:84px}
</style>
</head>
<body><main>
<h1>Mivu Studio</h1>
<section aria-label="Workspace">
<div class="row"><label>Workspace<input id="workspace" value="demo-a"></label>
<label>Workspace credential<input id="token" type="password" autocomplete="off"></label>
<button type="button" data-action="overview">Load workspace</button></div></section>
<section><h2>Try an agent</h2><div class="row"><label>Question<input id="question" placeholder="What is the status of order ord-100?"></label>
<button type="button" data-action="run">Run</button></div></section>
<section><h2>Review proposals and actions</h2><div class="row"><label>Proposal or job ID<input id="id"></label>
<button type="button" data-action="skill-show">Inspect skill</button></div>
<div class="row"><button type="button" data-action="skill-approve">Approve skill</button><button type="button" data-action="skill-reject">Reject skill</button>
<button type="button" data-action="job-approve">Approve action</button><button type="button" data-action="job-reject">Reject action</button></div></section>
<h2>Workspace results</h2><pre id="results" aria-live="polite">Load a workspace to see proposals, run traces, and pending actions.</pre>
<script>
const get = (id) => document.getElementById(id);
const results = get("results");
for (const button of document.querySelectorAll("[data-action]")) {
  button.addEventListener("click", async () => {
    button.disabled = true;
    results.textContent = "Working…";
    try {
      const response = await fetch("/api", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer " + get("token").value },
        body: JSON.stringify({ action: button.dataset.action, workspace: get("workspace").value,
          id: get("id").value, question: get("question").value })
      });
      results.textContent = JSON.stringify(await response.json(), null, 2);
    } catch {
      results.textContent = "The local request failed.";
    } finally { button.disabled = false; }
  });
}
</script></main></body></html>`;

export function startStudio(root: string, port: number) {
  return Bun.serve({
    hostname: "127.0.0.1", port,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (request.method === "GET" && path === "/") {
        return new Response(page, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
      }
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
        if (id && (data.action === "job-approve" || data.action === "job-reject")) {
          return Response.json(await automationAction(root, workspace, actor, data.action === "job-approve" ? "approve" : "reject", id));
        }
        const skills = openSkillStore(root, workspace);
        try {
          if (data.action === "overview") {
            const operations = openOperations(root, workspace);
            try {
              return Response.json({ workspace, proposals: skills.list(), active: skills.active(), runs: operations.runs(),
                schedules: operations.schedules(), jobs: operations.jobs() });
            } finally { operations.close(); }
          }
          if (id && data.action === "skill-show") return Response.json({ ...skills.show(id), replays: skills.replays(id) });
          if (id && (data.action === "skill-approve" || data.action === "skill-reject")) {
            requireReviewer(actor);
            return Response.json(skills.decide(id, data.action === "skill-approve" ? "approved" : "rejected", actor.id, null));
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
