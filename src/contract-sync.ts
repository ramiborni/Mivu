import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { changeApproval, readRegistry, withRegistryLock, type ContractApproval } from "./binding-registry";
import { isRecord, ToolError } from "./http-tool";
import {
  describeApproval, discover, parseJson, readContract, validateEnvironment,
  type BearerMapping, type Candidate, type Environment,
} from "./init";

export type SyncAction = "add" | "update" | "remove" | "adopt";
type Registry = Awaited<ReturnType<typeof readRegistry>>;
type Contract = Awaited<ReturnType<typeof readContract>>;
type Difference = "route" | "inputs" | "auth";
type Change = {
  operationId: string;
  status: SyncAction | "unchanged" | "blocked" | "unmanaged";
  differences: Difference[];
  previous: ContractApproval | null;
  next: Candidate | null;
  reason?: string;
};

function matchingChanges(previous: ContractApproval, after: ContractApproval): Difference[] {
  const changes: Difference[] = [];
  if (previous.binding.path !== after.binding.path) changes.push("route");
  if (!isDeepStrictEqual(previous.inputs, after.inputs)) changes.push("inputs");
  if (!isDeepStrictEqual(previous.auth, after.auth)) changes.push("auth");
  return changes;
}

function keepEnvironment(previous: ContractApproval | null, defaults: Environment): Environment {
  if (!previous) return defaults;
  const { baseUrlEnv, bearerTokenEnv } = previous.binding;
  return { baseUrlEnv, bearerTokenEnv };
}

function buildPreview(contract: Contract, registry: Registry, environment: Environment, bearerMapping?: BearerMapping) {
  validateEnvironment(environment);
  const { tools, contractSync } = registry.manifest;
  const localApprovals = new Map(Object.entries(contractSync?.approvals ?? {})
    .filter(([, approval]) => approval.source.path === contract.source.path));
  const base = discover(contract.document);
  const mappings = new Map<string, string>();
  const needsMapping = new Set<string>();
  for (const candidate of base) {
    if (!candidate.operationId || !candidate.authentication) continue;
    const approval = localApprovals.get(candidate.operationId);
    const mapped = approval?.auth.mappedBearer;
    if (!approval || !mapped) continue;
    const current = describeApproval(contract, candidate, environment, mapped);
    if (current.auth.fingerprint === approval.auth.fingerprint && candidate.authentication.bearerChoices.includes(mapped)) {
      mappings.set(candidate.operationId, mapped);
    } else {
      needsMapping.add(candidate.operationId);
    }
  }
  if (bearerMapping) {
    mappings.set(bearerMapping.operationId, bearerMapping.scheme);
    needsMapping.delete(bearerMapping.operationId);
  }
  const candidates = mappings.size ? discover(contract.document, mappings) : base;
  if (bearerMapping && !candidates.some((candidate) => candidate.operationId === bearerMapping.operationId
    && candidate.eligible && candidate.authentication?.mappedBearer === bearerMapping.scheme)) {
    throw new ToolError("invalid_auth_mapping", "Choose a standalone Authorization header scheme published for an eligible Swagger GET operation.");
  }
  const proposed = new Map<string, Candidate>();
  for (const candidate of candidates) {
    if (candidate.operationId) proposed.set(candidate.operationId, candidate);
  }
  const names = new Set([...proposed.keys(), ...localApprovals.keys()]);
  const changes: Change[] = [];
  let omitted = 0;
  for (const operationId of names) {
    const previous = localApprovals.get(operationId) ?? null;
    const next = proposed.get(operationId) ?? null;
    const summary = { operationId, previous, next, differences: [] as Difference[] };
    const installed = Object.hasOwn(tools, operationId);
    const approval = next && (previous || next.eligible)
      ? describeApproval(contract, next, keepEnvironment(previous, environment))
      : null;

    if (previous && (!installed || !isDeepStrictEqual(previous.binding, tools[operationId]))) {
      changes.push({ ...summary, status: "unmanaged", reason: "The installed binding differs from its recorded approval." });
    } else if (installed && !previous) {
      const trackedElsewhere = Object.hasOwn(contractSync?.approvals ?? {}, operationId);
      const adoptable = !trackedElsewhere && next?.eligible && approval && isDeepStrictEqual(tools[operationId], approval.binding);
      changes.push(adoptable
        ? { ...summary, status: "adopt" }
        : { ...summary, status: "unmanaged", reason: "The installed binding is not tracked by this contract." });
    } else if (!next) {
      changes.push({ ...summary, status: "remove" });
    } else if (!next.eligible && !previous) {
      omitted += 1;
    } else if (!next.eligible) {
      const reason = needsMapping.has(operationId) && next.authentication?.bearerChoices.length
        ? "Published authentication changed. Confirm the current scheme with --map-bearer before applying."
        : next.reason ?? "The operation is ineligible.";
      changes.push({
        ...summary, status: "blocked", reason,
        differences: previous && approval ? matchingChanges(previous, approval) : [],
      });
    } else if (!previous) {
      changes.push({ ...summary, status: "add" });
    } else {
      const differences = matchingChanges(previous, approval!);
      changes.push({ ...summary, status: differences.length ? "update" : "unchanged", differences });
    }
  }
  return {
    schemaVersion: 1,
    kind: "contract-sync",
    source: contract.source,
    registryDigest: registry.digest,
    environment,
    ...(bearerMapping && { bearerMapping }),
    changes,
    omittedIneligible: omitted,
  };
}

