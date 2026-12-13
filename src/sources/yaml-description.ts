/**
 * The hand-written YAML description adapter, for operations a host cannot describe in OpenAPI.
 *
 *   mivu: 1
 *   operations:
 *     - operationId: getWidget        # required, unique
 *       method: GET                   # GET, HEAD, POST, PUT, PATCH or DELETE
 *       path: /widgets/{widgetId}     # path parameters become required string inputs
 *       description: Read one widget. # optional
 *       query:                        # optional
 *         - { name: verbose, type: boolean, required: false, enum: [...], description: ... }
 *       risk: high                    # writes only, optional: low, medium or high; defaults by method
 *       reviewerRequired: true        # writes only, optional
 *       body: { type: object, ... }   # writes only, optional: the JSON request body schema
 *       idempotencyKey: true          # writes only, optional: the host accepts an Idempotency-Key header
 *
 * Every operation authenticates with the requester's bearer token, as OpenAPI operations do.
 */
import { digest, type ContractApproval } from "../binding-registry";
import {
  argumentPattern, isRecord, pathParameters, queryNamePattern, routePattern, ToolError, type QueryParameter, type QueryType,
} from "../http-tool";
import {
  approvedBinding, bodySchema, invalidDescription, riskHintReason, shortText, suggestRisk, writeMethods, type Candidate, type Property, type SourceAdapter,
} from "../source-adapter";

const operationIdPattern = /^[A-Za-z][A-Za-z0-9_.-]{0,127}$/;
const methods = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]);
const queryTypes = new Set<QueryType>(["string", "integer", "number", "boolean"]);
const operationFields = new Set(["operationId", "method", "path", "description", "query", "risk", "reviewerRequired", "body", "idempotencyKey"]);
const queryFields = new Set(["name", "type", "required", "enum", "description"]);
const auth = { schemes: ["bearer"], fingerprint: digest(JSON.stringify({ source: "yaml-description", scheme: "bearer" })) };

function unknownField(value: Record<string, unknown>, allowed: Set<string>, where: string) {
  const extra = Object.keys(value).find((key) => !allowed.has(key));
  if (extra) invalidDescription(`Unknown field "${extra}" in ${where}.`);
}

function readQuery(value: unknown, where: string): QueryParameter & { property: Property } {
  if (!isRecord(value)) invalidDescription(`Expected a query parameter object in ${where}.`);
  unknownField(value, queryFields, where);
  const { name, type, required = false, enum: values } = value;
  if (typeof name !== "string" || !queryNamePattern.test(name)) invalidDescription(`Invalid query parameter name in ${where}.`);
  if (!queryTypes.has(type as QueryType)) invalidDescription(`Query parameter type must be string, integer, number or boolean in ${where}.`);
  if (typeof required !== "boolean") invalidDescription(`Query parameter "required" must be true or false in ${where}.`);
  if (values !== undefined && (!Array.isArray(values) || !values.length || values.length > 50
    || values.some((item) => !["string", "number", "boolean"].includes(typeof item)))) {
    invalidDescription(`Query parameter enum must list 1 to 50 scalar values in ${where}.`);
  }
  const description = shortText(value.description);
  return {
    name, type: type as QueryType, required,
    property: { type: type as QueryType, ...(values ? { enum: values as Property["enum"] } : {}), ...(description ? { description } : {}) },
  };
}

