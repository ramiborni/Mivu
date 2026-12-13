import { join } from "node:path";

export const routePattern = /^(?:\/(?:[A-Za-z0-9_-]+|\{[A-Za-z][A-Za-z0-9_]*\}))+$/;
export const argumentPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
export const environmentName = /^[A-Z][A-Z0-9_]*$/i;
export const queryNamePattern = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/;

export type QueryType = "string" | "integer" | "number" | "boolean";
export type QueryParameter = { name: string; type: QueryType; required: boolean };
/** The type of a numeric path parameter. Path parameters not listed in a binding's `pathTypes` are strings. */
export type PathType = "integer" | "number";
export type PathTypes = Record<string, PathType>;

/** Reads a binding's `pathTypes`: each key a path parameter, each value integer or number. Returns null when invalid. */
export function readPathTypes(value: unknown, path: string): PathTypes | null {
  if (value === undefined) return {};
  if (!isRecord(value)) return null;
  const names = pathParameters(path);
  for (const [name, type] of Object.entries(value)) if (!names.includes(name) || (type !== "integer" && type !== "number")) return null;
  return value as PathTypes;
}

/** The model-facing JSON Schema of one path parameter. */
export function pathProperty(name: string, types: PathTypes): { type: string; pattern?: string } {
  return Object.hasOwn(types, name) ? { type: types[name] } : { type: "string", pattern: argumentPattern.source };
}

/** Checks a path argument given as text (tool calls pass every argument as a string). */
export function validPathText(name: string, value: string | undefined, types: PathTypes): value is string {
  if (value === undefined) return false;
  return Object.hasOwn(types, name) ? queryValuePatterns[types[name]].test(value) : argumentPattern.test(value);
}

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
  /** `detail` is safe to show the model and the trace: it describes what the host said. */
  constructor(readonly code: string, message: string, readonly status?: number, readonly detail?: string) {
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
  const pathTypes = isRecord(binding) && typeof binding.path === "string" ? readPathTypes(binding.pathTypes, binding.path) : null;
  if (
    !isRecord(binding) || !query || !pathTypes ||
    binding.method !== "GET" ||
    typeof binding.path !== "string" || !routePattern.test(binding.path) ||
    typeof binding.baseUrlEnv !== "string" || !environmentName.test(binding.baseUrlEnv) ||
    typeof binding.bearerTokenEnv !== "string" || !environmentName.test(binding.bearerTokenEnv) ||
    (binding.description !== undefined && (typeof binding.description !== "string" || binding.description.length > 300))
  ) {
    throw new ToolError("invalid_binding", "Expected a GET binding with a path and environment variable references.");
  }
  return {
    path: binding.path, baseUrlEnv: binding.baseUrlEnv, bearerTokenEnv: binding.bearerTokenEnv, query, pathTypes,
    description: binding.description as string | undefined,
    pageParam: readPageParam(binding.pagination, query),
  };
}

function readPageParam(value: unknown, query: QueryParameter[]): string | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value) || typeof value.pageParam !== "string"
    || !query.some((entry) => entry.name === value.pageParam && entry.type === "integer")) {
    throw new ToolError("invalid_binding", "Pagination must name an integer query parameter as pageParam.");
  }
  return value.pageParam;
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
            ...path.map((key) => [key, pathProperty(key, binding.pathTypes)]),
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

/** Calls a registered read tool with a given credential, e.g. the requester's, to check an uncertain write. */
export async function callHttpToolAs(root: string, name: string, args: ReadonlyMap<string, string>, tokenEnv?: string): Promise<unknown> {
  const binding = readBinding(await readBindings(root), name);
  if (!tokenEnv) throw new ToolError("missing_configuration", "The requester has no host credential configured.");
  return dispatchHttpTool(binding, args, tokenEnv);
}

