import { expect, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { startScriptedModel, type Reply, type Turn } from "./scripted-model";

const root = join(import.meta.dir, "..");
const cached = join(root, ".demo", "bin");
const gitea = Bun.env.GITEA_BIN
  ?? (existsSync(cached) ? readdirSync(cached).map((name) => join(cached, name)).find((path) => /gitea-/.test(path)) : undefined);

/** Follows the acme skill the way a capable model would, so the test checks Mivu rather than a model. */
function repoAgent(turn: Turn): Reply {
  const skilled = turn.system.includes("called **retired**");
  const word = (archived: boolean) => archived ? (skilled ? "retired" : "archived") : "active";
  const tail = (archived: boolean) => archived && skilled ? " Ask #platform-team before reviving it." : "";
  if (!turn.toolResults.length) {
    const org = turn.question.match(/Which (\w+) repositories/)?.[1];
    if (org) return { calls: [{ name: "orgListRepos", args: { org } }] };
    const [, owner, repo] = turn.question.match(/(\w[\w-]*)\/(\w[\w-]*)/) ?? [];
    return { calls: [{ name: "repoGet", args: { owner, repo } }] };
  }
  const result = turn.toolResults[0];
  if (result?.error) return { answer: "I can't access that repository." };
  if (Array.isArray(result)) {
    const names = result.filter((item) => item.archived).map((item) => item.name);
    return { answer: names.length ? `${names.join(", ")} ${names.length === 1 ? "is" : "are"} ${word(true)}.${tail(true)}` : "None." };
  }
  return { answer: `${result.full_name} is ${word(result.archived)} with ${result.open_issues_count} open issues.${tail(result.archived)}` };
}

test.skipIf(!gitea)("acme learns its repository wording on a live Gitea while globex keeps its own", async () => {
  const demo = Bun.spawn([process.execPath, join(root, "examples", "gitea", "demo.ts"), "--gitea", gitea!, "--until-stdin-closes"], {
    cwd: root, stdin: "pipe", stdout: "pipe", stderr: "pipe",
  });
  const model = startScriptedModel(repoAgent);
  try {
    let output = "";
    const reader = demo.stdout.getReader();
    while (!output.includes("Press Ctrl+C")) {
      const chunk = await reader.read();
      if (chunk.done) throw new Error("The Gitea demo stopped: " + output + await new Response(demo.stderr).text());
      output += new TextDecoder().decode(chunk.value);
    }
    reader.releaseLock();
    const project = join(root, ".demo", "gitea", "project");
    const credentials = Object.fromEntries((await Bun.file(join(root, ".demo", "gitea", "env.sh")).text())
      .trim().split("\n").map((line) => line.match(/^export (\w+)='(.*)'$/)!.slice(1)));
    const env = { ...Bun.env, ...credentials, MIVU_MODEL: "gitea-scripted", MIVU_MODEL_BASE_URL: model.url };
    const mivu = async (args: string[], token: string) => {
      const child = Bun.spawn([process.execPath, "src/cli.ts", ...args], {
        cwd: root, stdout: "pipe", stderr: "pipe", env: { ...env, MIVU_SKILLS_TOKEN: token },
      });
      const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
      if (code !== 0) throw new Error(stderr || stdout);
      return JSON.parse(stdout);
    };
    const acme = (args: string[], token = credentials.MIVU_ACME_ALICE) =>
      mivu([...args, "--root", project, "--workspace", "acme"], token);
    const question = "Is acme/legacy-portal still in use?";

    expect(await acme(["run", question])).toMatchObject({ answer: "acme/legacy-portal is archived with 1 open issues.", skills: [] });
    const proposal = await acme(["skill", "propose", "--skill", "repo-status", "--draft", join(root, "examples", "gitea", "skills", "repo-status.md"),
      "--correction", "We call archived repositories retired and send people to #platform-team before reviving one."]);
    const replay = await acme(["skill", "replay", proposal.id, "--cases", join(root, "examples", "gitea", "repo-status-replay.json")],
      credentials.MIVU_ACME_CAROL);
    expect(replay).toMatchObject({ verdict: "passed", summary: { improved: ["archived-single", "archived-listing"], regressed: [] } });
    await acme(["skill", "approve", proposal.id], credentials.MIVU_ACME_CAROL);
    await acme(["skill", "promote", proposal.id], credentials.MIVU_ACME_CAROL);

    const learned = await acme(["run", question]);
    expect(learned).toMatchObject({ answer: "acme/legacy-portal is retired with 1 open issues. Ask #platform-team before reviving it.", skills: [{ skill: "repo-status", revision: 1 }],
      steps: [{ tool: "repoGet", args: { owner: "acme", repo: "legacy-portal" }, status: "completed" }] });
    const globex = await mivu(["run", "Is globex/old-site still in use?", "--root", project, "--workspace", "globex"], credentials.MIVU_GLOBEX_BOB);
    expect(globex).toMatchObject({ answer: "globex/old-site is archived with 0 open issues.", skills: [] });
    const outsider = await acme(["run", "Is acme/billing-api still in use?"], credentials.MIVU_ACME_EVE);
    expect(outsider).toMatchObject({ answer: "I can't access that repository.", steps: [{ status: "failed", httpStatus: 404 }] });

    const evaluation = Bun.spawn([process.execPath, "src/evaluation-cli.ts", "--root", project, "--workspace", "acme",
      "--control-workspace", "globex", "--cases", join(root, "examples", "gitea", "repo-status-evaluation.json"), "--provider-kind", "scripted"],
    { cwd: root, stdout: "pipe", stderr: "pipe", env });
    const [code, stdout] = await Promise.all([evaluation.exited, new Response(evaluation.stdout).text()]);
    const report = JSON.parse(stdout);
    expect(report.summary).toMatchObject({
      baseline: { passed: 3 }, learned: { passed: 5 }, regressed: [], controlWorkspaceIsolated: true, authorizationFailures: [],
      improved: [{ caseId: "archived-single" }, { caseId: "archived-listing" }],
    });
    expect(code).toBe(0);
  } finally {
    model.stop();
    demo.stdin.end();
    await demo.exited;
  }
}, 120_000);
