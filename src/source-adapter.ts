/**
 * The source adapter seam. Every way Mivu learns about a host's operations (an OpenAPI or Swagger file, a hand-written
 * YAML description, later an Odoo-like RPC host) sits behind `SourceAdapter`. The rest of Mivu, meaning `mivu init`,
 * contract sync, the binding registry and `mivu tool call`, sees only the `Candidate` operations an adapter proposes and the
 * `ContractApproval` it describes for an approved one. It never looks inside the source document.
 *
 * Writes: a write candidate (POST, PUT, PATCH, DELETE) carries a suggested `risk`, an optional `reviewerRequired` flag
 * and its JSON request `body` schema (null when it takes none). Approved writes are recorded in the registry's `writes`
 * section, never in `tools`, so they cannot be called as model tools; pending actions send them.
 */
import type { Binding, ContractApproval, WriteApproval } from "./binding-registry";
import { isRecord, ToolError, type QueryParameter, type QueryType } from "./http-tool";
import { openApiAdapter } from "./sources/openapi";
import { yamlDescriptionAdapter } from "./sources/yaml-description";

export type Environment = { baseUrlEnv: string; bearerTokenEnv: string };
export type SwaggerAuthentication = { alternatives: string[][]; bearerChoices: string[]; mappedBearer?: string };
export type Property = { type: QueryType; pattern?: string; enum?: (string | number | boolean)[]; description?: string };
export type InputSchema = {
  type: "object";
  properties: Record<string, Property>;
  required: string[];
  additionalProperties: false;
};

export type RiskLevel = "low" | "medium" | "high";
export const riskLevels: readonly RiskLevel[] = ["low", "medium", "high"];
export type WriteMethod = "POST" | "PUT" | "PATCH" | "DELETE";
export const writeMethods: readonly string[] = ["POST", "PUT", "PATCH", "DELETE"];
/** The suggested risk: the method default (DELETE high, others medium) or the source's hint. */
export type Risk = { level: RiskLevel; source: "method" | "x-mivu-risk" };
/** A self-contained JSON Schema for a request body: no $ref, only the keywords `bodySchema` keeps. */
export type JsonSchema = { [key: string]: unknown };

/** One operation an adapter proposes for review. Only an eligible candidate can be approved. */
export type Candidate = {
  operationId: string | null;
  /** Upper-case HTTP method. */
  method: string;
  path: string;
  effect: "read" | "write";
  /** Where the operation is in the source document, as a JSON pointer. */
  evidence: string;
  inputSchema: InputSchema | null;
  query?: QueryParameter[];
  description?: string;
  eligible: boolean;
  /** Why the candidate is ineligible, or null when it is eligible. */
  reason: string | null;
  authentication?: SwaggerAuthentication;
  /** Writes only: the suggested risk level. */
  risk?: Risk;
  /** Writes only: the source asks that a workspace reviewer approve every action. */
  reviewerRequired?: boolean;
  /** Writes only: the JSON request body schema, or null when the operation takes no body. */
  body?: JsonSchema | null;
  /** Writes only: the operation accepts an Idempotency-Key header. */
  idempotencyKey?: true;
};

/** A source file read from inside the project root, with the adapter that understands it. */
export type SourceContract = {
  adapter: SourceAdapter;
  document: unknown;
  source: { path: string; sha256: string };
};

export interface SourceAdapter {
  readonly kind: "openapi" | "yaml-description";
  /** Parses the file's text. Throws a ToolError naming the source format when it is unreadable. */
  parse(content: string): unknown;
  /**
   * Proposes every operation in the document, eligible or not, in document order. Must be deterministic: proposals are
   * re-run at approval time and compared with what the reviewer saw. `mappings` confirms bearer schemes by operation ID.
   */
  discover(document: unknown, mappings?: ReadonlyMap<string, string>): Candidate[];
  /** Describes the binding and auth evidence recorded when the reviewer approves an eligible candidate. */
  describeApproval(contract: SourceContract, candidate: Candidate, environment: Environment, mappedBearer?: string | null): ContractApproval;
}

/** Chooses the adapter by file extension: .yaml and .yml are YAML descriptions, everything else is OpenAPI JSON. */
export function adapterFor(path: string): SourceAdapter {
  return /\.ya?ml$/i.test(path) ? yamlDescriptionAdapter : openApiAdapter;
}

export function shortText(value: unknown) {
  if (typeof value !== "string") return undefined;
  const text = value.replace(/\s+/g, " ").trim();
  return text ? text.slice(0, 300) : undefined;
}

export function invalidDescription(message: string): never {
  throw new ToolError("invalid_description", message);
}

export const formBodyReason = "Multipart and form bodies are not supported. Use a JSON request body.";
export const riskHintReason = "x-mivu-risk must be low, medium or high.";

/** The method's default risk, or the hint when it is a known level. Returns null for an unknown hint. */
export function suggestRisk(method: string, hint: unknown): Risk | null {
  if (hint === undefined) return { level: method === "DELETE" ? "high" : "medium", source: "method" };
  return riskLevels.includes(hint as RiskLevel) ? { level: hint as RiskLevel, source: "x-mivu-risk" } : null;
}

