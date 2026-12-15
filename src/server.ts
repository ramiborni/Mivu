import { openSkillStore } from "./skill-store";
import { resolveHighlight } from "./skill-learning";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { automationAction, type AutomationAction } from "./automation";
import { argumentPattern, isRecord, openHttpToolSession, ToolError } from "./http-tool";
import { listRuns, listRunsPage, saveRun } from "./operations";
import { correctionToFact, correctRun, draftThreshold, listCorrections, setDraftThreshold, showCorrection, skillHealth } from "./corrections";
import { draftAfterCorrection, draftFromCorrections, listDrafts, suggestVariations } from "./skill-drafting";
import { addFact, decideFact, editFact, eraseUserFacts, factHistory, listFacts, removeFact, resolveFactHighlight, type FactScope, type FactState } from "./memory";
import { listDraftingJobs } from "./auto-drafting";
import { decidePendingAction, listPendingActions, reconcilePendingAction, showPendingAction, type PendingActionState } from "./pending-actions";
import { authorizeSkillActor, type SkillActor } from "./skill-policy";
import { startScheduler } from "./scheduler";
import { runWorkspaceAgent } from "./workspace-agent";
import { destinationAction } from "./destinations";

const version = 1;
const runModes = ["workflow", "native", "external"] as const;
const workspaceRoute = /^\/v1\/workspaces\/([A-Za-z0-9][A-Za-z0-9_-]{0,63})\/(runs|automation)$/;
const automationInputs = new Set(["propose", "allow", "activate", "approve", "reject", "deliver", "reconcile", "route", "resume", "run"]);
const destinationRoute = /^\/v1\/workspaces\/([A-Za-z0-9][A-Za-z0-9_-]{0,63})\/destinations(?:\/([a-z0-9][a-z0-9_-]{0,63})(\/rotate)?)?$/;
const automationActions = new Set([...automationInputs, "list", "jobs", "tick"]);
const toolName = /^[A-Za-z0-9_-]{1,64}$/;
const actionRoute = /^\/v1\/workspaces\/([A-Za-z0-9][A-Za-z0-9_-]{0,63})\/actions(?:\/([A-Za-z0-9_-]{1,64})(?:\/(approve|reject|reconcile))?)?$/;
const correctionRoute = /^\/v1\/workspaces\/([A-Za-z0-9][A-Za-z0-9_-]{0,63})\/(?:corrections(?:\/([A-Za-z0-9_-]{1,64})(?:\/(suggest|draft|drafts|fact))?)?|(skills\/health)|runs\/([A-Za-z0-9_-]{1,64})\/correct)$/;
/** Memory (#78–#81): facts, one fact (its history), a fact verb, a highlight on a fact, or erasing one user's facts. */
const memoryRoute = /^\/v1\/workspaces\/([A-Za-z0-9][A-Za-z0-9_-]{0,63})\/memory(?:\/(fact-[A-Za-z0-9-]{1,64})(?:\/(confirm|reject|remove|edit|highlights\/([A-Za-z0-9_-]{1,64})))?|\/users\/([A-Za-z0-9][A-Za-z0-9_-]{0,63}))?$/;
/** Drafting on a threshold (#82, #84): the workspace threshold and the drafting jobs. */
const draftingRoute = /^\/v1\/workspaces\/([A-Za-z0-9][A-Za-z0-9_-]{0,63})\/(skills\/threshold|drafting-jobs)$/;
const highlightRoute = /^\/v1\/workspaces\/([A-Za-z0-9][A-Za-z0-9_-]{0,63})\/skills\/([A-Za-z0-9_-]{1,64})\/highlights\/([A-Za-z0-9_-]{1,64})$/;
const actionStates = new Set<PendingActionState>(["pending", "approved", "rejected", "expired", "executing", "done", "failed", "uncertain"]);

