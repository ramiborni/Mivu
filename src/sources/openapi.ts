/**
 * The OpenAPI 3.0/3.1 and Swagger 2.0 source adapter. GET operations behave as in v0.1. POST, PUT, PATCH and DELETE are
 * proposed as writes with a risk level (method default or `x-mivu-risk`), `x-mivu-reviewer-required`, and a JSON body.
 */
import {
  argumentPattern, isRecord, pathParameters, queryNamePattern, routePattern, ToolError,
  type QueryParameter, type QueryType,
} from "../http-tool";
import { digest, type ContractApproval } from "../binding-registry";
import {
  approvedBinding, bodySchema, formBodyReason, localReference, riskHintReason, shortText, suggestRisk, type JsonSchema, type Candidate, type Environment, type InputSchema, type Property, type SourceAdapter, type SourceContract,
  type SwaggerAuthentication,
} from "../source-adapter";

const methods = ["get", "head", "options", "trace", "post", "put", "patch", "delete"] as const;
const operationIdPattern = /^[A-Za-z][A-Za-z0-9_.-]{0,127}$/;
const swaggerBasePathPattern = /^(?:\/[A-Za-z0-9_-]+)+$/;
const swaggerPathParameterFields = new Set(["name", "in", "description", "required", "type", "format", "pattern"]);
/** An integer path parameter (an issue number, say) is offered as a path segment like a string one. */
const pathTypes = new Set(["string", "integer"]);
const integerFormats = new Set([undefined, "int32", "int64"]);
const queryTypes = new Set<QueryType>(["string", "integer", "number", "boolean"]);
const swaggerQueryFields = new Set(["name", "in", "description", "required", "type", "format", "default", "enum",
  "minimum", "maximum", "maxLength", "minLength"]);
const schemaQueryFields = new Set(["type", "format", "default", "enum", "minimum", "maximum", "maxLength", "minLength",
  "title", "description"]);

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

/** Reads a query parameter. Returns null when its type is unsupported. */
function readQuery(parameter: Record<string, unknown>, swagger: boolean): (QueryParameter & { property: Property }) | null {
  const name = parameter.name as string;
  const definition = swagger ? parameter : parameter.schema;
  if (!isRecord(definition)) return null;
  const allowed = swagger ? swaggerQueryFields : schemaQueryFields;
  if (Object.keys(definition).some((key) => !allowed.has(key) && !key.startsWith("x-"))) return null;
  if (!swagger && ((parameter.style !== undefined && parameter.style !== "form") || parameter.allowReserved === true)) return null;
  const type = definition.type as QueryType;
  if (!queryTypes.has(type)) return null;
  const values = definition.enum;
  if (values !== undefined && (!Array.isArray(values) || !values.length || values.length > 50
    || values.some((item) => !["string", "number", "boolean"].includes(typeof item)))) return null;
  const description = shortText(parameter.description ?? definition.description);
  return {
    name, type, required: parameter.required === true,
    property: { type, ...(values ? { enum: values as Property["enum"] } : {}), ...(description ? { description } : {}) },
  };
}

function isIdempotencyHeader(parameter: Record<string, unknown>) {
  return parameter.in === "header" && typeof parameter.name === "string" && parameter.name.toLowerCase() === "idempotency-key";
}

/** A write declares Idempotency-Key support with a header parameter of that name, or with `x-mivu-idempotency: true`. */
function declaresIdempotencyKey(item: Record<string, unknown>, operation: Record<string, unknown>, document: Record<string, unknown>, swagger: boolean) {
  if (operation["x-mivu-idempotency"] === true) return true;
  return [item.parameters, operation.parameters].some((list) => Array.isArray(list)
    && list.some((entry) => { const parameter = resolveParameter(entry, document, swagger); return isRecord(parameter) && isIdempotencyHeader(parameter); }));
}

