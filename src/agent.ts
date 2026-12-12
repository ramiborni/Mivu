import { openHttpToolSession, ToolError } from "./http-tool";
import { openModel, selectTool } from "./model";

export async function runAgent(root: string, question: string) {
  const session = await openHttpToolSession(root);
  const tools = session.definitions;
  if (!tools.length) throw new ToolError("no_tools", "Register a tool before running the agent.");
  const call = await selectTool(openModel(), [
    { role: "system", content: "Choose one registered tool to answer the request. Supply only arguments supported by its schema." },
    { role: "user", content: question },
  ], tools);
  if (!tools.some((tool) => tool.function.name === call.name)) {
    throw new ToolError("tool_not_found", "The model requested a tool that was not offered.");
  }
  const result = await session.call(call.name, call.args);
  return { status: "completed", tool: call.name, result };
}
