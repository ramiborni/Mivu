import { readFile, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { argumentPattern, environmentName, isRecord, pathParameters, routePattern, ToolError } from "./http-tool";
import { changeApproval, digest, withRegistryLock, type ContractApproval } from "./binding-registry";

const methods = ["get", "head", "options", "trace", "post", "put", "patch", "delete"] as const;
const operationIdPattern = /^[A-Za-z][A-Za-z0-9_.-]{0,127}$/;
const swaggerBasePathPattern = /^(?:\/[A-Za-z0-9_-]+)+$/;
const swaggerPathParameterFields = new Set(["name", "in", "description", "required", "type", "pattern"]);

export type Environment = { baseUrlEnv: string; bearerTokenEnv: string };
export type BearerMapping = { operationId: string; scheme: string };
type SwaggerAuthentication = { alternatives: string[][]; bearerChoices: string[]; mappedBearer?: string };
type InputSchema = {
  type: "object";
  properties: Record<string, { type: "string"; pattern: string }>;
  required: string[];
  additionalProperties: false;
};
export type Candidate = {
  operationId: string | null;
  method: string;
  path: string;
  effect: "read" | "write";
  evidence: string;
  inputSchema: InputSchema | null;
  eligible: boolean;
  reason: string | null;
  authentication?: SwaggerAuthentication;
};

export function parseJson(content: string): unknown {
  return JSON.parse(content.replace(/^\uFEFF/, ""));
}

function jsonPointer(value: string): string {
  return value.replaceAll("~", "~0").replaceAll("/", "~1");
}

function resolveParameter(parameter: unknown, document: Record<string, unknown>, swagger: boolean): unknown {
  if (!isRecord(parameter) || !Object.hasOwn(parameter, "$ref")) return parameter;
  const components = document.components;
  const definitions = swagger ? document.parameters : isRecord(components) ? components.parameters : undefined;
  const prefix = swagger ? "#/parameters/" : "#/components/parameters/";
  if (typeof parameter.$ref !== "string" || !parameter.$ref.startsWith(prefix) || !isRecord(definitions)) return null;
  const token = parameter.$ref.slice(prefix.length);
  if (token.includes("/")) return null;
  const name = token.replaceAll("~1", "/").replaceAll("~0", "~");
  return Object.hasOwn(definitions, name) ? definitions[name] : null;
}

function readInputs(
  path: string,
  item: Record<string, unknown>,
  operation: Record<string, unknown>,
  document: Record<string, unknown>,
  swagger: boolean,
): InputSchema | null {
  if (!routePattern.test(path)) return null;
  const required = pathParameters(path);
  const parameters = new Map<string, Record<string, unknown>>();
  for (const list of [item.parameters, operation.parameters]) {
    if (list === undefined) continue;
    if (!Array.isArray(list)) return null;
    const seen = new Set<string>();
    for (const entry of list) {
      const parameter = resolveParameter(entry, document, swagger);
      if (!isRecord(parameter) || parameter.in !== "path" || typeof parameter.name !== "string"
        || !required.includes(parameter.name) || seen.has(parameter.name)) return null;
      parameters.set(parameter.name, parameter);
      seen.add(parameter.name);
    }
  }
  for (const name of required) {
    const parameter = parameters.get(name);
    if (parameter?.required !== true) return null;
    if (swagger) {
      if (parameter.type !== "string" || (parameter.pattern !== undefined && parameter.pattern !== argumentPattern.source)
        || Object.keys(parameter).some((key) => !swaggerPathParameterFields.has(key) && !key.startsWith("x-"))) return null;
      continue;
    }
    const schema = parameter?.schema;
    if (!isRecord(schema) || schema.type !== "string"
      || (schema.pattern !== undefined && schema.pattern !== argumentPattern.source)
      || Object.keys(schema).some((key) => !["type", "pattern", "title", "description"].includes(key))
      || (parameter.style !== undefined && parameter.style !== "simple")
      || (parameter.explode !== undefined && parameter.explode !== false)) return null;
  }
  return {
    type: "object",
    properties: Object.fromEntries(required.map((name) => [name, { type: "string", pattern: argumentPattern.source }])),
    required,
    additionalProperties: false,
  };
}

function usesBearer(operation: Record<string, unknown>, document: Record<string, unknown>): boolean {
  const security = Object.hasOwn(operation, "security") ? operation.security : document.security;
  if (!Array.isArray(security) || security.length !== 1 || !isRecord(security[0])) return false;
  const entries = Object.entries(security[0]);
  if (entries.length !== 1) return false;
  const [name, scopes] = entries[0];
  const components = document.components;
  if (!Array.isArray(scopes) || scopes.length !== 0 || !isRecord(components)
    || !isRecord(components.securitySchemes) || !Object.hasOwn(components.securitySchemes, name)) return false;
  const scheme = components.securitySchemes[name];
  return isRecord(scheme) && scheme.type === "http" && typeof scheme.scheme === "string"
    && scheme.scheme.toLowerCase() === "bearer";
}

function swaggerAuthentication(operation: Record<string, unknown>, document: Record<string, unknown>): SwaggerAuthentication {
  const security = Object.hasOwn(operation, "security") ? operation.security : document.security;
  const requirements = Array.isArray(security) ? security.filter(isRecord) : [];
  const definitions = document.securityDefinitions;
  const alternatives = requirements.map((requirement) => Object.keys(requirement));
  const bearerChoices = new Set<string>();
  for (const requirement of requirements) {
    const entries = Object.entries(requirement);
    if (entries.length !== 1 || !isRecord(definitions)) continue;
    const [name, scopes] = entries[0];
    if (!Array.isArray(scopes) || scopes.length || !Object.hasOwn(definitions, name)) continue;
    const scheme = definitions[name];
    if (isRecord(scheme) && scheme.type === "apiKey" && scheme.in === "header"
      && typeof scheme.name === "string" && scheme.name.toLowerCase() === "authorization") {
      bearerChoices.add(name);
    }
  }
  return { alternatives, bearerChoices: [...bearerChoices] };
}

export function discover(document: unknown, mappings: ReadonlyMap<string, string> = new Map()): Candidate[] {
  if (!isRecord(document) || !isRecord(document.paths)) {
    throw new ToolError("invalid_openapi", "Expected Swagger 2.0 or OpenAPI 3.0 or 3.1 JSON with paths.");
  }
  const swagger = document.swagger === "2.0" && !Object.hasOwn(document, "openapi");
  if (!swagger && (typeof document.openapi !== "string" || !/^3\.[01]\.\d+$/.test(document.openapi)
    || Object.hasOwn(document, "swagger"))) {
    throw new ToolError("invalid_openapi", "Expected Swagger 2.0 or OpenAPI 3.0 or 3.1 JSON with paths.");
  }
  let basePath = "";
  if (swagger && Object.hasOwn(document, "basePath") && document.basePath !== "/") {
    if (typeof document.basePath !== "string" || !swaggerBasePathPattern.test(document.basePath)) {
      throw new ToolError("invalid_openapi", "Swagger basePath must be a static absolute path made of letters, digits, underscores, and hyphens.");
    }
    basePath = document.basePath;
  }
  const candidates: Candidate[] = [];
  const counts = new Map<string, number>();
  for (const [sourcePath, item] of Object.entries(document.paths)) {
    if (!isRecord(item)) continue;
    const path = basePath + sourcePath;
    for (const method of methods) {
      if (!Object.hasOwn(item, method)) continue;
      const operation = isRecord(item[method]) ? item[method] : {};
      const operationId = typeof operation.operationId === "string" && operationIdPattern.test(operation.operationId)
        ? operation.operationId : null;
      if (operationId) counts.set(operationId, (counts.get(operationId) ?? 0) + 1);
      const inputSchema = sourcePath.startsWith("/") ? readInputs(path, item, operation, document, swagger) : null;
      const authentication = swagger ? swaggerAuthentication(operation, document) : undefined;
      const mapped = operationId ? mappings.get(operationId) : undefined;
      let reason: string | null = null;
      if (!operationId) reason = "Missing or invalid operationId.";
      else if (method !== "get") reason = "Only GET operations can be registered in this prototype.";
      else if (!inputSchema || Object.hasOwn(operation, "requestBody")) reason = swagger
        ? "Unsupported or unresolved inputs. Use only supported required string path parameters."
        : "Unsupported or unresolved input metadata.";
      else if (authentication) {
        if (mapped && authentication.bearerChoices.includes(mapped)) {
          authentication.mappedBearer = mapped;
        } else {
          reason = authentication.bearerChoices.length
            ? "Confirm a published Authorization header scheme with --map-bearer <operationId>=<scheme>."
            : "No standalone Authorization header scheme is published for this operation.";
        }
      } else if (!usesBearer(operation, document)) reason = "Expected one HTTP bearer security scheme.";
      candidates.push({
        operationId,
        method: method.toUpperCase(),
        path,
        effect: ["post", "put", "patch", "delete"].includes(method) ? "write" : "read",
        evidence: "#/paths/" + jsonPointer(sourcePath) + "/" + method,
        inputSchema,
        eligible: reason === null,
        reason,
        ...(authentication && { authentication }),
      });
    }
  }
  for (const candidate of candidates) {
    if (candidate.operationId && (counts.get(candidate.operationId) ?? 0) > 1) {
      candidate.eligible = false;
      candidate.reason = "Duplicate operationId.";
    }
  }
  return candidates;
}

export function validateEnvironment(environment: Environment) {
  if (!environmentName.test(environment.baseUrlEnv) || !environmentName.test(environment.bearerTokenEnv)) {
    throw new ToolError("invalid_configuration", "Host and credential references must be environment variable names.");
  }
}

export async function readContract(root: string, openapi: string) {
  let file: string;
  let project: string;
  try {
    [file, project] = await Promise.all([realpath(openapi), realpath(root)]);
  } catch {
    throw new ToolError("invalid_openapi", "The OpenAPI file and project root must exist.");
  }
  const path = relative(project, file);
  if (!path || path === ".." || path.startsWith(".." + sep) || isAbsolute(path)) {
    throw new ToolError("invalid_openapi", "The OpenAPI file must be inside the project root.");
  }
  let content: Buffer;
  let document: unknown;
  try {
    content = await readFile(file);
    document = parseJson(content.toString("utf8"));
  } catch {
    throw new ToolError("invalid_openapi", "Unable to read the OpenAPI file as JSON.");
  }
  return {
    document,
    source: { path: path.split(sep).join("/"), sha256: digest(content) },
  };
}

export function describeApproval(
  contract: Awaited<ReturnType<typeof readContract>>,
  candidate: Candidate,
  environment: Environment,
  mappedBearer = candidate.authentication?.mappedBearer ?? null,
): ContractApproval {
  const [, , token, method] = candidate.evidence.split("/");
  const document = contract.document;
  const paths = isRecord(document) ? document.paths : null;
  const item = isRecord(paths) ? paths[token.replaceAll("~1", "/").replaceAll("~0", "~")] : null;
  const operation = isRecord(item) ? item[method] : null;
  if (!isRecord(document) || !isRecord(operation)) {
    throw new ToolError("invalid_openapi", "Unable to resolve the operation in the source contract.");
  }
  const requirements = Object.hasOwn(operation, "security") ? operation.security : document.security;
  const schemes = Array.isArray(requirements) ? [...new Set(requirements.filter(isRecord).flatMap(Object.keys))].sort() : [];
  const definitions = candidate.authentication
    ? document.securityDefinitions
    : isRecord(document.components) ? document.components.securitySchemes : null;
  const authEvidence = {
    requirements,
    definitions: isRecord(definitions)
      ? Object.fromEntries(schemes.filter((name) => Object.hasOwn(definitions, name)).map((name) => [name, definitions[name]]))
      : {},
  };
  const fingerprint = digest(JSON.stringify(authEvidence, (_, value: unknown) => isRecord(value)
    ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]]))
    : value));
  return {
    source: contract.source,
    binding: { method: "GET", path: candidate.path, ...environment },
    inputs: candidate.inputSchema?.required ?? [],
    auth: { fingerprint, schemes, mappedBearer },
  };
}