function discover(document: unknown): Candidate[] {
  if (!isRecord(document) || document.mivu !== 1 || !Array.isArray(document.operations)) {
    invalidDescription("Expected a version 1 Mivu YAML description: `mivu: 1` and a list of `operations`.");
  }
  unknownField(document, new Set(["mivu", "operations"]), "the description");
  const candidates = document.operations.map((operation: unknown, index: number): Candidate => {
    const where = `operations[${index}]`;
    if (!isRecord(operation)) invalidDescription(`Expected an operation object in ${where}.`);
    unknownField(operation, operationFields, where);
    const { operationId, method, path } = operation;
    if (typeof operationId !== "string" || !operationIdPattern.test(operationId)) invalidDescription(`Invalid operationId in ${where}.`);
    if (typeof method !== "string" || !methods.has(method.toUpperCase())) invalidDescription(`Unsupported method in ${where}.`);
    if (typeof path !== "string") invalidDescription(`Expected a path in ${where}.`);
    if (operation.query !== undefined && !Array.isArray(operation.query)) invalidDescription(`Expected a list of query parameters in ${where}.`);
    const verb = method.toUpperCase();
    const routable = routePattern.test(path);
    const required = routable ? pathParameters(path) : [];
    const query = ((operation.query ?? []) as unknown[]).map((entry, position) => readQuery(entry, `${where}.query[${position}]`));
    const clash = new Set(query.map((entry) => entry.name)).size !== query.length || query.some((entry) => required.includes(entry.name));
    const description = shortText(operation.description);
    const write = writeMethods.includes(verb);
    const risk = write ? suggestRisk(verb, operation.risk) : null;
    const body = write && operation.body !== undefined ? bodySchema(operation.body, () => undefined) : null;
    if (!write && (operation.risk !== undefined || operation.reviewerRequired !== undefined || operation.body !== undefined
      || operation.idempotencyKey !== undefined)) {
      invalidDescription(`Only write operations take risk, reviewerRequired or body in ${where}.`);
    }
    if (operation.idempotencyKey !== undefined && typeof operation.idempotencyKey !== "boolean") {
      invalidDescription(`"idempotencyKey" must be true or false in ${where}.`);
    }
    if (operation.reviewerRequired !== undefined && typeof operation.reviewerRequired !== "boolean") {
      invalidDescription(`"reviewerRequired" must be true or false in ${where}.`);
    }
    let reason: string | null = null;
    if (!write && verb !== "GET") reason = "Only GET, POST, PUT, PATCH and DELETE operations can be registered.";
    else if (write && !risk) reason = riskHintReason;
    else if (write && operation.body !== undefined && !body) reason = "Unsupported request body schema.";
    else if (!routable) reason = "Unsupported path. Use a static path with {name} path parameters.";
    else if (clash) reason = "Query parameter names must be unique and differ from path parameters.";
    return {
      operationId,
      method: verb,
      path,
      effect: write ? "write" : "read",
      evidence: `#/operations/${index}`,
      inputSchema: routable && !clash ? {
        type: "object",
        properties: Object.fromEntries([
          ...required.map((name): [string, Property] => [name, { type: "string", pattern: argumentPattern.source }]),
          ...query.map((entry): [string, Property] => [entry.name, entry.property]),
        ]),
        required: [...required, ...query.filter((entry) => entry.required).map((entry) => entry.name)],
        additionalProperties: false,
      } : null,
      ...(query.length ? { query: query.map(({ property: _property, ...entry }) => entry) } : {}),
      ...(description ? { description } : {}),
      eligible: reason === null,
      reason,
      ...(write ? {
        ...(risk ? { risk } : {}),
        ...(operation.reviewerRequired === true ? { reviewerRequired: true } : {}),
        ...(operation.idempotencyKey === true ? { idempotencyKey: true as const } : {}),
        body,
      } : {}),
    };
  });
  const counts = new Map<string, number>();
  for (const { operationId } of candidates) counts.set(operationId!, (counts.get(operationId!) ?? 0) + 1);
  for (const candidate of candidates) {
    if (counts.get(candidate.operationId!)! > 1) {
      candidate.eligible = false;
      candidate.reason = "Duplicate operationId.";
    }
  }
  return candidates;
}

export const yamlDescriptionAdapter: SourceAdapter = {
  kind: "yaml-description",
  parse(content) {
    try {
      return Bun.YAML.parse(content.replace(/^﻿/, ""));
    } catch {
      throw new ToolError("invalid_description", "Unable to read the description as YAML.");
    }
  },
  discover,
  describeApproval(contract, candidate, environment): ContractApproval {
    if (candidate.method !== "GET" && candidate.effect !== "write") {
      throw new ToolError("ineligible_operation", "Only GET, POST, PUT, PATCH and DELETE operations can be registered.");
    }
    return {
      source: contract.source,
      ...approvedBinding(candidate, environment),
      auth: { ...auth, mappedBearer: null },
    };
  },
};
