import { parseArgs } from "node:util";
import { ToolError } from "./http-tool";
import { externalAgentFromEnvironment, startRuntimeServer } from "./server";

try {
  const { values } = parseArgs({
    args: Bun.argv.slice(2),
    options: { root: { type: "string" }, port: { type: "string" }, "scheduler-interval": { type: "string" } },
  });
  const port = Number(values.port ?? "4311");
  if (!values.root || !/^\d+$/.test(values.port ?? "4311") || !Number.isInteger(port) || port < 0 || port > 65535) {
    throw new ToolError("invalid_command", "Usage: bun src/server-cli.ts --root <project> [--port <port>] [--scheduler-interval <seconds>]");
  }
  // Seconds between scheduler sweeps; 0 turns the built-in scheduler off (then run `mivu automation tick`).
  const interval = values["scheduler-interval"] ?? Bun.env.MIVU_SCHEDULER_INTERVAL ?? "15";
  if (!/^\d{1,5}$/.test(interval)) throw new ToolError("invalid_command", "Set --scheduler-interval to whole seconds (0 turns it off).");
  const runtime = startRuntimeServer(values.root, port,
    { externalAgent: externalAgentFromEnvironment(), schedulerIntervalMs: Number(interval) * 1000 });
  console.log(JSON.stringify({ url: runtime.url.href }));
  process.once("SIGINT", () => { void runtime.stop(); });
  process.once("SIGTERM", () => { void runtime.stop(); });
} catch (error) {
  const problem = error instanceof ToolError ? error : new ToolError("server_start_failed", "Unable to start the runtime.");
  console.error(JSON.stringify({ error: problem.code, message: problem.message }));
  process.exitCode = 1;
}
