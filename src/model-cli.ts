import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isRecord, ToolError } from "./http-tool";
import type { ModelUsage } from "./model";

/**
 * Uses an installed coding-agent CLI (Claude Code or Codex) as the model behind Mivu's agent loop.
 * Each completion is one stateless, headless CLI call with the CLI's own tools disabled. The CLI
 * returns a structured decision that Mivu turns into a Chat Completions message, so Mivu keeps
 * control of tool dispatch, host authorization, replay fixtures, and traces.
 */
export type CliProvider = "claude-code" | "codex";

const decisionSchema = {
  type: "object",
  additionalProperties: false,
  required: ["action", "calls", "answer"],
  properties: {
    action: { type: "string", enum: ["call", "answer"] },
    calls: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["name", "arguments"],
        properties: {
          name: { type: "string" },
          arguments: { type: "string", description: "The tool arguments as a JSON object encoded in a string." },
        },
      },
    },
    answer: { type: "string" },
  },
};

const protocol = [
  "You are the language model behind Mivu's agent loop. This session has no callable tools. Do not try to call any tool yourself.",
  "The tools listed below are Mivu's tools, not yours. Mivu runs them and shows you the results. The only way to use them is your JSON decision.",
  'To call tools, reply with action "call", list each call with the tool name and its arguments as a JSON object encoded in a string, and leave answer empty.',
  'To finish, reply with action "answer", an empty calls list, and the final answer for the user in plain text.',
  "Only request the tools listed below, with the arguments their schemas allow.",
].join("\n");

const reminder = "Reminder: you tried to call a tool directly, but this session has no callable tools. "
  + 'To use one of Mivu\'s tools, reply with action "call" and list the call; Mivu runs it and shows you the result.';

// Host and Mivu credentials are never needed by the CLI; keep them out of its environment.
const withheld = /^(MIVU_|GITEA_)|TOKEN|SECRET|PASSWORD/i;
const allowed = /^(ANTHROPIC_|CLAUDE_|OPENAI_|CODEX_)/i;

function childEnvironment() {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(Bun.env)) {
    if (value !== undefined && (allowed.test(key) || !withheld.test(key))) env[key] = value;
  }
  return env;
}

function render(messages: unknown[], tools: unknown[]) {
  let system = "";
  const transcript: string[] = [];
  for (const message of messages) {
    if (!isRecord(message)) continue;
    if (message.role === "system") system = String(message.content);
    else if (message.role === "user") transcript.push("User:\n" + String(message.content));
    else if (message.role === "assistant" && Array.isArray(message.tool_calls)) {
      for (const call of message.tool_calls) {
        if (isRecord(call) && isRecord(call.function)) {
          transcript.push(`You called ${String(call.function.name)} with ${String(call.function.arguments)} (call ${String(call.id)}).`);
        }
      }
    } else if (message.role === "assistant" && typeof message.content === "string") {
      transcript.push("You answered:\n" + message.content);
    } else if (message.role === "tool") {
      transcript.push(`Result of call ${String(message.tool_call_id)}:\n` + String(message.content));
    }
  }
  return {
    system: system + "\n\n" + protocol + "\n\nMivu's tools (not callable here; request them with action \"call\"):\n" + JSON.stringify(tools.map((tool) => isRecord(tool) ? tool.function : tool)),
    prompt: transcript.join("\n\n") + "\n\nDecide the next step.",
  };
}

function readDecision(value: unknown, sequence: number) {
  if (!isRecord(value) || (value.action !== "call" && value.action !== "answer") || !Array.isArray(value.calls)
    || typeof value.answer !== "string") {
    throw new ToolError("invalid_model_response", "The CLI model returned an invalid decision.");
  }
  if (value.action === "answer") return { content: value.answer };
  if (!value.calls.length) throw new ToolError("invalid_model_response", "The CLI model asked to call tools without naming any.");
  return {
    content: null,
    tool_calls: value.calls.map((call, index) => {
      if (!isRecord(call) || typeof call.name !== "string" || typeof call.arguments !== "string") {
        throw new ToolError("invalid_model_response", "The CLI model returned an invalid tool call.");
      }
      return { id: `cli-${sequence}-${index}`, type: "function", function: { name: call.name, arguments: call.arguments } };
    }),
  };
}

/** Keeps a provider's own failure reason short and printable. */
function readable(reason: unknown) {
  if (typeof reason !== "string") return undefined;
  const text = reason.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  return text ? text.slice(0, 300) : undefined;
}

