import { timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import { environmentName, isRecord, ToolError } from "./http-tool";

export type SkillActor = { id: string; role: "contributor" | "reviewer"; hostTokenEnv?: string };
type Member = SkillActor & { tokenEnv: string };

async function membersFor(root: string, workspace: string): Promise<Member[]> {
  let policy: unknown;
  try {
    policy = await Bun.file(join(root, ".mivu", "skill-policy.json")).json();
  } catch {
    throw new ToolError("invalid_skill_policy", "Unable to read .mivu/skill-policy.json.");
  }
  if (!isRecord(policy) || policy.schemaVersion !== 1 || !isRecord(policy.workspaces)) {
    throw new ToolError("invalid_skill_policy", "Expected a version 1 workspace skill policy.");
  }
  const members = Object.hasOwn(policy.workspaces, workspace) ? policy.workspaces[workspace] : undefined;
  if (!Array.isArray(members)) {
    throw new ToolError("skill_access_denied", "The credential cannot access this workspace.");
  }
  const result: Member[] = [];
  const ids = new Set<string>();
  for (const member of members) {
    if (!isRecord(member) || typeof member.id !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(member.id)
      || (member.role !== "contributor" && member.role !== "reviewer")
      || typeof member.tokenEnv !== "string" || !environmentName.test(member.tokenEnv)
      || (member.hostTokenEnv !== undefined && (typeof member.hostTokenEnv !== "string" || !environmentName.test(member.hostTokenEnv)))
      || ids.has(member.id)) {
      throw new ToolError("invalid_skill_policy", "A workspace member has invalid identity, role, or credential metadata.");
    }
    ids.add(member.id);
    result.push({ id: member.id, role: member.role, tokenEnv: member.tokenEnv, hostTokenEnv: member.hostTokenEnv });
  }
  return result;
}

export async function authorizeSkillActor(root: string, workspace: string, supplied = Bun.env.MIVU_SKILLS_TOKEN): Promise<SkillActor> {
  if (!supplied) throw new ToolError("skill_access_denied", "A workspace skill credential is required.");
  const token = Buffer.from(supplied);
  let actor: SkillActor | undefined;
  for (const member of await membersFor(root, workspace)) {
    const expected = Bun.env[member.tokenEnv];
    if (!expected) continue;
    const bytes = Buffer.from(expected);
    if (bytes.length !== token.length || !timingSafeEqual(bytes, token)) continue;
    if (actor) throw new ToolError("invalid_skill_policy", "A credential must identify one member in the workspace.");
    actor = { id: member.id, role: member.role, hostTokenEnv: member.hostTokenEnv };
  }
  if (!actor) throw new ToolError("skill_access_denied", "The credential cannot access this workspace.");
  return actor;
}

export async function loadWorkspaceActor(root: string, workspace: string, id: string): Promise<SkillActor> {
  const member = (await membersFor(root, workspace)).find((item) => item.id === id && Bun.env[item.tokenEnv]);
  if (!member) throw new ToolError("skill_access_denied", "The configured owner no longer has workspace access.");
  return { id: member.id, role: member.role, hostTokenEnv: member.hostTokenEnv };
}

export function requireReviewer(actor: SkillActor) {
  if (actor.role !== "reviewer") throw new ToolError("skill_review_denied", "A workspace reviewer must make this decision.");
}

/** Credential variables named in the policy, when none of them is set in this process's environment. */
export async function missingCredentialVariables(root: string): Promise<string[]> {
  const policy: unknown = await Bun.file(join(root, ".mivu", "skill-policy.json")).json().catch(() => null);
  if (!isRecord(policy) || !isRecord(policy.workspaces)) return [];
  const names = Object.keys(policy.workspaces).flatMap((workspace) => {
    const members = (policy.workspaces as Record<string, unknown>)[workspace];
    return Array.isArray(members) ? members.flatMap((m) => isRecord(m) && typeof m.tokenEnv === "string" ? [m.tokenEnv] : []) : [];
  });
  return names.some((name) => Bun.env[name]) ? [] : names;
}