function readInputs(
  path: string,
  item: Record<string, unknown>,
  operation: Record<string, unknown>,
  document: Record<string, unknown>,
  swagger: boolean,
  write = false,
): { schema: InputSchema; query: QueryParameter[] } | null {
  if (!routePattern.test(path)) return null;
  const required = pathParameters(path);
  // Operation-level parameters override path-item parameters with the same name and location.
  const parameters = new Map<string, Record<string, unknown>>();
  for (const list of [item.parameters, operation.parameters]) {
    if (list === undefined) continue;
    if (!Array.isArray(list)) return null;
    const seen = new Set<string>();
    for (const entry of list) {
      const parameter = resolveParameter(entry, document, swagger);
      if (!isRecord(parameter) || typeof parameter.name !== "string" || typeof parameter.in !== "string") return null;
      const key = parameter.in + ":" + parameter.name;
      if (seen.has(key)) return null;
      seen.add(key);
      parameters.set(key, parameter);
    }
  }
  const query: QueryParameter[] = [];
  const queryProperties: [string, Property][] = [];
  for (const parameter of parameters.values()) {
    const name = parameter.name as string;
    if (parameter.in === "path") {
      if (!required.includes(name)) return null;
      continue;
    }
    if (parameter.in === "query") {
      const accepted = queryNamePattern.test(name) && !required.includes(name) ? readQuery(parameter, swagger) : null;
      if (accepted) {
        const { property, ...entry } = accepted;
        query.push(entry);
        queryProperties.push([name, property]);
        continue;
      }
    }
    // A write's body and form parameters are read by readBody.
    if (write && (parameter.in === "body" || parameter.in === "formData")) continue;
    // A write's Idempotency-Key header is filled in by Mivu (see declaresIdempotencyKey).
    if (write && isIdempotencyHeader(parameter)) continue;
    // Optional inputs Mivu cannot express are left out of the tool. A required one makes the operation ineligible.
    if (parameter.required === true || parameter.in === "body" || parameter.in === "formData") return null;
  }
  for (const name of required) {
    const parameter = parameters.get("path:" + name);
    if (parameter?.required !== true) return null;
    if (swagger) {
      if (!pathTypes.has(parameter.type as string) || (parameter.type === "string" && parameter.format !== undefined)
        || (parameter.type === "integer" && !integerFormats.has(parameter.format as string | undefined)) || (parameter.pattern !== undefined && parameter.pattern !== argumentPattern.source)
        || Object.keys(parameter).some((key) => !swaggerPathParameterFields.has(key) && !key.startsWith("x-"))) return null;
      continue;
    }
    const schema = parameter?.schema;
    if (!isRecord(schema) || !pathTypes.has(schema.type as string)
      || (schema.type === "integer" ? !integerFormats.has(schema.format as string | undefined) : schema.format !== undefined)
      || (schema.pattern !== undefined && schema.pattern !== argumentPattern.source)
      || Object.keys(schema).some((key) => !["type", "format", "pattern", "title", "description"].includes(key))
      || (parameter.style !== undefined && parameter.style !== "simple")
      || (parameter.explode !== undefined && parameter.explode !== false)) return null;
  }
  return {
    schema: {
      type: "object",
      properties: Object.fromEntries([
        ...required.map((name): [string, Property] => [name, { type: "string", pattern: argumentPattern.source }]),
        ...queryProperties,
      ]),
      required: [...required, ...query.filter((entry) => entry.required).map((entry) => entry.name)],
      additionalProperties: false,
    },
    query,
  };
}

const jsonMedia = /^application\/(?:[\w.-]+\+)?json$/i;
const formMedia = /^(?:multipart\/|application\/x-www-form-urlencoded)/i;
const unsupportedBody = "Unsupported request body schema. Use JSON objects, arrays and scalars without $ref cycles or allOf, oneOf, anyOf or not.";

