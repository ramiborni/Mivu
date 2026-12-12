import { agentMessages, runAgentLoop } from "./agent-loop";
import { openHttpToolSession } from "./http-tool";
import { openModel } from "./model";

/** Answers a question with every registered tool, using the credentials named in each binding. */
export async function runAgent(root: string, question: string) {
  const session = await openHttpToolSession(root);
  return runAgentLoop({
    model: openModel(), tools: session.definitions, dispatch: session.call, messages: agentMessages(question),
  });
}
