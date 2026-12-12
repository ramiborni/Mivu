import { mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { isRecord } from "./http-tool";

type Operation = { operationId: string | null; method: string; path: string; eligible: boolean };
type Evidence = { path: string; line: number; text: string };
type Suggestion = { operationId: string; description: string; evidence: Evidence };
type Question = { operationId: string; question: string };
type Inspection = {
  analyzer: "codex" | "file";
  status: "complete" | "unavailable" | "invalid_output";
  suggestions: Suggestion[];
  unresolved: Question[];
  discarded: number;
};

const evidenceSchema = {
  type: "object", additionalProperties: false, required: ["path", "line", "text"],
  properties: { path: { type: "string" }, line: { type: "integer" }, text: { type: "string" } },
};
const outputSchema = {
  type: "object", additionalProperties: false, required: ["suggestions", "unresolved"],
  properties: {
    suggestions: { type: "array", items: {
      type: "object", additionalProperties: false, required: ["operationId", "description", "evidence"],
      properties: { operationId: { type: "string" }, description: { type: "string" }, evidence: evidenceSchema },
    } },
    unresolved: { type: "array", items: {
      type: "object", additionalProperties: false, required: ["operationId", "question"],
      properties: { operationId: { type: "string" }, question: { type: "string" } },
    } },
  },
};

async function runCodex(root: string, operations: Operation[], withheld: string[]): Promise<string> {
  const scratch = await mkdtemp(join(tmpdir(), "mivu-codex-"));
  try {
    const schema = join(scratch, "schema.json");
    const output = join(scratch, "result.json");
    const skill = await Bun.file(new URL("../skills/mivu-inspect/SKILL.md", import.meta.url)).text();
    await writeFile(schema, JSON.stringify(outputSchema));
    const env = { ...Bun.env };
    const excluded = new Set(withheld.map((key) => key.toUpperCase()));
    for (const key of Object.keys(env)) {
      if (excluded.has(key.toUpperCase())) delete env[key];
    }
    const analyzer = Bun.spawn([
      Bun.env.MIVU_CODEX_EXECUTABLE ?? "codex", "exec", "--cd", root, "--sandbox", "read-only",
      "--skip-git-repo-check", "--ephemeral", "--ignore-user-config", "-c", 'approval_policy="never"',
      "--output-schema", schema, "--output-last-message", output, "-",
    ], {
      cwd: root, env, stdout: "ignore", stderr: "ignore",
      stdin: new Blob([skill, "\n\nDiscovered operations for inspection:\n", JSON.stringify(operations)]),
    });
    const timer = setTimeout(() => analyzer.kill(), 90_000);
    try {
      if (await analyzer.exited !== 0) throw new Error("Codex exited unsuccessfully");
      return await readFile(output, "utf8");
    } finally {
      clearTimeout(timer);
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

function shortText(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0
    && value.length <= 400 && !/[\x00-\x1f\x7f]/.test(value);
}

async function checkEvidence(root: string, input: unknown): Promise<Evidence | null> {
  if (!isRecord(input) || !shortText(input.path) || isAbsolute(input.path)
    || !/\.(cs|ts|tsx|js|jsx|py|go|java)$/i.test(input.path) || !shortText(input.text)
    || typeof input.line !== "number" || !Number.isSafeInteger(input.line) || input.line < 1) return null;
  try {
    const file = await realpath(resolve(root, input.path));
    const path = relative(root, file);
    if (path === ".." || path.startsWith(".." + sep) || isAbsolute(path)
      || !/\.(cs|ts|tsx|js|jsx|py|go|java)$/i.test(path) || (await stat(file)).size > 512_000) return null;
    const lines = (await readFile(file, "utf8")).split(/\r?\n/);
    if (lines[input.line - 1]?.trim() !== input.text.trim()) return null;
    return { path: path.split(sep).join("/"), line: input.line, text: input.text.trim() };
  } catch {
    return null;
  }
}

export async function inspectProposal(
  root: string, operations: Operation[], source: { analyzer: "codex" } | { analyzer: "file"; path: string },
  withheld: string[],
): Promise<Inspection> {
  const result: Inspection = {
    analyzer: source.analyzer, status: "complete", suggestions: [], unresolved: [], discarded: 0,
  };
  const project = await realpath(root);
  const eligible = operations.filter((operation) => operation.eligible);
  let response: string;
  try {
    response = source.analyzer === "codex"
      ? await runCodex(project, eligible, withheld)
      : await readFile(source.path, "utf8");
  } catch {
    return { ...result, status: "unavailable" };
  }
  let output: unknown;
  try {
    output = JSON.parse(response.replace(/^\uFEFF/, ""));
  } catch {
    return { ...result, status: "invalid_output" };
  }
  if (!isRecord(output) || !Array.isArray(output.suggestions) || !Array.isArray(output.unresolved)) {
    return { ...result, status: "invalid_output" };
  }
  const ids = new Set(eligible.map((operation) => operation.operationId));
  for (const item of output.suggestions) {
    if (!isRecord(item) || typeof item.operationId !== "string" || !ids.has(item.operationId)
      || !shortText(item.description)) {
      result.discarded++;
      continue;
    }
    const evidence = await checkEvidence(project, item.evidence);
    if (!evidence) {
      result.unresolved.push({ operationId: item.operationId, question: "Review the source location for the proposed description." });
      result.discarded++;
      continue;
    }
    result.suggestions.push({ operationId: item.operationId, description: item.description.trim(), evidence });
  }
  for (const item of output.unresolved) {
    if (isRecord(item) && typeof item.operationId === "string" && ids.has(item.operationId) && shortText(item.question)) {
      result.unresolved.push({ operationId: item.operationId, question: item.question.trim() });
    } else {
      result.discarded++;
    }
  }
  return result;
}
