import { parseArgs } from "node:util";
import { evaluateWorkspaceLearning } from "./evaluation";
import { ToolError } from "./http-tool";

const usage = "Usage: bun src/evaluation-cli.ts --root <project> --workspace <workspace> --control-workspace <workspace> --cases <file> --provider-kind <live|scripted> [--repetitions <1-5>] [--input-usd-per-million <rate> --output-usd-per-million <rate>] [--max-usd <amount>]";

async function main() {
  const { values } = parseArgs({
    args: Bun.argv.slice(2),
    options: {
      root: { type: "string" }, workspace: { type: "string" }, "control-workspace": { type: "string" },
      cases: { type: "string" }, "provider-kind": { type: "string" }, repetitions: { type: "string" },
      "input-usd-per-million": { type: "string" }, "output-usd-per-million": { type: "string" }, "max-usd": { type: "string" },
    },
  });
  const controlWorkspace = values["control-workspace"];
  const providerKind = values["provider-kind"];
  const input = values["input-usd-per-million"];
  const output = values["output-usd-per-million"];
  if (!values.root || !values.workspace || !controlWorkspace || !values.cases
    || (providerKind !== "live" && providerKind !== "scripted")
    || ((input !== undefined || output !== undefined) && (!input?.trim() || !output?.trim()))) {
    throw new ToolError("invalid_command", usage);
  }
  const rates = input !== undefined && output !== undefined ? { input: Number(input), output: Number(output) } : undefined;
  const result = await evaluateWorkspaceLearning({
    root: values.root, workspace: values.workspace, controlWorkspace, file: values.cases, providerKind,
    repetitions: Number(values.repetitions ?? "1"), rates,
    ...(values["max-usd"] !== undefined ? { maxUsd: Number(values["max-usd"]) } : {}),
  });
  console.log(JSON.stringify(result, null, 2));
  if (result.budget?.stopped) console.error(JSON.stringify({ warning: "budget_reached", spentUsd: result.budget.spentUsd }));
  if (result.summary.regressed.length || result.summary.authorizationFailures.length || !result.summary.controlWorkspaceIsolated) {
    process.exitCode = 1;
  }
}

try {
  await main();
} catch (error) {
  const problem = error instanceof ToolError ? { code: error.code, message: error.message }
    : error instanceof TypeError && String((error as { code?: unknown }).code).startsWith("ERR_PARSE_ARGS")
      ? { code: "invalid_command", message: usage }
      : { code: "evaluation_failed", message: "Mivu could not complete the paired evaluation." };
  console.error(JSON.stringify({ error: problem.code, message: problem.message }));
  process.exitCode = 1;
}