const schemaTypes = new Set(["object", "array", "string", "integer", "number", "boolean", "null"]);
const copiedKeywords = ["format", "pattern", "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "minLength",
  "maxLength", "minItems", "maxItems", "uniqueItems", "const"];
const ignoredKeywords = new Set(["title", "example", "examples", "default", "readOnly", "writeOnly", "deprecated",
  "xml", "externalDocs", "discriminator", "$schema", "$id"]);

/**
 * Builds a self-contained JSON Schema for a request body. `resolve` turns a `$ref` into its target, or undefined when it
 * cannot. Nested objects and arrays are kept. Returns null for anything Mivu cannot check before approval: unresolved
 * or cyclic references, composition keywords (allOf, oneOf, anyOf, not), or unknown keywords.
 */
export function bodySchema(schema: unknown, resolve: (ref: string) => unknown, seen: readonly string[] = []): JsonSchema | null {
  if (!isRecord(schema)) return null;
  if (Object.hasOwn(schema, "$ref")) {
    const ref = schema.$ref;
    if (typeof ref !== "string" || seen.includes(ref)) return null;
    return bodySchema(resolve(ref), resolve, [...seen, ref]);
  }
  const result: JsonSchema = {};
  for (const key of Object.keys(schema)) {
    if (key.startsWith("x-") || ignoredKeywords.has(key)) continue;
    if (!["type", "nullable", "properties", "required", "items", "additionalProperties", "enum", "description",
      ...copiedKeywords].includes(key)) return null;
  }
  let type = schema.type;
  if (type !== undefined) {
    const types = Array.isArray(type) ? type : [type];
    if (!types.length || types.some((item) => typeof item !== "string" || !schemaTypes.has(item))) return null;
    if (schema.nullable === true && !types.includes("null")) type = [...types, "null"];
    result.type = type;
  }
  if (schema.properties !== undefined) {
    if (!isRecord(schema.properties)) return null;
    const properties: Record<string, JsonSchema> = {};
    for (const [name, value] of Object.entries(schema.properties)) {
      const property = bodySchema(value, resolve, seen);
      if (!property) return null;
      properties[name] = property;
    }
    result.properties = properties;
  }
  if (schema.required !== undefined) {
    if (!Array.isArray(schema.required) || schema.required.some((name) => typeof name !== "string")) return null;
    if (schema.required.length) result.required = schema.required;
  }
  if (schema.items !== undefined) {
    const items = bodySchema(schema.items, resolve, seen);
    if (!items) return null;
    result.items = items;
  }
  if (schema.additionalProperties !== undefined) {
    if (typeof schema.additionalProperties === "boolean") result.additionalProperties = schema.additionalProperties;
    else {
      const extra = bodySchema(schema.additionalProperties, resolve, seen);
      if (!extra) return null;
      result.additionalProperties = extra;
    }
  }
  if (schema.enum !== undefined) {
    if (!Array.isArray(schema.enum) || !schema.enum.length) return null;
    result.enum = schema.enum;
  }
  const description = shortText(schema.description);
  if (description) result.description = description;
  for (const key of copiedKeywords) if (schema[key] !== undefined) result[key] = schema[key];
  return result;
}

/** Resolves a local JSON pointer such as #/components/schemas/Label inside `document`. */
export function localReference(document: unknown, ref: string): unknown {
  if (!ref.startsWith("#/")) return undefined;
  let node: unknown = document;
  for (const token of ref.slice(2).split("/")) {
    const key = token.replaceAll("~1", "/").replaceAll("~0", "~");
    if (!isRecord(node) || !Object.hasOwn(node, key)) return undefined;
    node = node[key];
  }
  return node;
}

/**
 * The binding, inputs and write record for an approved candidate. A write's approved risk starts as the suggestion; the
 * reviewer's own choices are applied by `mivu init` (see `applyReview` in init.ts).
 */
export function approvedBinding(candidate: Candidate, environment: Environment): Pick<ContractApproval, "binding" | "inputs" | "write"> {
  const binding: Binding = {
    method: candidate.method as Binding["method"], path: candidate.path, ...environment,
    ...(candidate.query?.length ? { query: candidate.query } : {}),
    ...(candidate.description ? { description: candidate.description } : {}),
  };
  const inputs = Object.keys(candidate.inputSchema?.properties ?? {});
  if (candidate.effect !== "write" || !candidate.risk) return { binding, inputs };
  const reviewerRequired = candidate.reviewerRequired === true;
  const write: WriteApproval = {
    suggestedRisk: candidate.risk.level, riskSource: candidate.risk.source, risk: candidate.risk.level, reviewerRequired,
  };
  return {
    binding: { ...binding, ...(candidate.body ? { body: candidate.body } : {}),
      ...(candidate.idempotencyKey ? { idempotencyKey: true as const } : {}), risk: write.risk, reviewerRequired },
    inputs,
    write,
  };
}
