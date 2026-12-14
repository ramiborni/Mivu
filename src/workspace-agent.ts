import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { agentMessages, runAgentLoop, type LoopOutcome, type Step, type WriteSkipped } from "./agent-loop";
import { openHttpToolSession, ToolError } from "./http-tool";
import { openModel, type ModelUsage } from "./model";
import { openOperations } from "./operations";
import { proposeAction, writeToolDefinitions } from "./pending-actions";
import type { SkillActor } from "./skill-policy";
import { openSkillStore } from "./skill-store";
import { clock } from "./clock";

export type SkillReference = { skill: string; proposalId: string; revision: number };

export type WorkspaceRunOptions = {
  /** Restricts the offered tools, for example to a runtime policy allowlist. */
  allowedTools?: ReadonlySet<string>;
  /** Called after each tool call, for example to stream progress to Studio. */
  onStep?: (step: Step) => void;
  /** Pins the date given to the model, for reproducible evaluation. */
  today?: string;
  /**
   * Set for an automation run: the schedule decides what each proposed write becomes (see `automation.ts`), returning
   * the pending action's ID, or a skip the model is told about while the run goes on. An empty allowlist offers no
   * write tools at all.
   */
  automation?: {
    allowedWrites: ReadonlySet<string>;
    propose: (runId: string, operation: string, args: Record<string, unknown>) => Promise<string | WriteSkipped>;
  };
  review?: {
    skillEnabled: boolean;
    expectedSkills: SkillReference[];
    onUsage: (usage: ModelUsage | null) => void;
  };
};

export function activeSkills(root: string, workspace: string) {
  const store = openSkillStore(root, workspace);
  try { return store.active(); }
  finally { store.close(); }
}

/**
 * Every active skill is in the prompt, so "used" is decided by a fixed rule rather than by the model (#55): a skill is
 * used when one of its terms starts a word in the question or the answer. Its terms are the words of its name (split on
 * "-" and "_") and its **bold** phrases, 4 letters or more, case-insensitive. A correction revises the first skill used.
 */
export function usedSkills<T extends { skill: string; draft: string }>(skills: T[], question: string, answer: string) {
  const text = (question + "\n" + answer).toLowerCase();
  const escape = (term: string) => term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return skills.filter(({ skill, draft }) => [...skill.split(/[-_]/), ...[...draft.matchAll(/\*\*([^*\n]+)\*\*/g)].map((match) => match[1])]
    .map((term) => term.trim().toLowerCase()).filter((term) => term.length >= 4)
    .some((term) => new RegExp("(?<![\\p{L}\\p{N}])" + escape(term), "u").test(text)));
}

export async function runWorkspaceAgent(
  root: string, workspace: string, actor: SkillActor, question: string, options: WorkspaceRunOptions = {},
) {
  const id = randomUUID();
  const startedAt = new Date().toISOString();
  const deployed = activeSkills(root, workspace);
  const { review } = options;
  const applied = review?.skillEnabled === false ? [] : deployed;
  let outcome: LoopOutcome;
  try {
    if (review && !isDeepStrictEqual(review.expectedSkills,
      deployed.map(({ skill, proposalId, revision }) => ({ skill, proposalId, revision })))) {
      throw new ToolError("evaluation_skill_changed", "The active skills changed while the evaluation was running.");
    }
    if (!actor.hostTokenEnv || !Bun.env[actor.hostTokenEnv]) {
      throw new ToolError("missing_host_identity", "A host credential must be configured for this workspace actor.");
    }
    const session = await openHttpToolSession(root, actor.hostTokenEnv);
    const tools = options.allowedTools
      ? session.definitions.filter(({ function: definition }) => options.allowedTools!.has(definition.name))
      : session.definitions;
    const { automation } = options;
    const writeTools = automation && !automation.allowedWrites.size ? [] : (await writeToolDefinitions(root))
      .filter(({ function: definition }) => !options.allowedTools || options.allowedTools.has(definition.name));
    const writes = writeTools.length ? {
      definitions: writeTools, continueAfterProposal: !!automation,
      // An evaluation run records the proposal in its trace only: nothing is stored to approve, so nothing is sent.
      propose: async (name: string, args: Record<string, unknown>) => {
        if (automation) return automation.propose(id, name, args);
        const action = await proposeAction(root, workspace, actor, id, name, args, clock.now(), { persist: !review });
        return review ? null : action.id;
      },
    } : undefined;
    outcome = await runAgentLoop({
      model: openModel(review?.onUsage), tools, writes, dispatch: session.call, workspace, onStep: options.onStep,
      messages: agentMessages(question, { workspace, skills: applied, today: options.today }),
    });
  } catch (error) {
    if (!(error instanceof ToolError)) throw error;
    outcome = { status: "failed", error: error.code, ...(error.status ? { httpStatus: error.status } : {}), steps: [] };
  }
  const skills: SkillReference[] = usedSkills(applied, question, outcome.status === "completed" ? outcome.answer : "")
    .map(({ skill, proposalId, revision }) => ({ skill, proposalId, revision }));
  const trace = { id, workspace, actor: actor.id, mode: "native" as const, startedAt, finishedAt: new Date().toISOString(),
    question, skills, ...outcome };
  const operations = openOperations(root, workspace);
  try { operations.saveRun(id, trace); }
  finally { operations.close(); }
  return trace;
}