type ToolDefinition = Awaited<ReturnType<typeof openHttpToolSession>>["definitions"][number];
export type ExternalAgent = (input: { workspace: string; question: string; tools: ToolDefinition[] }) => Promise<unknown>;
type RunInput =
  | { mode: "workflow"; tool: string; args: Record<string, unknown> }
  | { mode: "native"; question: string }
  | { mode: "external"; question: string };

function json(value: unknown, status = 200) {
  return Response.json(value, { status, headers: { "Cache-Control": "no-store" } });
}

function readRunInput(input: Record<string, unknown>): RunInput {
  const { mode, question, tool, args } = input;
  if (mode === "workflow" && typeof tool === "string" && toolName.test(tool) && isRecord(args)) {
    return { mode, tool, args };
  }
  if ((mode === "native" || mode === "external") && typeof question === "string" && question.trim() && question.length <= 4096
    && Object.keys(input).length === 2) {
    return { mode, question: question.trim() };
  }
  throw new ToolError("invalid_run", "Supply workflow tool and args, or a question for native or external mode.");
}

async function allowedTools(root: string, workspace: string) {
  let policy: unknown;
  try {
    policy = await Bun.file(join(root, ".mivu", "runtime-policy.json")).json();
  } catch {
    throw new ToolError("invalid_runtime_policy", "Unable to read .mivu/runtime-policy.json.");
  }
  if (!isRecord(policy) || policy.schemaVersion !== 1 || !isRecord(policy.workspaces)) {
    throw new ToolError("invalid_runtime_policy", "Expected a version 1 runtime policy.");
  }
  const entry = Object.hasOwn(policy.workspaces, workspace) ? policy.workspaces[workspace] : undefined;
  if (entry === undefined) return new Set<string>();
  if (!isRecord(entry) || !Array.isArray(entry.tools) || entry.tools.some((name) => typeof name !== "string" || !toolName.test(name))) {
    throw new ToolError("invalid_runtime_policy", "Expected a workspace list of allowed tool names.");
  }
  return new Set<string>(entry.tools);
}

