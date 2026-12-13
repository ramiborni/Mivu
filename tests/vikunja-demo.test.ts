import { expect, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { startScriptedModel, type Reply, type Turn } from "./scripted-model";

const root = join(import.meta.dir, "..");
const cached = join(root, ".demo", "bin");
const vikunja = Bun.env.VIKUNJA_BIN
  ?? (existsSync(cached) ? readdirSync(cached).map((name) => join(cached, name)).find((path) => /vikunja-v[\d.]+-[\w.-]+?(\.exe)?$/.test(path) && !path.endsWith(".zip")) : undefined);

/** Uses the tool names Mivu derives from Vikunja's Swagger, which has no operationIds. Summarizes overdue tasks, or reads a task and proposes closing it, the way a capable model would. */
function taskAgent(turn: Turn): Reply {
  const close = turn.question.match(/Close task #(\d+)/);
  if (close) {
    if (!turn.toolResults.length) return { calls: [{ name: "get_tasks_by_id", args: { id: Number(close[1]) } }] };
    const task = turn.toolResults[0];
    if (task?.error) return { answer: "I can't read that task." };
    // Vikunja replaces every field on update, so the body carries the current values.
    const fields = ["title", "description", "due_date", "start_date", "end_date", "priority", "percent_done", "repeat_after", "repeat_mode", "hex_color"];
    const body = Object.fromEntries(fields.map((field) => [field, task[field]]));
    return { calls: [{ name: "post_tasks_by_id", args: { id: Number(close[1]), body: { ...body, done: true } } }] };
  }
  if (!turn.toolResults.length) return { calls: [{ name: "get_tasks", args: { filter: "done = false && due_date < now" } }] };
  const tasks = turn.toolResults[0];
  if (!Array.isArray(tasks)) return { answer: "I couldn't list the tasks." };
  const projects = new Set(tasks.map((task) => task.project_id));
  return { answer: `${tasks.length} overdue tasks across ${projects.size} projects.` };
}

test.skipIf(!vikunja)("Vikunja: overdue summary, an approved close, and a read-only member refused by Vikunja itself", async () => {
  const demo = Bun.spawn([process.execPath, join(root, "examples", "vikunja", "demo.ts"), "--vikunja", vikunja!, "--until-stdin-closes"], {
    cwd: root, stdin: "pipe", stdout: "pipe", stderr: "pipe",
  });
  const model = startScriptedModel(taskAgent);
  try {
    let output = "";
    const reader = demo.stdout.getReader();
    while (!output.includes("Press Ctrl+C")) {
      const chunk = await reader.read();
      if (chunk.done) throw new Error("The Vikunja demo stopped: " + output + await new Response(demo.stderr).text());
      output += new TextDecoder().decode(chunk.value);
    }
    reader.releaseLock();
    const demoDir = join(root, ".demo", "vikunja");
    const project = join(demoDir, "project");
    const credentials = Object.fromEntries((await Bun.file(join(demoDir, "env.sh")).text())
      .trim().split("\n").map((line) => line.match(/^export (\w+)='(.*)'$/)!.slice(1)));
    const seeded: Record<string, number> = await Bun.file(join(demoDir, "tasks.json")).json();
    const env = { ...Bun.env, ...credentials, MIVU_MODEL: "vikunja-scripted", MIVU_MODEL_BASE_URL: model.url };
    const mivu = async (args: string[], token: string) => {
      const child = Bun.spawn([process.execPath, "src/cli.ts", ...args, "--root", project, "--workspace", "acme"], {
        cwd: root, stdout: "pipe", stderr: "pipe", env: { ...env, MIVU_SKILLS_TOKEN: token },
      });
      const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
      if (code !== 0) throw new Error(stderr || stdout);
      return JSON.parse(stdout);
    };
    const host = async (path: string, token: string) =>
      (await fetch(credentials.MIVU_VIKUNJA_URL + "/api/v1" + path, { headers: { Authorization: "Bearer " + token } })).json() as any;

    // Read: 18 overdue tasks span two pages of 10; Marketing's project is not shared with wren.
    const summary = await mivu(["run", "Summarize the overdue tasks."], credentials.MIVU_ACME_WREN);
    expect(summary).toMatchObject({ answer: "18 overdue tasks across 2 projects.", steps: [{ tool: "get_tasks", status: "completed" }] });

    // Write: wren (read and write share) proposes closing a task, approves it, and it is sent with wren's token.
    const cert = seeded["Rotate the staging TLS certificate"];
    const before = await host(`/tasks/${cert}`, credentials.VIKUNJA_TOKEN_OLIVIA);
    const proposed = await mivu(["run", `Close task #${cert}`], credentials.MIVU_ACME_WREN);
    expect(proposed).toMatchObject({ status: "pending_action", steps: [{ tool: "get_tasks_by_id", status: "completed" }, { tool: "post_tasks_by_id", status: "proposed" }] });
    const closed = await mivu(["action", "approve", proposed.actionId], credentials.MIVU_ACME_WREN);
    expect(closed).toMatchObject({ state: "done", method: "POST", receipt: { status: 200, error: null, approvedBy: "wren" } });
    expect(await host(`/tasks/${cert}`, credentials.VIKUNJA_TOKEN_OLIVIA)).toMatchObject({ done: true, title: "Rotate the staging TLS certificate", due_date: before.due_date });

    // Refusal: rory (read-only share) can read the task, and the reviewer approves rory's close,
    // but it runs with rory's token and Vikunja refuses it. The 403 is the receipt.
    const backup = seeded["Verify the nightly database backup"];
    const refused = await mivu(["run", `Close task #${backup}`], credentials.MIVU_ACME_RORY);
    expect(refused).toMatchObject({ status: "pending_action", steps: [{ tool: "get_tasks_by_id", status: "completed" }, { tool: "post_tasks_by_id", status: "proposed" }] });
    const receipt = await mivu(["action", "approve", refused.actionId], credentials.MIVU_ACME_OLIVIA);
    expect(receipt).toMatchObject({ state: "failed", decidedBy: "olivia", receipt: { status: 403, error: "host_denied", approvedBy: "olivia" } });
    expect(receipt.trace.map((entry: { event: string }) => entry.event)).toEqual(["proposed", "approved", "receipt"]);
    expect(await host(`/tasks/${backup}`, credentials.VIKUNJA_TOKEN_OLIVIA)).toMatchObject({ done: false });
  } finally {
    model.stop();
    demo.stdin.end();
    await demo.exited;
  }
}, 180_000);
