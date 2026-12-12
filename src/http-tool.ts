import { join } from "node:path";

export const routePattern = /^(?:\/(?:[A-Za-z0-9_-]+|\{[A-Za-z][A-Za-z0-9_]*\}))+$/;
export const argumentPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
export const environmentName = /^[A-Z][A-Z0-9_]*$/i;
export const queryNamePattern = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/;

export type QueryType = "string" | "integer" | "number" | "boolean";
export type QueryParameter = { name: string; type: QueryType; required: boolean };

const queryValuePatterns: Record<QueryType, RegExp> = {
  string: /^[^\u0000-\u001f\u007f]{1,500}$/,
  integer: /^-?\d{1,15}$/,
  number: /^-?\d{1,15}(?:\.\d{1,15})?$/,
  boolean: /^(?:true|false)$/,
};

function readQueryParameters(value: unknown, path: string): QueryParameter[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 30) return null;
  const names = new Set(pathParameters(path));
  const parameters: QueryParameter[] = [];
  for (const entry of value) {
    if (!isRecord(entry) || typeof entry.name !== "string" || !queryNamePattern.test(entry.name) || names.has(entry.name)
      || typeof entry.type !== "string" || !Object.hasOwn(queryValuePatterns, entry.type) || typeof entry.required !== "boolean") {
      return null;
    }
    names.add(entry.name);
    parameters.push({ name: entry.name, type: entry.type as QueryType, required: entry.required });
  }
  return parameters;
}

export function pathParameters(path: string): string[] {
  return [...new Set(Array.from(path.matchAll(/\{([^}]+)\}/g), (match) => match[1]))];
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isBindingManifest(value: unknown): value is { schemaVersion: 1; tools: Record<string, unknown> } {
  return isRecord(value) && value.schemaVersion === 1 && isRecord(value.tools);
}

export class ToolError extends Error {
  constructor(readonly code: string, message: string, readonly status?: number) {
    super(message);
  }
}

async function readBindings(root: string) {
  let manifest: unknown;
  try {
    manifest = await Bun.file(join(root, ".mivu", "bindings.json")).json();
  } catch {
    throw new ToolError("invalid_binding", "Unable to read .mivu/bindings.json as JSON.");
  }
  if (!isBindingManifest(manifest)) {
    throw new ToolError("invalid_binding", "Expected a version 1 tool bindings manifest.");
  }
  return manifest.tools;
}

function readBinding(tools: Record<string, unknown>, name: string) {
  if (!Object.hasOwn(tools, name)) {
    throw new ToolError("tool_not_found", "The requested tool is not registered.");
  }

  const binding = tools[name];
  const query = isRecord(binding) && typeof binding.path === "string" ? readQueryParameters(binding.query, binding.path) : null;
  if (
    !isRecord(binding) || !query ||
    binding.method !== "GET" ||
    typeof binding.path !== "string" || !routePattern.test(binding.path) ||
    typeof binding.baseUrlEnv !== "string" || !environmentName.test(binding.baseUrlEnv) ||
    typeof binding.bearerTokenEnv !== "string" || !environmentName.test(binding.bearerTokenEnv) ||
    (binding.description !== undefined && (typeof binding.description !== "string" || binding.description.length > 300))
  ) {
    throw new ToolError("invalid_binding", "Expected a GET binding with a path and environment variable references.");
  }
  return {
    path: binding.path, baseUrlEnv: binding.baseUrlEnv, bearerTokenEnv: binding.bearerTokenEnv, query,
    description: binding.description as string | undefined,
  };
}

export async function openHttpToolSession(root: string, tokenEnv?: string) {
  const tools = await readBindings(root);
  const definitions = Object.keys(tools).map((name) => {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(name)) {
      throw new ToolError("invalid_binding", "Tool names used by a model must contain 1–64 letters, digits, underscores, or hyphens.");
    }
    const binding = readBinding(tools, name);
    const path = pathParameters(binding.path);
    return {
      type: "function" as const,
      function: {
        name,
        ...(binding.description ? { description: binding.description } : {}),
        parameters: {
          type: "object",
          properties: Object.fromEntries([
            ...path.map((key) => [key, { type: "string", pattern: argumentPattern.source }]),
            ...binding.query.map(({ name: key, type }) => [key, { type }]),
          ]),
          required: [...path, ...binding.query.filter((entry) => entry.required).map((entry) => entry.name)],
          additionalProperties: false,
        },
      },
    };
  });
  return {
    definitions,
    call: (name: string, args: ReadonlyMap<string, string>) => dispatchHttpTool(readBinding(tools, name), args, tokenEnv),
  };
}

export async function callHttpTool(root: string, name: string, args: ReadonlyMap<string, string>): Promise<unknown> {
  return dispatchHttpTool(readBinding(await readBindings(root), name), args);
}

async function dispatchHttpTool(binding: ReturnType<typeof readBinding>, args: ReadonlyMap<string, string>, tokenEnv = binding.bearerTokenEnv): Promise<unknown> {

  const parameters = pathParameters(binding.path);
  for (const parameter of parameters) {
    const value = args.get(parameter);
    if (!value || !argumentPattern.test(value)) {
      throw new ToolError("invalid_arguments", "A required path argument is missing or invalid.");
    }
  }
  const search = new URLSearchParams();
  for (const { name, type, required } of binding.query) {
    const value = args.get(name);
    if (value === undefined) {
      if (required) throw new ToolError("invalid_arguments", "A required query argument is missing.");
      continue;
    }
    if (!queryValuePatterns[type].test(value)) throw new ToolError("invalid_arguments", "A query argument has an invalid value.");
    search.set(name, value);
  }
  if ([...args.keys()].some((key) => !parameters.includes(key) && !binding.query.some((entry) => entry.name === key))) {
    throw new ToolError("invalid_arguments", "An argument is not declared in the binding.");
  }
  const path = binding.path.replace(/\{([^}]+)\}/g, (_, name: string) => encodeURIComponent(args.get(name)!))
    + (search.size ? "?" + search.toString() : "");

  const baseUrl = Bun.env[binding.baseUrlEnv];
  const token = Bun.env[tokenEnv];
  if (!baseUrl || !token) {
    throw new ToolError("missing_configuration", "Set the host URL and credential environment variables in the binding.");
  }

  let host: URL;
  try {
    host = new URL(baseUrl);
  } catch {
    throw new ToolError("invalid_host", "The host base URL must be a valid HTTP origin.");
  }
  const localHttp = host.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(host.hostname);
  if ((!localHttp && host.protocol !== "https:") || host.username || host.password || host.pathname !== "/"
      || host.search || host.hash) {
    throw new ToolError("invalid_host", "Use an HTTPS origin or a loopback HTTP origin.");
  }

  let response: Response;
  try {
    response = await fetch(new URL(path, host), {
      method: "GET",
      headers: { Authorization: "Bearer " + token, Accept: "application/json" },
      redirect: "manual",
      signal: AbortSignal.timeout(5_000),
    });
  } catch {
    throw new ToolError("host_unreachable", "The host did not return a response.");
  }

  if (response.status === 401 || response.status === 403) {
    throw new ToolError("host_denied", "The host denied the tool call.", response.status);
  }
  if (!response.ok) {
    throw new ToolError("host_error", "The host could not complete the tool call.", response.status);
  }

  try {
    return await response.json();
  } catch {
    throw new ToolError("invalid_host_response", "The host did not return a valid JSON result.", response.status);
  }
}
