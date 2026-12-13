import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { environmentName, isBindingManifest, isRecord, routePattern, ToolError, type PathTypes, type QueryParameter } from "./http-tool";

export type RiskLevel = "low" | "medium" | "high";

export type Binding = {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  path: string;
  baseUrlEnv: string;
  bearerTokenEnv: string;
  query?: QueryParameter[];
  /** Integer and number path parameters; the others are strings. */
  pathTypes?: PathTypes;
  description?: string;
  /** Writes only: the JSON request body schema, absent when the operation takes no body. */
  body?: Record<string, unknown>;
  /** Writes only: the approved risk level. */
  risk?: RiskLevel;
  /** Writes only: every action needs a workspace reviewer who is not the requester. */
  reviewerRequired?: boolean;
  /** Writes only: the host accepts an Idempotency-Key header, so Mivu sends the action ID as one. */
  idempotencyKey?: true;
};

/**
 * What the reviewer explicitly chose when approving a write. Contract sync carries it forward.
 * A risk change records the level it replaced (`from`) and who made it (`by`).
 */
export type WriteReview = { from?: RiskLevel; risk?: RiskLevel; reviewerRequired?: true; by?: string };

/** The risk record of an approved write: the source's suggestion, what was approved, and the reviewer's own choices. */
export type WriteApproval = {
  suggestedRisk: RiskLevel;
  riskSource: "method" | "x-mivu-risk";
  risk: RiskLevel;
  reviewerRequired: boolean;
  review?: WriteReview;
};

export type ContractSource = { path: string; sha256: string };

export type ContractApproval = {
  source: ContractSource;
  binding: Binding;
  inputs: string[];
  auth: { fingerprint: string; schemes: string[]; mappedBearer: string | null };
  /** Present exactly when binding.method is a write method. */
  write?: WriteApproval;
};

const levels = ["low", "medium", "high"];

/** True for an approval whose binding is a write. Writes live in `writes`, never in the callable `tools`. */
export function isWrite(approval: Pick<ContractApproval, "binding">) {
  return approval.binding.method !== "GET";
}

type Manifest = {
  schemaVersion: 1;
  tools: Record<string, unknown>;
  /** Approved write bindings. Not callable as model tools; pending actions send them. */
  writes?: Record<string, unknown>;
  contractSync?: { revision: string; approvals: Record<string, ContractApproval> };
};

export function digest(value: string | Buffer) {
  return createHash("sha256").update(value).digest("hex");
}

function isApproval(value: unknown): value is ContractApproval {
  if (!isRecord(value) || !isRecord(value.source) || !isRecord(value.binding) || !isRecord(value.auth)) return false;
  const { source, binding, inputs, auth } = value;
  return typeof source.path === "string" && typeof source.sha256 === "string" && /^[a-f0-9]{64}$/.test(source.sha256)
    && typeof binding.path === "string" && routePattern.test(binding.path) && ["GET", "POST", "PUT", "PATCH", "DELETE"].includes(binding.method as string)
    && typeof binding.baseUrlEnv === "string" && environmentName.test(binding.baseUrlEnv)
    && typeof binding.bearerTokenEnv === "string" && environmentName.test(binding.bearerTokenEnv)
    && Array.isArray(inputs) && inputs.every((name) => typeof name === "string")
    && typeof auth.fingerprint === "string" && /^[a-f0-9]{64}$/.test(auth.fingerprint)
    && Array.isArray(auth.schemes) && auth.schemes.every((name) => typeof name === "string")
    && (auth.mappedBearer === null || typeof auth.mappedBearer === "string")
    && (binding.method === "GET" ? value.write === undefined : isWriteApproval(value.write));
}

function isWriteApproval(value: unknown) {
  return isRecord(value) && levels.includes(value.suggestedRisk as string) && levels.includes(value.risk as string)
    && (value.riskSource === "method" || value.riskSource === "x-mivu-risk") && typeof value.reviewerRequired === "boolean"
    && (value.review === undefined || isRecord(value.review));
}

/** The installed binding for an operation, from `tools` or `writes`. */
export function installedBinding(manifest: Manifest, name: string): unknown {
  if (Object.hasOwn(manifest.tools, name)) return manifest.tools[name];
  return manifest.writes && Object.hasOwn(manifest.writes, name) ? manifest.writes[name] : undefined;
}

export async function readRegistry(root: string) {
  let bytes: Buffer;
  let data: unknown;
  try {
    bytes = await readFile(join(root, ".mivu", "bindings.json"));
    data = JSON.parse(bytes.toString("utf8").replace(/^\uFEFF/, ""));
  } catch (error) {
    if (isRecord(error) && error.code === "ENOENT") {
      const manifest: Manifest = { schemaVersion: 1, tools: {} };
      return { manifest, digest: null };
    }
    throw new ToolError("invalid_binding", "Unable to read the existing bindings as JSON.");
  }
  if (!isRecord(data) || !isBindingManifest(data)) {
    throw new ToolError("invalid_binding", "Expected a version 1 tool bindings manifest.");
  }
  const state = (data as Manifest).contractSync;
  if ((data as Manifest).writes !== undefined && !isRecord((data as Manifest).writes)) {
    throw new ToolError("invalid_binding", "Expected the approved writes to be an object.");
  }
  if (state !== undefined && (!isRecord(state) || typeof state.revision !== "string"
    || !isRecord(state.approvals) || Object.values(state.approvals).some((approval) => !isApproval(approval)))) {
    throw new ToolError("invalid_binding", "Expected valid contract approval metadata.");
  }
  return { manifest: data as Manifest, digest: digest(bytes) };
}

export async function withRegistryLock<T>(
  root: string,
  mutate: (snapshot: Awaited<ReturnType<typeof readRegistry>>) => Promise<{ manifest?: Manifest; result: T }>,
) {
  const directory = join(root, ".mivu");
  await mkdir(directory, { recursive: true });
  const lockPath = join(directory, "bindings.lock");
  let lock;
  try {
    lock = await open(lockPath, "wx");
  } catch (error) {
    if (isRecord(error) && error.code === "EEXIST") {
      throw new ToolError("binding_busy", "Another process has locked the bindings.");
    }
    throw error;
  }
  const temporary = join(directory, "bindings-" + randomUUID() + ".tmp");
  try {
    const { manifest, result } = await mutate(await readRegistry(root));
    if (manifest) {
      await writeFile(temporary, JSON.stringify(manifest, null, 2) + "\n", { flag: "wx" });
      await rename(temporary, join(directory, "bindings.json"));
    }
    return result;
  } finally {
    await rm(temporary, { force: true });
    await lock.close();
    await rm(lockPath, { force: true });
  }
}

export function changeApproval(manifest: Manifest, name: string, approval: ContractApproval | null): Manifest {
  const tools = { ...manifest.tools };
  const writes = { ...manifest.writes };
  const approvals = { ...manifest.contractSync?.approvals };
  delete tools[name];
  delete writes[name];
  if (approval) {
    Object.defineProperty(isWrite(approval) ? writes : tools, name,
      { value: approval.binding, enumerable: true, configurable: true, writable: true });
    Object.defineProperty(approvals, name, { value: approval, enumerable: true, configurable: true, writable: true });
  } else {
    delete approvals[name];
  }
  const { writes: _writes, ...rest } = manifest;
  return { ...rest, tools, ...(Object.keys(writes).length ? { writes } : {}), contractSync: { revision: randomUUID(), approvals } };
}