async function dispatchHttpTool(binding: ReturnType<typeof readBinding>, args: ReadonlyMap<string, string>, tokenEnv = binding.bearerTokenEnv): Promise<unknown> {

  const parameters = pathParameters(binding.path);
  for (const parameter of parameters) {
    if (!validPathText(parameter, args.get(parameter), binding.pathTypes)) {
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

  const token = Bun.env[tokenEnv];
  if (!Bun.env[binding.baseUrlEnv] || !token) {
    throw new ToolError("missing_configuration", "Set the host URL and credential environment variables in the binding.");
  }
  const url = hostUrl(binding.baseUrlEnv, path);
  if (binding.pageParam && !args.has(binding.pageParam)) {
    return collectPages(url, token, (page) => {
      const next = new URL(url);
      next.searchParams.set(binding.pageParam!, String(page));
      return next;
    });
  }
  return collectPages(url, token);
}

/** Most pages one read call follows before it returns what it has, marked truncated. */
export const maxPagesPerCall = 5;
/** Longest Retry-After a read waits for, and most retries per request. */
const maxRetryWaitMs = 10_000;
const maxRetries = 2;

/** Resolves a host path against the base URL in `baseUrlEnv`, which must be an HTTPS or loopback HTTP origin. */
export function hostUrl(baseUrlEnv: string, path: string): URL {
  const baseUrl = Bun.env[baseUrlEnv];
  if (!baseUrl) throw new ToolError("missing_configuration", "Set the host URL environment variable in the binding.");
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
  return new URL(path, host);
}

async function collectPages(first: URL, token: string, pageUrl?: (page: number) => URL): Promise<unknown> {
  let url: URL | undefined = first;
  const items: unknown[] = [];
  for (let page = 1; url; page++) {
    const { body, response } = await sendHostRequest({ method: "GET", url, token });
    if (!Array.isArray(body)) return page === 1 ? body : items;
    if (pageUrl && !body.length) break;
    items.push(...body);
    const next: URL | undefined = pageUrl ? (body.length ? pageUrl(page + 1) : undefined) : nextLink(response, url);
    if (page === 1 && !next) return body;
    if (next && page >= maxPagesPerCall) return { items, truncated: true, pagesFetched: page };
    url = next;
  }
  return items;
}

function nextLink(response: Response, current: URL): URL | undefined {
  const header = response.headers.get("link");
  if (!header) return undefined;
  for (const part of header.split(",")) {
    const match = part.match(/^\s*<([^>]*)>\s*;(.*)$/);
    if (!match || !/(?:^|;)\s*rel="?(?:[^";]*\s)?next(?:\s[^";]*)?"?\s*(?:;|$)/i.test(match[2])) continue;
    try {
      const next = new URL(match[1], current);
      return next.origin === current.origin ? next : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function retryDelayMs(response: Response): number | undefined {
  const value = response.headers.get("retry-after")?.trim();
  if (!value) return undefined;
  const ms = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  if (Number.isNaN(ms)) return undefined;
  return Math.max(0, ms);
}

async function hostDetail(response: Response) {
  try {
    const text = (await response.text()).trim();
    let detail = text;
    try {
      const json = JSON.parse(text);
      if (isRecord(json)) {
        const field = [json.message, json.error, json.detail, json.title].find((entry) => typeof entry === "string");
        if (field) detail = field as string;
      }
    } catch {}
    return detail.replace(/[\u0000-\u001f\u007f]+/g, " ").slice(0, 200);
  } catch {
    return "";
  }
}

async function hostFailure(response: Response): Promise<ToolError> {
  const status = response.status;
  if (status === 401 || status === 403) return new ToolError("host_denied", "The host denied the tool call.", status);
  const said = await hostDetail(response);
  const suffix = said ? ": " + said : ".";
  if (status === 429) {
    return new ToolError("host_rate_limited", "The host rate-limited the tool call.", status, "The host rate-limited the call (HTTP 429)" + suffix);
  }
  if (status === 404) return new ToolError("host_not_found", "The host found no such resource.", status, "The host returned HTTP 404" + suffix);
  if (status >= 500) {
    return new ToolError("host_server_error", "The host failed to complete the tool call.", status, "The host failed with HTTP " + status + suffix);
  }
  return new ToolError("host_error", "The host could not complete the tool call.", status, "The host refused the request with HTTP " + status + suffix);
}

/**
 * Sends one request to the host. Reads (GET) retry a 429 or 503 that carries a Retry-After within a bounded wait;
 * writes are sent exactly once and never retried here. Failures come back as typed ToolErrors.
 */
export async function sendHostRequest(input: { method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE"; url: URL; token: string;
  body?: unknown; headers?: Record<string, string> }): Promise<{ body: unknown; response: Response }> {
  const read = input.method === "GET";
  for (let attempt = 0; ; attempt++) {
    let response: Response;
    try {
      response = await fetch(input.url, {
        method: input.method,
        headers: { ...input.headers, Authorization: "Bearer " + input.token, Accept: "application/json",
          ...(input.body !== undefined ? { "Content-Type": "application/json" } : {}) },
        ...(input.body !== undefined ? { body: JSON.stringify(input.body) } : {}),
        redirect: "manual",
        signal: AbortSignal.timeout(5_000),
      });
    } catch {
      throw new ToolError("host_unreachable", "The host did not return a response.");
    }
    if (read && (response.status === 429 || response.status === 503) && attempt < maxRetries) {
      const delay = retryDelayMs(response);
      if (delay !== undefined && delay <= maxRetryWaitMs) {
        await response.body?.cancel();
        await Bun.sleep(delay);
        continue;
      }
    }
    if (!response.ok) throw await hostFailure(response);
    if (response.status === 204) return { body: null, response };
    try {
      return { body: await response.json(), response };
    } catch {
      throw new ToolError("invalid_host_response", "The host did not return a valid JSON result.", response.status);
    }
  }
}