export async function previewSync(root: string, openapi: string, environment: Environment, bearerMapping?: BearerMapping) {
  const [contract, registry] = await Promise.all([readContract(root, openapi), readRegistry(root)]);
  return buildPreview(contract, registry, environment, bearerMapping);
}

async function readPreview(file: string) {
  let draft: unknown;
  try {
    draft = parseJson(await readFile(file, "utf8"));
  } catch {
    throw new ToolError("invalid_sync", "Unable to read the sync preview as JSON.");
  }
  if (!isRecord(draft) || draft.schemaVersion !== 1 || draft.kind !== "contract-sync" || !isRecord(draft.source)
    || typeof draft.source.path !== "string" || typeof draft.source.sha256 !== "string"
    || (draft.registryDigest !== null && typeof draft.registryDigest !== "string")
    || !isRecord(draft.environment) || typeof draft.environment.baseUrlEnv !== "string"
    || typeof draft.environment.bearerTokenEnv !== "string") {
    throw new ToolError("invalid_sync", "Expected a version 1 contract sync preview.");
  }
  const mapping = draft.bearerMapping;
  let bearerMapping: BearerMapping | undefined;
  if (mapping !== undefined) {
    if (!isRecord(mapping) || typeof mapping.operationId !== "string" || typeof mapping.scheme !== "string") {
      throw new ToolError("invalid_sync", "Expected a bearer mapping with an operation ID and a security scheme.");
    }
    bearerMapping = { operationId: mapping.operationId, scheme: mapping.scheme };
  }
  return {
    draft,
    path: draft.source.path,
    digest: draft.source.sha256,
    registryDigest: draft.registryDigest,
    environment: { baseUrlEnv: draft.environment.baseUrlEnv, bearerTokenEnv: draft.environment.bearerTokenEnv },
    bearerMapping,
  };
}

export async function applySync(root: string, file: string, name: string, action: SyncAction) {
  const { draft, path, digest, registryDigest, environment, bearerMapping } = await readPreview(file);
  return withRegistryLock(root, async (registry) => {
    if (registry.digest !== registryDigest) {
      throw new ToolError("stale_sync", "The bindings registry changed. Generate and review a fresh sync preview.");
    }
    const contract = await readContract(root, resolve(root, path));
    if (contract.source.sha256 !== digest) {
      throw new ToolError("stale_sync", "The API contract changed. Generate and review a fresh sync preview.");
    }
    const current = buildPreview(contract, registry, environment, bearerMapping);
    if (!isDeepStrictEqual(draft, current)) {
      throw new ToolError("invalid_sync", "The saved preview differs from current discovery output. Generate a fresh preview.");
    }
    const change = current.changes.find((entry) => entry.operationId === name);
    if (change?.status !== action || (action !== "remove" && !change.next?.eligible)) {
      throw new ToolError("ineligible_sync", "The selected operation has no eligible change for the approved action.");
    }
    const approval = action === "remove" ? null
      : describeApproval(contract, change.next!, keepEnvironment(change.previous, environment));
    const status = { add: "registered", update: "updated", remove: "removed", adopt: "adopted" }[action];
    return { manifest: changeApproval(registry.manifest, name, approval), result: { operationId: name, status } };
  });
}