export function externalAgentFromEnvironment(): ExternalAgent | undefined {
  const value = Bun.env.MIVU_EXTERNAL_AGENT_URL;
  if (!value) return undefined;
  let endpoint: URL;
  try {
    endpoint = new URL(value);
  } catch {
    throw new ToolError("invalid_external_endpoint", "Set MIVU_EXTERNAL_AGENT_URL to an HTTPS or loopback HTTP URL.");
  }
  const loopback = endpoint.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname);
  if ((!loopback && endpoint.protocol !== "https:") || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new ToolError("invalid_external_endpoint", "Use an HTTPS or loopback HTTP URL without credentials, query, or fragment.");
  }
  const headers = new Headers({ "Content-Type": "application/json", Accept: "application/json" });
  const token = Bun.env.MIVU_EXTERNAL_AGENT_TOKEN;
  if (token) headers.set("Authorization", "Bearer " + token);
  return async (input) => {
    let response: Response;
    try {
      response = await fetch(endpoint, {
        method: "POST", headers, body: JSON.stringify(input), redirect: "manual", signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new ToolError("external_agent_unreachable", "The external agent did not return a response.");
    }
    if (!response.ok) throw new ToolError("external_agent_error", "The external agent rejected the request.", response.status);
    try {
      return await response.json();
    } catch {
      throw new ToolError("invalid_external_response", "The external agent returned invalid JSON.");
    }
  };
}

async function runTool(root: string, workspace: string, actor: SkillActor,
  input: Exclude<RunInput, { mode: "native" }>, allowed: ReadonlySet<string>, externalAgent?: ExternalAgent) {
  const id = randomUUID();
  const startedAt = new Date().toISOString();
  let tool: string | undefined;
  let args: Record<string, string> | undefined;
  let outcome: { status: "completed"; result: unknown } | { status: "failed"; error: string; httpStatus?: number };
  try {
    if (!actor.hostTokenEnv || !Bun.env[actor.hostTokenEnv]) {
      throw new ToolError("missing_host_identity", "A host credential must be configured for this workspace actor.");
    }
    const session = await openHttpToolSession(root, actor.hostTokenEnv);
    const definitions = session.definitions.filter(({ function: definition }) => allowed.has(definition.name));
    if (input.mode === "external" && !externalAgent) {
      throw new ToolError("external_agent_unavailable", "The standalone server has no external agent configured.");
    }
    if (input.mode === "external" && !definitions.length) {
      throw new ToolError("workspace_tool_denied", "The workspace has no registered tools for external execution.");
    }
    const selection: unknown = input.mode === "workflow"
      ? input : await externalAgent!({ workspace, question: input.question, tools: definitions });
    if (!isRecord(selection) || typeof selection.tool !== "string" || !isRecord(selection.args)) {
      throw new ToolError("invalid_tool_selection", "Expected one registered tool name and its arguments.");
    }
    const definition = definitions.find(({ function: entry }) => entry.name === selection.tool)?.function;
    if (!definition) throw new ToolError("workspace_tool_denied", "The tool is outside this workspace's allowlist.");
    if (definition.parameters.required.includes("workspaceId") && selection.args.workspaceId !== workspace) {
      throw new ToolError("workspace_tool_denied", "The requested arguments are outside this workspace.");
    }
    const parameters = new Map<string, string>();
    for (const [key, given] of Object.entries(selection.args)) {
      // Integer and number path arguments may arrive as JSON numbers; the tool session validates their type.
      const value = typeof given === "number" && Number.isFinite(given) ? String(given) : given;
      if (typeof value !== "string" || !(argumentPattern.test(value) || /^-?\d{1,15}(?:\.\d{1,15})?$/.test(value))) {
        throw new ToolError("invalid_arguments", "Supply supported string path arguments.");
      }
      parameters.set(key, value);
    }
    tool = definition.name;
    const result = await session.call(tool, parameters);
    args = Object.fromEntries(parameters);
    outcome = { status: "completed", result };
  } catch (error) {
    outcome = error instanceof ToolError
      ? { status: "failed", error: error.code, httpStatus: error.status }
      : { status: "failed", error: "workspace_run_failed" };
  }
  const trace = { id, workspace, actor: actor.id, mode: input.mode, startedAt, finishedAt: new Date().toISOString(),
    ...(input.mode === "external" ? { question: input.question } : {}), skills: [], tool, args, ...outcome };
  await saveRun(root, workspace, trace);
  return trace;
}

/**
 * Starts the runtime. Unless `schedulerIntervalMs` is 0 it also runs due schedules on its own every interval
 * (default 15 s); `stop()` stops the scheduler, waiting for a job in progress, before stopping the server.
 */
export function startRuntimeServer(root: string, port = 0,
  options: { externalAgent?: ExternalAgent; schedulerIntervalMs?: number } = {}) {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    maxRequestBodySize: 32_768,
    idleTimeout: 90,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (request.method === "GET" && path === "/v1/health") return json({ status: "ok", version });
      if (request.method === "GET" && path === "/v1/capabilities") {
        return json({ version, modes: runModes.filter((mode) => mode !== "external" || options.externalAgent), automation: true, actions: true, corrections: true, automationWrites: true, destinations: true, automationLimits: true, automationRunNow: true, skillDrafting: true, skillHighlights: true, memory: true, autoDrafting: true });
      }
      const actionMatch = path.match(actionRoute);
      if (actionMatch) return handleAction(root, request, actionMatch[1], actionMatch[2], actionMatch[3]);
      const highlightMatch = path.match(highlightRoute);
      if (highlightMatch) return handleHighlight(root, request, highlightMatch[1], highlightMatch[2], highlightMatch[3]);
      const correctionMatch = path.match(correctionRoute);
      if (correctionMatch) return handleCorrection(root, request, correctionMatch[1], correctionMatch[2], correctionMatch[4], correctionMatch[5], correctionMatch[3]);
      const memoryMatch = path.match(memoryRoute);
      if (memoryMatch) return handleMemory(root, request, memoryMatch[1], memoryMatch[2], memoryMatch[3], memoryMatch[4], memoryMatch[5]);
      const draftingMatch = path.match(draftingRoute);
      if (draftingMatch) return handleDrafting(root, request, draftingMatch[1], draftingMatch[2]);
      const destinationMatch = path.match(destinationRoute);
      if (destinationMatch) return handleDestination(root, request, destinationMatch[1], destinationMatch[2], destinationMatch[3]);
      const route = path.match(workspaceRoute);
      if (!route) return json({ error: "not_found", message: "The route is unavailable in protocol v1." }, 404);
      const [, workspace, resource] = route;
      if (request.method !== "POST" && !(request.method === "GET" && resource === "runs")) {
        return json({ error: "method_not_allowed", message: "The method is not supported for this resource." }, 405);
      }
      const token = request.headers.get("authorization")?.match(/^Bearer ([^\s,]+)$/i)?.[1];
      if (!token) return json({ error: "unauthorized", message: "A workspace bearer credential is required." }, 401);

      try {
        const actor = await authorizeSkillActor(root, workspace, token);
        if (request.method === "GET") {
          const page = readPage(new URL(request.url));
          if (!page) return json(await listRuns(root, workspace));
          const { runs, next } = await listRunsPage(root, workspace, page);
          return paged(runs, next);
        }
        const body: unknown = await request.json().catch(() => undefined);
        if (!isRecord(body)) throw new ToolError("invalid_request", "Expected a JSON object.");
        if (resource === "automation") {
          const { action, input, writes, destination } = body;
          const validWrites = Array.isArray(writes) && writes.length <= 64
            && writes.every((name) => typeof name === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(name));
          if (typeof action !== "string" || !automationActions.has(action)
            || (automationInputs.has(action) ? typeof input !== "string" || !input.trim() || input.length > 512 : input !== undefined)
            || (action === "allow" ? !validWrites : action === "propose" ? writes !== undefined && !validWrites : writes !== undefined)
            || (action === "route" ? destination !== null && (typeof destination !== "string" || !destination) : destination !== undefined)) {
            throw new ToolError("invalid_automation", "Supply an automation action, input when the action requires it, and writes only to propose or allow.");
          }
          return json(await automationAction(root, workspace, actor, action as AutomationAction, input as string | undefined,
            { writes: writes as string[] | undefined, routeTo: action === "route" ? destination as string | null : undefined }));
        }
        const input = readRunInput(body);
        const allowed = await allowedTools(root, workspace);
        if (input.mode === "native") {
          if (!allowed.size) throw new ToolError("workspace_tool_denied", "The workspace has no allowed tools.");
          return json(await runWorkspaceAgent(root, workspace, actor, input.question, { allowedTools: allowed }));
        }
        return json(await runTool(root, workspace, actor, input, allowed, options.externalAgent));
      } catch (error) {
        return failed(error);
      }
    },
  });
  if (options.schedulerIntervalMs === 0) return server;
  const scheduler = startScheduler(root, options.schedulerIntervalMs);
  const stopServer = server.stop.bind(server);
  server.stop = async (closeActiveConnections?: boolean) => {
    await scheduler.stop();
    return stopServer(closeActiveConnections);
  };
  return server;
}

