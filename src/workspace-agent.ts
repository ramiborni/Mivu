import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { agentMessages, runAgentLoop, type LoopOutcome, type Step, type WriteSkipped } from "./agent-loop";
import { promptFacts, rememberDefinition, rememberHandler, shownFacts } from "./memory";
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
 * The skills a run used are the ones the model reported in its final answer (#58), kept only when they name a skill
 * that was active for the run. Reporting none means none were used. A correction revises the first skill used.
 */
export function usedSkills<T extends { skill: string }>(skills: T[], reported: readonly string[]) {
  return reported.flatMap((name) => skills.filter(({ skill }) => skill === name));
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
  // The confirmed facts this run carries (#79): recorded with the run so a case built from it replays with the same facts.
  let memory: ReturnType<typeof promptFacts> = { facts: [], leftOut: { user: 0, workspace: 0 } };
  try {
    memory = promptFacts(root, workspace, actor.id);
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
    // Interactive runs may propose facts (#80); automation and evaluation runs may not, since no one is there to confirm.
    const steps: Step[] = [];
    const remember = !automation && !review && !tools.some(({ function: definition }) => definition.name === rememberDefinition.function.name)
      ? rememberHandler({ root, workspace, actor }, id, () => steps) : null;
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
      model: openModel(review?.onUsage), tools: remember ? [...tools, rememberDefinition] : tools, writes, workspace,
      dispatch: remember ? async (name, args) => name === rememberDefinition.function.name ? remember(args) : session.call(name, args) : session.call,
      onStep: (step) => { steps.push(step); options.onStep?.(step); },
      messages: agentMessages(question, { workspace, skills: applied, today: options.today, facts: shownFacts(memory.facts) }),
    });
  } catch (error) {
    if (!(error instanceof ToolError)) throw error;
    outcome = { status: "failed", error: error.code, ...(error.status ? { httpStatus: error.status } : {}), steps: [] };
  }
  const { reportedSkills, ...result } = { reportedSkills: [] as string[], ...outcome };
  const skills: SkillReference[] = usedSkills(applied, reportedSkills)
    .map(({ skill, proposalId, revision }) => ({ skill, proposalId, revision }));
  const trace = { id, workspace, actor: actor.id, mode: "native" as const, startedAt, finishedAt: new Date().toISOString(),
    question, skills, ...(memory.facts.length || memory.leftOut.user || memory.leftOut.workspace ? { memory } : {}), ...result };
  const operations = openOperations(root, workspace);
  try { operations.saveRun(id, trace); }
  finally { operations.close(); }
  return trace;
}
