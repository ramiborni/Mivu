import { randomUUID } from "node:crypto";
import { openHttpToolSession, ToolError } from "./http-tool";
import { openModel, selectTool, type ModelUsage } from "./model";
import { openOperations } from "./operations";
import { orderMessages, renderOrderAnswer, type OrderAnswer } from "./order-answer";
import type { SkillActor } from "./skill-policy";
import { openSkillStore } from "./skill-store";

type ReviewRun = {
  skillEnabled: boolean;
  expectedSkill: { proposalId: string; revision: number } | null;
  onUsage: (usage: ModelUsage | null) => void;
};

export async function runWorkspaceAgent(
  root: string, workspace: string, actor: SkillActor, question: string, orderId?: string, review?: ReviewRun,
) {
  const id = randomUUID();
  const startedAt = new Date().toISOString();
  const skills = openSkillStore(root, workspace);
  const deployed = (() => {
    try { return skills.active().filter((item) => item.skill === "order-status"); }
    finally { skills.close(); }
  })();
  const active = review?.skillEnabled === false ? [] : deployed;
  const usedSkills = active.map(({ draft: _draft, ...reference }) => reference);
  let tool: string | undefined;
  let args: Record<string, string> | undefined;
  let outcome: { status: "completed"; result: unknown; answer: OrderAnswer }
    | { status: "failed"; error: string; httpStatus?: number };
  try {
    if (review && (review.expectedSkill?.proposalId !== deployed[0]?.proposalId
      || review.expectedSkill?.revision !== deployed[0]?.revision)) {
      throw new ToolError("evaluation_skill_changed", "The active skill changed while the evaluation was running.");
    }
    if (!actor.hostTokenEnv || !Bun.env[actor.hostTokenEnv]) {
      throw new ToolError("missing_host_identity", "A host credential must be configured for this workspace actor.");
    }
    const session = await openHttpToolSession(root, actor.hostTokenEnv);
    const definition = session.definitions.find((item) => item.function.name === "getOrderStatus");
    if (!definition) throw new ToolError("no_tools", "Register getOrderStatus before running this workspace agent.");
    const model = openModel(review?.onUsage);
    const messages = orderMessages(orderId ? question + "\nOrder: " + orderId : question, workspace, active[0]?.draft);
    const request = await selectTool(model, messages, [definition]);
    tool = request.name;
    if (request.name !== "getOrderStatus" || request.args.size !== 2 || request.args.get("workspaceId") !== workspace
      || (orderId && request.args.get("orderId") !== orderId)) {
      throw new ToolError("workspace_tool_denied", "The requested tool or arguments are outside this run's scope.");
    }
    args = Object.fromEntries(request.args);
    const result = await session.call(request.name, request.args);
    const answer = await renderOrderAnswer(model, messages, request, result);
    outcome = { status: "completed", result, answer };
  } catch (error) {
    outcome = error instanceof ToolError
      ? { status: "failed", error: error.code, httpStatus: error.status }
      : { status: "failed", error: "workspace_run_failed" };
  }
  const trace = { id, workspace, actor: actor.id, mode: "native" as const, startedAt, finishedAt: new Date().toISOString(),
    question, skills: usedSkills, tool, args, ...outcome };
  const operations = openOperations(root, workspace);
  try { operations.saveRun(id, trace); }
  finally { operations.close(); }
  return trace;
}