export const conflicts = ["highlights_unresolved", "fact_duplicate", "fact_not_proposed", "fact_not_editable", "memory_limit_reached",
  "correction_already_fact", "highlight_already_resolved", "highlight_still_present", "skill_already_decided", "destination_exists", "draft_not_requested", "job_not_waiting", "automation_not_paused", "automation_not_active", "job_not_reconcilable", "job_lease_lost",
  "pending_action_not_pending", "pending_action_expired", "pending_action_stale", "pending_action_not_uncertain"];

/**
 * Paging for listings: `?limit=` (1–200) and `?after=<cursor>` from the `Mivu-Next-Cursor` header of the previous page.
 * Without either, a listing returns everything, as in 0.4. Null when the request asks for no paging.
 */
function readPage(url: URL): { limit: number; after?: string } | null {
  const limit = url.searchParams.get("limit");
  const after = url.searchParams.get("after");
  if (limit === null && after === null) return null;
  const count = limit === null ? 50 : Number(limit);
  if (!Number.isInteger(count) || count < 1 || count > 200 || (after !== null && (!after || after.length > 160))) {
    throw new ToolError("invalid_request", "Page with limit between 1 and 200 and the after cursor from the previous page.");
  }
  return { limit: count, ...(after === null ? {} : { after }) };
}

