import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { environmentName, isBindingManifest, isRecord, routePattern, ToolError, type QueryParameter } from "./http-tool";

export type Binding = {
  method: "GET";
  path: string;
  baseUrlEnv: string;
  bearerTokenEnv: string;
  query?: QueryParameter[];
  description?: string;
};

export type ContractSource = { path: string; sha256: string };

export type ContractApproval = {
  source: ContractSource;
  binding: Binding;
  inputs: string[];
  auth: { fingerprint: string; schemes: string[]; mappedBearer: string | null };
};

type Manifest = {
  schemaVersion: 1;
  tools: Record<string, unknown>;
  contractSync?: { revision: string; approvals: Record<string, ContractApproval> };
};

export function digest(value: string | Buffer) {
  return createHash("sha256").update(value).digest("hex");
}

function isApproval(value: unknown): value is ContractApproval {
  if (!isRecord(value) || !isRecord(value.source) || !isRecord(value.binding) || !isRecord(value.auth)) return false;
  const { source, binding, inputs, auth } = value;
  return typeof source.path === "string" && typeof source.sha256 === "string" && /^[a-f0-9]{64}$/.test(source.sha256)
    && typeof binding.path === "string" && routePattern.test(binding.path) && binding.method === "GET"
    && typeof binding.baseUrlEnv === "string" && environmentName.test(binding.baseUrlEnv)
    && typeof binding.bearerTokenEnv === "string" && environmentName.test(binding.bearerTokenEnv)
    && Array.isArray(inputs) && inputs.every((name) => typeof name === "string")
    && typeof auth.fingerprint === "string" && /^[a-f0-9]{64}$/.test(auth.fingerprint)
    && Array.isArray(auth.schemes) && auth.schemes.every((name) => typeof name === "string")
    && (auth.mappedBearer === null || typeof auth.mappedBearer === "string");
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
  const approvals = { ...manifest.contractSync?.approvals };
  if (approval) {
    Object.defineProperty(tools, name, { value: approval.binding, enumerable: true, configurable: true, writable: true });
    Object.defineProperty(approvals, name, { value: approval, enumerable: true, configurable: true, writable: true });
  } else {
    delete tools[name];
    delete approvals[name];
  }
  return { ...manifest, tools, contractSync: { revision: randomUUID(), approvals } };
}