/** Reads a write's JSON request body. Returns its schema (null for no body) or why it cannot be registered. */
function readBody(
  item: Record<string, unknown>,
  operation: Record<string, unknown>,
  document: Record<string, unknown>,
  swagger: boolean,
): { body: JsonSchema | null } | { reason: string } {
  const resolve = (ref: string) => localReference(document, ref);
  if (swagger) {
    const parameters = [item.parameters, operation.parameters].flatMap((list) => Array.isArray(list) ? list : [])
      .map((entry) => resolveParameter(entry, document, true)).filter(isRecord);
    if (parameters.some((parameter) => parameter.in === "formData")) return { reason: formBodyReason };
    const consumes = Object.hasOwn(operation, "consumes") ? operation.consumes : document.consumes;
    const bodies = parameters.filter((parameter) => parameter.in === "body");
    if (!bodies.length) return { body: null };
    if (Array.isArray(consumes) && !consumes.some((media) => typeof media === "string" && jsonMedia.test(media.split(";")[0].trim()))) {
      return { reason: consumes.some((media) => typeof media === "string" && formMedia.test(media)) ? formBodyReason : "Request bodies must be application/json." };
    }
    const body = bodies.length === 1 ? bodySchema(bodies[0].schema, resolve) : null;
    return body ? { body } : { reason: unsupportedBody };
  }
  if (!Object.hasOwn(operation, "requestBody")) return { body: null };
  let requestBody = operation.requestBody;
  if (isRecord(requestBody) && typeof requestBody.$ref === "string") {
    requestBody = requestBody.$ref.startsWith("#/components/requestBodies/") ? resolve(requestBody.$ref) : undefined;
  }
  if (!isRecord(requestBody) || !isRecord(requestBody.content)) return { reason: unsupportedBody };
  const media = Object.keys(requestBody.content);
  const json = media.find((type) => jsonMedia.test(type.split(";")[0].trim()));
  if (!json) return { reason: media.some((type) => formMedia.test(type)) ? formBodyReason : "Request bodies must be application/json." };
  const content = requestBody.content[json];
  const body = isRecord(content) ? bodySchema(content.schema, resolve) : null;
  return body ? { body } : { reason: unsupportedBody };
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

function discover(document: unknown, mappings: ReadonlyMap<string, string> = new Map()): Candidate[] {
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
      const write = ["post", "put", "patch", "delete"].includes(method);
      const inputs = sourcePath.startsWith("/") ? readInputs(path, item, operation, document, swagger, write) : null;
      const body = write ? readBody(item, operation, document, swagger) : null;
      const risk = write ? suggestRisk(method.toUpperCase(), operation["x-mivu-risk"]) : null;
      const inputSchema = inputs?.schema ?? null;
      const description = shortText(operation.summary) ?? shortText(operation.description);
      const authentication = swagger ? swaggerAuthentication(operation, document) : undefined;
      const mapped = operationId ? mappings.get(operationId) : undefined;
      let reason: string | null = null;
      if (!operationId) reason = "Missing or invalid operationId.";
      else if (!write && method !== "get") reason = "Only GET, POST, PUT, PATCH and DELETE operations can be registered.";
      else if (!inputSchema || (!write && Object.hasOwn(operation, "requestBody"))) reason = swagger
        ? "Unsupported or unresolved inputs. Use string or integer path parameters and simple query parameters."
        : "Unsupported or unresolved input metadata.";
      else if (body && "reason" in body) reason = body.reason;
      else if (write && !risk) reason = riskHintReason;
      else if (write && operation["x-mivu-reviewer-required"] !== undefined && typeof operation["x-mivu-reviewer-required"] !== "boolean") {
        reason = "x-mivu-reviewer-required must be true or false.";
      } else if (authentication) {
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
        effect: write ? "write" : "read",
        evidence: "#/paths/" + jsonPointer(sourcePath) + "/" + method,
        inputSchema,
        ...(inputs?.query.length ? { query: inputs.query } : {}),
        ...(description ? { description } : {}),
        eligible: reason === null,
        reason,
        ...(authentication && { authentication }),
        ...(write ? {
          ...(risk ? { risk } : {}),
          ...(operation["x-mivu-reviewer-required"] === true ? { reviewerRequired: true } : {}),
          body: body && "body" in body ? body.body : null,
          ...(declaresIdempotencyKey(item, operation, document, swagger) ? { idempotencyKey: true as const } : {}),
        } : {}),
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
function describeApproval(
  contract: SourceContract,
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
    ...approvedBinding(candidate, environment),
    auth: { fingerprint, schemes, mappedBearer },
  };
}

export const openApiAdapter: SourceAdapter = {
  kind: "openapi",
  parse(content) {
    try {
      return parseJson(content);
    } catch {
      throw new ToolError("invalid_openapi", "Unable to read the OpenAPI file as JSON.");
    }
  },
  discover,
  describeApproval,
};