/** A page of a listing: the items as the body, and the next page's cursor (when there is one) in `Mivu-Next-Cursor`. */
function paged(items: unknown[], next: string | null) {
  const response = json(items);
  if (next) response.headers.set("Mivu-Next-Cursor", next);
  return response;
}

function failed(error: unknown) {
  const failure = error instanceof ToolError ? error : new ToolError("runtime_error", "The runtime could not finish the request.");
  const status = failure.code.endsWith("_denied") ? 403 : failure.code.endsWith("_not_found") ? 404
    : conflicts.includes(failure.code) ? 409
    : ["invalid_request", "invalid_run", "invalid_automation", "invalid_schedule", "invalid_correction", "invalid_destination", "invalid_replay_cases", "invalid_fact", "invalid_threshold"].includes(failure.code) ? 400 : 500;
  return json({ error: failure.code, message: failure.message }, status);
}

/** The pending actions resource: the same functions as `mivu action`, with the caller's workspace credential as the actor. */
async function handleAction(root: string, request: Request, workspace: string, id?: string, verb?: string) {
  if (request.method !== (verb ? "POST" : "GET")) {
    return json({ error: "method_not_allowed", message: "The method is not supported for this resource." }, 405);
  }
  const token = request.headers.get("authorization")?.match(/^Bearer ([^\s,]+)$/i)?.[1];
  if (!token) return json({ error: "unauthorized", message: "A workspace bearer credential is required." }, 401);
  try {
    const actor = await authorizeSkillActor(root, workspace, token);
    if (!id) {
      const state = new URL(request.url).searchParams.get("state");
      if (state !== null && !actionStates.has(state as PendingActionState)) {
        throw new ToolError("invalid_request", "Filter by a pending action state.");
      }
      const all = await listPendingActions(root, workspace);
      const matching = state === null ? all : all.filter((action) => action.state === state);
      const page = readPage(new URL(request.url));
      if (!page) return json(matching);
      // Actions are listed newest first; the cursor is the ID of the last action on the previous page.
      const start = page.after === undefined ? 0 : matching.findIndex((action) => action.id === page.after) + 1;
      if (page.after !== undefined && start === 0) throw new ToolError("invalid_request", "The cursor does not name an action in this listing.");
      const items = matching.slice(start, start + page.limit);
      return paged(items, start + page.limit < matching.length ? items.at(-1)!.id : null);
    }
    if (!verb) return json(await showPendingAction(root, workspace, id));
    const body: unknown = await request.json().catch(() => undefined);
    if (!isRecord(body)) throw new ToolError("invalid_request", "Expected a JSON object.");
    if (verb === "reconcile") {
      const { outcome, check } = body;
      if ((outcome !== "done" && outcome !== "not_done") || (check !== undefined && (typeof check !== "string" || !toolName.test(check)))
        || Object.keys(body).some((key) => key !== "outcome" && key !== "check")) {
        throw new ToolError("invalid_request", "Supply an outcome of done or not_done, and optionally a read operation to check.");
      }
      return json(await reconcilePendingAction(root, workspace, actor, id, outcome, check === undefined ? {} : { check }));
    }
    const { note, suggestedBody, draft, judge } = body;
    const allowed = verb === "reject" ? ["note", "suggestedBody", "draft", "judge"] : ["note"];
    if ((note !== undefined && (typeof note !== "string" || note.length > 4_000)) || (draft !== undefined && typeof draft !== "boolean")
      || (judge !== undefined && typeof judge !== "boolean")
      || Object.keys(body).some((key) => !allowed.includes(key))) {
      throw new ToolError("invalid_request", verb === "reject"
        ? "Supply an optional note of at most 4000 characters, an optional suggestedBody, an optional boolean draft and an optional boolean judge."
        : "Supply an optional note of at most 4000 characters.");
    }
    const decided = await decidePendingAction(root, workspace, actor, id, verb === "approve" ? "approved" : "rejected", {
      ...(note === undefined ? {} : { note: note as string }), ...(suggestedBody === undefined ? {} : { suggestedBody }),
      ...(draft === undefined ? {} : { draft: draft as boolean }), ...(judge === undefined ? {} : { judge: judge as boolean }) });
    // A rejection with the draft flag drafts at once; a drafting failure is reported next to the recorded rejection.
    const correction = draft === true ? (await listCorrections(root, workspace)).find((item) => item.actionId === id) : undefined;
    return json(correction ? { ...decided, correctionId: correction.id, ...await draftAfterCorrection(root, workspace, actor, correction.id) } : decided);
  } catch (error) {
    return failed(error);
  }
}

