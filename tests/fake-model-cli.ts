// Stands in for the Claude Code or Codex CLI in tests. Compiled to an executable by tests/model-cli.test.ts.
import { appendFileSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const input = await new Response(Bun.stdin.stream()).text();
const log = process.env.FAKE_CLI_LOG;
if (log) {
  appendFileSync(log, JSON.stringify({ args, input, env: Object.keys(process.env), cwd: process.cwd() }) + "\n");
}
const orderId = input.match(/ord-\d+/)?.[0] ?? "ord-unknown";
const result = input.match(/Result of call [^:]+:\n(.*)/)?.[1];
const decision = result
  ? { action: "answer", calls: [], answer: `Order ${orderId} is ${JSON.parse(result).status ?? "unavailable"}.` }
  : { action: "call", calls: [{ name: "getOrderStatus", arguments: JSON.stringify({ workspaceId: "demo-a", orderId }) }], answer: "" };

const failure = process.env.FAKE_CLI_FAIL;
if (failure && args[0] === "exec") {
  // What `codex exec --json` prints when the account cannot run a turn.
  console.log(JSON.stringify({ type: "thread.started" }));
  console.log(JSON.stringify({ type: "error", message: failure }));
  console.log(JSON.stringify({ type: "turn.failed", error: { message: failure } }));
  process.exit(1);
} else if (failure) {
  // What `claude -p --output-format json` prints for a failed turn.
  console.log(JSON.stringify({ type: "result", is_error: true, result: failure }));
  process.exit(1);
} else if (args[0] === "exec") {
  writeFileSync(args[args.indexOf("--output-last-message") + 1], JSON.stringify(decision));
  console.log(JSON.stringify({ type: "thread.started" }));
  console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 300, cached_input_tokens: 0, output_tokens: 30 } }));
} else {
  console.log(JSON.stringify({
    type: "result", is_error: false, structured_output: decision, total_cost_usd: 0.002,
    usage: { input_tokens: 5, cache_creation_input_tokens: 200, cache_read_input_tokens: 100, output_tokens: 40 },
  }));
}
