import { readFile, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { environmentName, isRecord, ToolError } from "./http-tool";
import {
  changeApproval, digest, installedBinding, withRegistryLock, type ContractApproval, type WriteReview,
} from "./binding-registry";
import { adapterFor, type Candidate, type Environment, type SourceContract } from "./source-adapter";
import { parseJson } from "./sources/openapi";

export { parseJson };
export type { Candidate, Environment };
export type BearerMapping = { operationId: string; scheme: string };
export type { WriteReview };

/** Applies the reviewer's own choices to a write approval: a risk level and "reviewer required". Recorded in `write.review`. */
export function applyReview(approval: ContractApproval, review: WriteReview = {}): ContractApproval {
  if (!approval.write) {
    if (Object.keys(review).length) throw new ToolError("invalid_review", "Only write operations take a risk level or reviewer requirement.");
    return approval;
  }
  if (!Object.keys(review).length) return approval;
  if (review.risk !== undefined && !review.by) throw new ToolError("invalid_review", "A risk change must name the reviewer who made it.");
  const recorded: WriteReview = review.risk !== undefined
    ? { from: review.from ?? approval.write.risk, risk: review.risk, ...(review.reviewerRequired ? { reviewerRequired: true } : {}), by: review.by }
    : { ...review };
  const risk = review.risk ?? approval.write.risk;
  const reviewerRequired = approval.write.reviewerRequired || review.reviewerRequired === true;
  return {
    ...approval,
    binding: { ...approval.binding, risk, reviewerRequired },
    write: { ...approval.write, risk, reviewerRequired, review: recorded },
  };
}

/** Proposes the contract's operations through its source adapter. */
export function discover(contract: SourceContract, mappings: ReadonlyMap<string, string> = new Map()): Candidate[] {
  return contract.adapter.discover(contract.document, mappings);
}

/** Describes an approved candidate through its source adapter. */
export function describeApproval(contract: SourceContract, candidate: Candidate, environment: Environment,
  mappedBearer = candidate.authentication?.mappedBearer ?? null): ContractApproval {
  return contract.adapter.describeApproval(contract, candidate, environment, mappedBearer);
}

export function validateEnvironment(environment: Environment) {
  if (!environmentName.test(environment.baseUrlEnv) || !environmentName.test(environment.bearerTokenEnv)) {
    throw new ToolError("invalid_configuration", "Host and credential references must be environment variable names.");
  }
}

export async function readContract(root: string, openapi: string): Promise<SourceContract> {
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
  const adapter = adapterFor(file);
  let content: Buffer;
  try {
    content = await readFile(file);
  } catch {
    throw new ToolError("invalid_openapi", "Unable to read the OpenAPI file as JSON.");
  }
  return {
    adapter,
    document: adapter.parse(content.toString("utf8")),
    source: { path: path.split(sep).join("/"), sha256: digest(content) },
  };
}

export function mappingTable(mappings: readonly BearerMapping[]) {
  const table = new Map<string, string>();
  for (const { operationId, scheme } of mappings) {
    if (table.has(operationId)) throw new ToolError("invalid_auth_mapping", "Map each operation at most once.");
    table.set(operationId, scheme);
  }
  return table;
}

export function checkMappings(candidates: Candidate[], mappings: readonly BearerMapping[]) {
  for (const mapping of mappings) {
    if (!candidates.some((candidate) => candidate.operationId === mapping.operationId
      && candidate.eligible && candidate.authentication?.mappedBearer === mapping.scheme)) {
      throw new ToolError("invalid_auth_mapping",
        "Choose a standalone Authorization header scheme published for an eligible Swagger operation (" + mapping.operationId + ").");
    }
  }
}

export function readMappings(value: unknown, error: () => ToolError): BearerMapping[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.length) throw error();
  return value.map((mapping) => {
    if (!isRecord(mapping) || typeof mapping.operationId !== "string" || typeof mapping.scheme !== "string") throw error();
    return { operationId: mapping.operationId, scheme: mapping.scheme };
  });
}

function buildProposal(contract: SourceContract, environment: Environment, bearerMappings: readonly BearerMapping[] = []) {
  validateEnvironment(environment);
  const candidates = discover(contract, mappingTable(bearerMappings));
  checkMappings(candidates, bearerMappings);
  return {
    schemaVersion: 1,
    source: contract.source,
    environment,
    ...(bearerMappings.length ? { bearerMappings: [...bearerMappings] } : {}),
    candidates,
  };
}

export async function createProposal(root: string, openapi: string, environment: Environment, bearerMappings: readonly BearerMapping[] = []) {
  return buildProposal(await readContract(root, openapi), environment, bearerMappings);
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
  const bearerMappings = readMappings(draft.bearerMappings,
    () => new ToolError("invalid_proposal", "Expected bearer mappings with an operation ID and a security scheme."));
  return {
    draft,
    path: draft.source.path,
    digest: draft.source.sha256,
    environment: { baseUrlEnv: draft.environment.baseUrlEnv, bearerTokenEnv: draft.environment.bearerTokenEnv },
    bearerMappings,
  };
}

async function registerBinding(root: string, name: string, approval: ContractApproval) {
  return withRegistryLock(root, async ({ manifest }) => {
    const installed = installedBinding(manifest, name);
    if (installed !== undefined) {
      if (isDeepStrictEqual(installed, approval.binding)) return { result: "unchanged" };
      throw new ToolError("binding_conflict", "The selected tool already has a different binding.");
    }
    return { result: "registered", manifest: changeApproval(manifest, name, approval) };
  });
}

export async function applyProposal(root: string, file: string, name: string, review: WriteReview = {}) {
  const { draft, path, digest, environment, bearerMappings } = await readApprovedProposal(file);
  const contract = await readContract(root, resolve(root, path));
  if (contract.source.sha256 !== digest) {
    throw new ToolError("stale_proposal", "The OpenAPI source changed. Generate and review a fresh proposal.");
  }
  const current = buildProposal(contract, environment, bearerMappings);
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
  const result = await registerBinding(root, name, applyReview(describeApproval(contract, matches[0], environment), review));
  return { operationId: name, status: result };
}