/** Resolves a highlighted value on a skill proposal: the same function as `mivu skill highlight`, reviewers only. */
async function handleHighlight(root: string, request: Request, workspace: string, proposalId: string, highlightId: string) {
  if (request.method !== "POST") return json({ error: "method_not_allowed", message: "The method is not supported for this resource." }, 405);
  const token = request.headers.get("authorization")?.match(/^Bearer ([^\s,]+)$/i)?.[1];
  if (!token) return json({ error: "unauthorized", message: "A workspace bearer credential is required." }, 401);
  try {
    const actor = await authorizeSkillActor(root, workspace, token);
    const body: unknown = await request.json().catch(() => undefined);
    if (!isRecord(body) || typeof body.decision !== "string" || Object.keys(body).some((key) => key !== "decision")) {
      throw new ToolError("invalid_request", "Supply a decision: keep or remove.");
    }
    const store = openSkillStore(root, workspace);
    return json(await resolveHighlight(root, workspace, store, actor, proposalId, highlightId, body.decision));
  } catch (error) {
    return failed(error);
  }
}

/** Corrections, skill health and run corrections: the same functions as `mivu correction`, `mivu skill health` and `mivu run correct`. */
async function handleCorrection(root: string, request: Request, workspace: string, id?: string, health?: string, runId?: string, verb?: string) {
  if (request.method !== (runId || verb === "suggest" || verb === "draft" || verb === "fact" ? "POST" : "GET")) {
    return json({ error: "method_not_allowed", message: "The method is not supported for this resource." }, 405);
  }
  const token = request.headers.get("authorization")?.match(/^Bearer ([^\s,]+)$/i)?.[1];
  if (!token) return json({ error: "unauthorized", message: "A workspace bearer credential is required." }, 401);
  try {
    const actor = await authorizeSkillActor(root, workspace, token);
    if (health) return json(await skillHealth(root, workspace));
    if (id && verb === "drafts") return json(await listDrafts(root, workspace, { correctionId: id }));
    if (id && verb === "fact") {
      const body: unknown = await request.json().catch(() => undefined);
      if (!isRecord(body) || (body.scope !== "user" && body.scope !== "workspace") || typeof body.text !== "string"
        || Object.keys(body).some((key) => key !== "scope" && key !== "text")) {
        throw new ToolError("invalid_request", "Supply a scope of user or workspace and the fact's text.");
      }
      return json(await correctionToFact({ root, workspace, actor }, id, { scope: body.scope, text: body.text }));
    }
    if (id && verb) {
      const body: unknown = await request.json().catch(() => undefined);
      const accept = isRecord(body) ? body.accept : undefined;
      const others = isRecord(body) ? body.with : undefined;
      const ids = (value: unknown, most: number) => Array.isArray(value) && value.length <= most && value.every((item) => typeof item === "string");
      if (!isRecord(body) || Object.keys(body).some((key) => verb !== "draft" || (key !== "accept" && key !== "with"))
        || (accept !== undefined && !ids(accept, 2)) || (others !== undefined && !ids(others, 9))) {
        throw new ToolError("invalid_request", verb === "draft"
          ? "Supply an optional accept list of variation IDs, or with: other correction IDs on the same skill revision." : "Expected an empty JSON object.");
      }
      return json(verb === "suggest" ? await suggestVariations(root, workspace, actor, id)
        : await draftFromCorrections(root, workspace, actor, [id, ...(others as string[] | undefined ?? [])], accept ? { accept: accept as string[] } : {}));
    }
    if (!runId) return json(id ? await showCorrection(root, workspace, id) : await listCorrections(root, workspace));
    const body: unknown = await request.json().catch(() => undefined);
    if (!isRecord(body) || typeof body.correction !== "string" || (body.draft !== undefined && typeof body.draft !== "boolean")
      || Object.keys(body).some((key) => key !== "correction" && key !== "draft")) {
      throw new ToolError("invalid_request", "Supply a correction and an optional boolean draft (default true).");
    }
    const correction = await correctRun(root, workspace, actor, runId, body.correction);
    // "Correct this" always drafts unless the body says {draft: false}; the correction stays recorded if drafting fails.
    return json(body.draft === false ? correction : { ...correction, ...await draftAfterCorrection(root, workspace, actor, correction.id) });
  } catch (error) {
    return failed(error);
  }
}

