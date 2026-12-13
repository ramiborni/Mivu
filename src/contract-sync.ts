import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { changeApproval, installedBinding, readRegistry, withRegistryLock, type ContractApproval } from "./binding-registry";
import { isRecord, ToolError } from "./http-tool";
import {
  applyReview, checkMappings, describeApproval as describeCandidate, discover, mappingTable, parseJson, readContract, readMappings, validateEnvironment,
  type BearerMapping, type Candidate, type Environment,
} from "./init";

export type SyncAction = "add" | "update" | "remove" | "adopt";
type Registry = Awaited<ReturnType<typeof readRegistry>>;
type Contract = Awaited<ReturnType<typeof readContract>>;
type Difference = "route" | "method" | "inputs" | "body" | "risk" | "auth" | "description";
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
  if (previous.binding.method !== after.binding.method) changes.push("method");
  if (!isDeepStrictEqual(previous.inputs, after.inputs)
    || !isDeepStrictEqual(previous.binding.query ?? [], after.binding.query ?? [])) changes.push("inputs");
  if (!isDeepStrictEqual(previous.binding.body, after.binding.body)) changes.push("body");
  if (!isDeepStrictEqual(previous.write, after.write)) changes.push("risk");
  if (!isDeepStrictEqual(previous.auth, after.auth)) changes.push("auth");
  if (previous.binding.description !== after.binding.description) changes.push("description");
  return changes;
}

/** Describes a candidate, keeping the reviewer's earlier risk choices for a write they already approved. */
function describeApproval(contract: Contract, candidate: Candidate, environment: Environment, mappedBearer?: string | null,
  previous: ContractApproval | null = null) {
  const approval = describeCandidate(contract, candidate, environment, mappedBearer ?? undefined);
  return approval.write && previous?.write?.review ? applyReview(approval, previous.write.review) : approval;
}

function keepEnvironment(previous: ContractApproval | null, defaults: Environment): Environment {
  if (!previous) return defaults;
  const { baseUrlEnv, bearerTokenEnv } = previous.binding;
  return { baseUrlEnv, bearerTokenEnv };
}

function buildPreview(contract: Contract, registry: Registry, environment: Environment, bearerMappings: readonly BearerMapping[] = []) {
  validateEnvironment(environment);
  const { tools, contractSync } = registry.manifest;
  const localApprovals = new Map(Object.entries(contractSync?.approvals ?? {})
    .filter(([, approval]) => approval.source.path === contract.source.path));
  const base = discover(contract);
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
  for (const [operationId, scheme] of mappingTable(bearerMappings)) {
    mappings.set(operationId, scheme);
    needsMapping.delete(operationId);
  }
  const candidates = mappings.size ? discover(contract, mappings) : base;
  checkMappings(candidates, bearerMappings);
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
    const installed = installedBinding(registry.manifest, operationId) !== undefined;
    const approval = next && (previous || next.eligible)
      ? describeApproval(contract, next, keepEnvironment(previous, environment), undefined, previous)
      : null;

    if (previous && (!installed || !isDeepStrictEqual(previous.binding, installedBinding(registry.manifest, operationId)))) {
      changes.push({ ...summary, status: "unmanaged", reason: "The installed binding differs from its recorded approval." });
    } else if (installed && !previous) {
      const trackedElsewhere = Object.hasOwn(contractSync?.approvals ?? {}, operationId);
      const adoptable = !trackedElsewhere && next?.eligible && approval && isDeepStrictEqual(installedBinding(registry.manifest, operationId), approval.binding);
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
    ...(bearerMappings.length ? { bearerMappings: [...bearerMappings] } : {}),
    changes,
    omittedIneligible: omitted,
  };
}

export async function previewSync(root: string, openapi: string, environment: Environment, bearerMappings: readonly BearerMapping[] = []) {
  const [contract, registry] = await Promise.all([readContract(root, openapi), readRegistry(root)]);
  return buildPreview(contract, registry, environment, bearerMappings);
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
  const bearerMappings = readMappings(draft.bearerMappings,
    () => new ToolError("invalid_sync", "Expected bearer mappings with an operation ID and a security scheme."));
  return {
    draft,
    path: draft.source.path,
    digest: draft.source.sha256,
    registryDigest: draft.registryDigest,
    environment: { baseUrlEnv: draft.environment.baseUrlEnv, bearerTokenEnv: draft.environment.bearerTokenEnv },
    bearerMappings,
  };
}

export async function applySync(root: string, file: string, name: string, action: SyncAction) {
  const { draft, path, digest, registryDigest, environment, bearerMappings } = await readPreview(file);
  return withRegistryLock(root, async (registry) => {
    if (registry.digest !== registryDigest) {
      throw new ToolError("stale_sync", "The bindings registry changed. Generate and review a fresh sync preview.");
    }
    const contract = await readContract(root, resolve(root, path));
    if (contract.source.sha256 !== digest) {
      throw new ToolError("stale_sync", "The API contract changed. Generate and review a fresh sync preview.");
    }
    const current = buildPreview(contract, registry, environment, bearerMappings);
    if (!isDeepStrictEqual(draft, current)) {
      throw new ToolError("invalid_sync", "The saved preview differs from current discovery output. Generate a fresh preview.");
    }
    const change = current.changes.find((entry) => entry.operationId === name);
    if (change?.status !== action || (action !== "remove" && !change.next?.eligible)) {
      throw new ToolError("ineligible_sync", "The selected operation has no eligible change for the approved action.");
    }
    const approval = action === "remove" ? null
      : describeApproval(contract, change.next!, keepEnvironment(change.previous, environment), undefined, change.previous);
    const status = { add: "registered", update: "updated", remove: "removed", adopt: "adopted" }[action];
    return { manifest: changeApproval(registry.manifest, name, approval), result: { operationId: name, status } };
  });
}