async function run(command: string[], input: string, cwd: string, reason: (stdout: string) => string | undefined) {
  const child = Bun.spawn(command, { cwd, env: childEnvironment(), stdin: new Blob([input]), stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => child.kill(), 180_000);
  try {
    const [code, stdout] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    if (code !== 0) {
      throw new ToolError("model_error", reason(stdout) ?? "The CLI model exited unsuccessfully (code " + code + ").");
    }
    return stdout;
  } catch (error) {
    if (error instanceof ToolError) throw error;
    throw new ToolError("model_unreachable", "The CLI model could not be started.");
  } finally {
    clearTimeout(timer);
  }
}

function claudeFailure(stdout: string) {
  try {
    const result = JSON.parse(stdout);
    return isRecord(result) && result.is_error === true ? readable(result.result) : undefined;
  } catch { return undefined; }
}

/** The last error `codex exec --json` reported, from a turn.failed or error event. */
function codexFailure(stdout: string) {
  let found: string | undefined;
  for (const line of stdout.split("\n")) {
    try {
      const event = JSON.parse(line);
      if (event?.type === "turn.failed" && isRecord(event.error)) found = readable(event.error.message) ?? found;
      else if (event?.type === "error") found = readable(event.message) ?? found;
    } catch { /* not an event line */ }
  }
  return found;
}

async function claudeCode(model: string | undefined, system: string, prompt: string, cwd: string) {
  // A file avoids command-line length limits when many tools or skills are offered.
  const systemFile = join(cwd, "system-prompt.md");
  await writeFile(systemFile, system);
  const stdout = await run([
    Bun.env.MIVU_CLAUDE_EXECUTABLE ?? "claude", "-p", "--output-format", "json", "--tools", "",
    "--no-session-persistence", "--strict-mcp-config", "--system-prompt-file", systemFile,
    "--json-schema", JSON.stringify(decisionSchema), ...(model ? ["--model", model] : []),
  ], prompt, cwd, claudeFailure);
  let result: unknown;
  try { result = JSON.parse(stdout); } catch { throw new ToolError("invalid_model_response", "Claude Code returned invalid JSON."); }
  if (!isRecord(result) || result.is_error === true) {
    throw new ToolError("model_error", claudeFailure(stdout) ?? "Claude Code reported an error.");
  }
  // A plain turn is 2 (the structured-output call, then the end). More turns, or a denial, means the model
  // tried a tool of its own, which `--tools ""` refuses, instead of returning an action "call" decision.
  const triedOwnTool = (typeof result.num_turns === "number" && result.num_turns > 2)
    || (Array.isArray(result.permission_denials) && result.permission_denials.length > 0);
  const usage = isRecord(result.usage) ? result.usage : {};
  const count = (key: string) => typeof usage[key] === "number" ? usage[key] as number : 0;
  return {
    triedOwnTool,
    decision: result.structured_output,
    usage: {
      inputTokens: count("input_tokens") + count("cache_creation_input_tokens") + count("cache_read_input_tokens"),
      outputTokens: count("output_tokens"),
      ...(typeof result.total_cost_usd === "number" ? { costUsd: result.total_cost_usd } : {}),
    } satisfies ModelUsage,
  };
}

async function codex(model: string | undefined, system: string, prompt: string, cwd: string) {
  const schema = join(cwd, "decision-schema.json");
  const output = join(cwd, "decision.json");
  await writeFile(schema, JSON.stringify(decisionSchema));
  const stdout = await run([
    Bun.env.MIVU_CODEX_EXECUTABLE ?? "codex", "exec", "--sandbox", "read-only", "--skip-git-repo-check", "--ephemeral",
    "--ignore-user-config", "-c", 'approval_policy="never"', "--json", "--output-schema", schema,
    "--output-last-message", output, ...(model ? ["--model", model] : []), "-",
  ], system + "\n\n" + prompt, cwd, codexFailure);
  let usage: ModelUsage | null = null;
  for (const line of stdout.split("\n")) {
    try {
      const event = JSON.parse(line);
      const reported = event?.usage;
      if (event?.type === "turn.completed" && isRecord(reported)) {
        usage = {
          inputTokens: Number(reported.input_tokens ?? 0),
          outputTokens: Number(reported.output_tokens ?? 0),
        };
      }
    } catch { /* not an event line */ }
  }
  let decision: unknown;
  try { decision = JSON.parse(await readFile(output, "utf8")); } catch {
    throw new ToolError("invalid_model_response", "Codex returned no valid decision.");
  }
  return { decision, usage };
}

export function openCliModel(provider: CliProvider, model: string | undefined, onUsage?: (usage: ModelUsage | null) => void) {
  let sequence = 0;
  return {
    model: provider + (model ? ":" + model : ""),
    async complete(request: Record<string, unknown>) {
      const { system, prompt } = render(Array.isArray(request.messages) ? request.messages : [],
        Array.isArray(request.tools) ? request.tools : []);
      // An empty working directory keeps the CLI away from project files.
      const cwd = await mkdtemp(join(tmpdir(), "mivu-model-"));
      let usage: ModelUsage | null = null;
      try {
        let result: { decision: unknown; usage: ModelUsage | null; triedOwnTool?: boolean };
        if (provider === "claude-code") {
          result = await claudeCode(model, system, prompt, cwd);
          if (result.triedOwnTool) {
            // Retry once; the reminder points the model back to the decision protocol.
            const first = result.usage!;
            result = await claudeCode(model, system, prompt + "\n\n" + reminder, cwd);
            const second = result.usage!;
            const costUsd = first.costUsd !== undefined || second.costUsd !== undefined
              ? (first.costUsd ?? 0) + (second.costUsd ?? 0) : undefined;
            result.usage = {
              inputTokens: first.inputTokens + second.inputTokens, outputTokens: first.outputTokens + second.outputTokens,
              ...(costUsd !== undefined ? { costUsd } : {}),
            };
          }
        } else {
          result = await codex(model, system, prompt, cwd);
        }
        usage = result.usage;
        return readDecision(result.decision, ++sequence) as Record<string, unknown>;
      } finally {
        onUsage?.(usage);
        await rm(cwd, { recursive: true, force: true });
      }
    },
  };
}