const factScopes = new Set(["user", "workspace"]);
const factStates = new Set(["proposed", "confirmed", "rejected", "removed", "all"]);

/**
 * Memory: the same functions as `mivu memory`, with the caller's workspace credential as the actor. GET lists facts
 * (filters: scope, user, state) or shows one with its history; POST adds a fact or applies a verb; DELETE on
 * `memory/users/<id>` erases that user's facts.
 */
async function handleMemory(root: string, request: Request, workspace: string, id?: string, verb?: string, highlightId?: string, userId?: string) {
  const expected = userId ? "DELETE" : verb ? "POST" : id ? "GET" : request.method === "POST" ? "POST" : "GET";
  if (request.method !== expected) return json({ error: "method_not_allowed", message: "The method is not supported for this resource." }, 405);
  const token = request.headers.get("authorization")?.match(/^Bearer ([^\s,]+)$/i)?.[1];
  if (!token) return json({ error: "unauthorized", message: "A workspace bearer credential is required." }, 401);
  try {
    const context = { root, workspace, actor: await authorizeSkillActor(root, workspace, token) };
    if (userId) return json(await eraseUserFacts(context, userId));
    if (request.method === "GET" && id) return json(await factHistory(context, id));
    if (request.method === "GET") {
      const params = new URL(request.url).searchParams;
      const scope = params.get("scope"), user = params.get("user"), state = params.get("state");
      if ((scope !== null && !factScopes.has(scope)) || (state !== null && !factStates.has(state))) {
        throw new ToolError("invalid_request", "Filter by a scope of user or workspace and a fact state.");
      }
      return json(await listFacts(context, { ...(scope ? { scope: scope as FactScope } : {}), ...(user ? { user } : {}),
        ...(state ? { state: state as FactState | "all" } : {}) }));
    }
    const body: unknown = await request.json().catch(() => undefined);
    if (!isRecord(body)) throw new ToolError("invalid_request", "Expected a JSON object.");
    const only = (...keys: string[]) => Object.keys(body).every((key) => keys.includes(key));
    if (!id) {
      if (!factScopes.has(body.scope as string) || typeof body.text !== "string" || (body.user !== undefined && typeof body.user !== "string")
        || !only("scope", "text", "user")) {
        throw new ToolError("invalid_request", "Supply a scope of user or workspace, the fact's text, and for a user fact an optional user.");
      }
      return json(await addFact(context, { scope: body.scope as FactScope, text: body.text, ...(body.user !== undefined ? { user: body.user as string } : {}) }));
    }
    if (highlightId) {
      if (typeof body.decision !== "string" || !only("decision")) throw new ToolError("invalid_request", "Supply a decision: keep or remove.");
      return json(await resolveFactHighlight(context, id, highlightId, body.decision));
    }
    if (verb === "edit") {
      if (typeof body.text !== "string" || !only("text")) throw new ToolError("invalid_request", "Supply the fact's new text.");
      return json(await editFact(context, id, body.text));
    }
    if (!only()) throw new ToolError("invalid_request", "Expected an empty JSON object.");
    return json(verb === "remove" ? await removeFact(context, id) : await decideFact(context, id, verb === "confirm" ? "confirmed" : "rejected"));
  } catch (error) {
    return failed(error);
  }
}

