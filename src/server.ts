import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { automationAction, type AutomationAction } from "./automation";
import { argumentPattern, isRecord, openHttpToolSession, ToolError } from "./http-tool";
import { openOperations } from "./operations";
import { authorizeSkillActor, type SkillActor } from "./skill-policy";
import { runWorkspaceAgent } from "./workspace-agent";

const version = 1;
const runModes = ["workflow", "native", "external"] as const;
const workspaceRoute = /^\/v1\/workspaces\/([A-Za-z0-9][A-Za-z0-9_-]{0,63})\/(runs|automation)$/;
const automationInputs = new Set(["propose", "activate", "approve", "reject", "deliver", "reconcile"]);
const automationActions = new Set([...automationInputs, "list", "jobs", "tick"]);
const toolName = /^[A-Za-z0-9_-]{1,64}$/;

type ToolDefinition = Awaited<ReturnType<typeof openHttpToolSession>>["definitions"][number];
export type ExternalAgent = (input: { workspace: string; question: string; tools: ToolDefinition[] }) => Promise<unknown>;
type RunInput =
  | { mode: "workflow"; tool: string; args: Record<string, unknown> }
  | { mode: "native"; question: string; orderId?: string }
  | { mode: "external"; question: string };

function json(value: unknown, status = 200) {
  return Response.json(value, { status, headers: { "Cache-Control": "no-store" } });
}

function readRunInput(input: Record<string, unknown>): RunInput {
  const { mode, question, orderId, tool, args } = input;
  if (mode === "workflow" && typeof tool === "string" && toolName.test(tool) && isRecord(args)) {
    return { mode, tool, args };
  }
  if ((mode === "native" || mode === "external") && typeof question === "string" && question.trim() && question.length <= 4096) {
    if (mode === "external" && orderId === undefined) return { mode, question: question.trim() };
    if (mode === "native" && (orderId === undefined || (typeof orderId === "string" && argumentPattern.test(orderId)))) {
      return { mode, question: question.trim(), orderId };
    }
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
    for (const [key, value] of Object.entries(selection.args)) {
      if (typeof value !== "string" || !argumentPattern.test(value)) {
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
  const operations = openOperations(root, workspace);
  try { operations.saveRun(id, trace); }
  finally { operations.close(); }
  return trace;
}

export function startRuntimeServer(root: string, port = 0, options: { externalAgent?: ExternalAgent } = {}) {
  return Bun.serve({
    hostname: "127.0.0.1",
    port,
    maxRequestBodySize: 32_768,
    idleTimeout: 90,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (request.method === "GET" && path === "/v1/health") return json({ status: "ok", version });
      if (request.method === "GET" && path === "/v1/capabilities") {
        return json({ version, modes: runModes.filter((mode) => mode !== "external" || options.externalAgent), automation: true });
      }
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
          const operations = openOperations(root, workspace);
          try { return json(operations.runs()); }
          finally { operations.close(); }
        }
        const body: unknown = await request.json().catch(() => undefined);
        if (!isRecord(body)) throw new ToolError("invalid_request", "Expected a JSON object.");
        if (resource === "automation") {
          const { action, input } = body;
          if (typeof action !== "string" || !automationActions.has(action)
            || (automationInputs.has(action) ? typeof input !== "string" || !input.trim() || input.length > 512 : input !== undefined)) {
            throw new ToolError("invalid_automation", "Supply an automation action and input when the action requires it.");
          }
          return json(await automationAction(root, workspace, actor, action as AutomationAction, input as string | undefined));
        }
        const input = readRunInput(body);
        const allowed = await allowedTools(root, workspace);
        if (input.mode === "native") {
          if (!allowed.has("getOrderStatus")) throw new ToolError("workspace_tool_denied", "The workspace has not enabled getOrderStatus.");
          return json(await runWorkspaceAgent(root, workspace, actor, input.question, input.orderId));
        }
        return json(await runTool(root, workspace, actor, input, allowed, options.externalAgent));
      } catch (error) {
        const failure = error instanceof ToolError ? error : new ToolError("runtime_error", "The runtime could not finish the request.");
        const status = failure.code.endsWith("_denied") ? 403 : failure.code.endsWith("_not_found") ? 404
          : ["job_not_waiting", "job_not_reconcilable", "job_lease_lost"].includes(failure.code) ? 409
          : ["invalid_request", "invalid_run", "invalid_automation", "invalid_schedule"].includes(failure.code) ? 400 : 500;
        return json({ error: failure.code, message: failure.message }, status);
      }
    },
  });
}