function buildProposal(contract: Awaited<ReturnType<typeof readContract>>, environment: Environment, bearerMapping?: BearerMapping) {
  validateEnvironment(environment);
  const candidates = discover(contract.document, bearerMapping && new Map([[bearerMapping.operationId, bearerMapping.scheme]]));
  if (bearerMapping && !candidates.some((candidate) => candidate.operationId === bearerMapping.operationId
    && candidate.eligible && candidate.authentication?.mappedBearer === bearerMapping.scheme)) {
    throw new ToolError("invalid_auth_mapping", "Choose a standalone Authorization header scheme published for an eligible Swagger GET operation.");
  }
  return {
    schemaVersion: 1,
    source: contract.source,
    environment,
    ...(bearerMapping && { bearerMapping }),
    candidates,
  };
}

export async function createProposal(root: string, openapi: string, environment: Environment, bearerMapping?: BearerMapping) {
  return buildProposal(await readContract(root, openapi), environment, bearerMapping);
}

async function readApprovedProposal(file: string) {
  let draft: unknown;
  try {
    draft = parseJson(await readFile(file, "utf8"));
  } catch {
    throw new ToolError("invalid_proposal", "Unable to read the proposal as JSON.");
  }
  if (!isRecord(draft) || draft.schemaVersion !== 1 || !isRecord(draft.source)
    || typeof draft.source.path !== "string" || typeof draft.source.sha256 !== "string"
    || !isRecord(draft.environment) || typeof draft.environment.baseUrlEnv !== "string"
    || typeof draft.environment.bearerTokenEnv !== "string") {
    throw new ToolError("invalid_proposal", "Expected a version 1 Mivu proposal.");
  }
  const mapping = draft.bearerMapping;
  let bearerMapping: BearerMapping | undefined;
  if (mapping !== undefined) {
    if (!isRecord(mapping) || typeof mapping.operationId !== "string" || typeof mapping.scheme !== "string") {
      throw new ToolError("invalid_proposal", "Expected a bearer mapping with an operation ID and a security scheme.");
    }
    bearerMapping = { operationId: mapping.operationId, scheme: mapping.scheme };
  }
  return {
    draft,
    path: draft.source.path,
    digest: draft.source.sha256,
    environment: { baseUrlEnv: draft.environment.baseUrlEnv, bearerTokenEnv: draft.environment.bearerTokenEnv },
    bearerMapping,
  };
}