/** The drafting threshold (GET for members, POST for reviewers) and the automatic drafting jobs (GET). */
async function handleDrafting(root: string, request: Request, workspace: string, resource: string) {
  const threshold = resource === "skills/threshold";
  if (request.method !== "GET" && !(threshold && request.method === "POST")) {
    return json({ error: "method_not_allowed", message: "The method is not supported for this resource." }, 405);
  }
  const token = request.headers.get("authorization")?.match(/^Bearer ([^\s,]+)$/i)?.[1];
  if (!token) return json({ error: "unauthorized", message: "A workspace bearer credential is required." }, 401);
  try {
    const actor = await authorizeSkillActor(root, workspace, token);
    if (!threshold) return json(await listDraftingJobs(root, workspace));
    if (request.method === "GET") return json({ threshold: await draftThreshold(root, workspace) });
    const body: unknown = await request.json().catch(() => undefined);
    if (!isRecord(body) || Object.keys(body).some((key) => key !== "threshold")) throw new ToolError("invalid_request", "Supply a threshold.");
    return json(await setDraftThreshold({ root, workspace, actor }, body.threshold));
  } catch (error) {
    return failed(error);
  }
}

/** The destinations resource: the same function as `mivu destination`, reviewers only. Secrets appear only in add and rotate replies. */
async function handleDestination(root: string, request: Request, workspace: string, name?: string, rotate?: string) {
  const expected = rotate ? "POST" : name ? "DELETE" : request.method === "POST" ? "POST" : "GET";
  if (request.method !== expected) return json({ error: "method_not_allowed", message: "The method is not supported for this resource." }, 405);
  const token = request.headers.get("authorization")?.match(/^Bearer ([^\s,]+)$/i)?.[1];
  if (!token) return json({ error: "unauthorized", message: "A workspace bearer credential is required." }, 401);
  try {
    const actor = await authorizeSkillActor(root, workspace, token);
    if (rotate) return json(await destinationAction(root, workspace, actor, "rotate", { name }));
    if (name) return json(await destinationAction(root, workspace, actor, "remove", { name }));
    if (request.method === "GET") return json(await destinationAction(root, workspace, actor, "list"));
    const body: unknown = await request.json().catch(() => undefined);
    if (!isRecord(body) || typeof body.name !== "string" || typeof body.url !== "string"
      || (body.events !== undefined && (!Array.isArray(body.events) || body.events.some((event) => typeof event !== "string")))
      || (body.allowPrivate !== undefined && typeof body.allowPrivate !== "boolean")
      || Object.keys(body).some((key) => !["name", "url", "events", "allowPrivate"].includes(key))) {
      throw new ToolError("invalid_request", "Supply a name, an HTTPS url, and optionally events and allowPrivate.");
    }
    return json(await destinationAction(root, workspace, actor, "add",
      { name: body.name, url: body.url, events: body.events as string[] | undefined, allowPrivate: body.allowPrivate as boolean | undefined }), 201);
  } catch (error) {
    return failed(error);
  }
}