async function registerBinding(root: string, name: string, approval: ContractApproval) {
  return withRegistryLock(root, async ({ manifest }) => {
    if (Object.hasOwn(manifest.tools, name)) {
      if (isDeepStrictEqual(manifest.tools[name], approval.binding)) return { result: "unchanged" };
      throw new ToolError("binding_conflict", "The selected tool already has a different binding.");
    }
    return { result: "registered", manifest: changeApproval(manifest, name, approval) };
  });
}

export async function applyProposal(root: string, file: string, name: string) {
  const { draft, path, digest, environment, bearerMapping } = await readApprovedProposal(file);
  const contract = await readContract(root, resolve(root, path));
  if (contract.source.sha256 !== digest) {
    throw new ToolError("stale_proposal", "The OpenAPI source changed. Generate and review a fresh proposal.");
  }
  const current = buildProposal(contract, environment, bearerMapping);
  // Inspection notes are advisory and never participate in the executable binding.
  const { inspection: _inspection, ...bindingProposal } = draft;
  if (!isDeepStrictEqual(bindingProposal, current)) {
    throw new ToolError("invalid_proposal", "The proposal differs from current discovery output. Generate a fresh proposal.");
  }
  const matches = current.candidates.filter((candidate) => candidate.operationId === name);
  if (matches.length !== 1 || !matches[0].eligible) {
    const reason = matches.length === 1 ? matches[0].reason : "The selected operation is missing or ambiguous.";
    throw new ToolError("ineligible_operation", reason ?? "The selected operation is ineligible.");
  }
  const result = await registerBinding(root, name, describeApproval(contract, matches[0], environment));
  return { operationId: name, status: result };
}
