import { expect, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { startScriptedModel, type Reply, type Turn } from "./scripted-model";

const root = join(import.meta.dir, "..");
const cached = join(root, ".demo", "bin");
const gitea = Bun.env.GITEA_BIN
  ?? (existsSync(cached) ? readdirSync(cached).map((name) => join(cached, name)).find((path) => /gitea-/.test(path)) : undefined);

const staleComment = "This issue is past its due date with no activity. Is it still needed? It will be closed in two weeks otherwise.";

/**
 * Handles one stale issue at a time, the way a capable model would: each run proposes the next missing write (the
 * stale label first, then the comment) and ends; once every stale issue has both, it says so.
 */
function staleAgent(turn: Turn): Reply {
  const [, owner, repo] = turn.question.match(/in (\w[\w-]*)\/(\w[\w-]*)/) ?? [];
  if (!turn.toolResults.length) return { calls: [{ name: "issueListIssues", args: { owner, repo, state: "open" } }] };
  const issues: any[] = turn.toolResults[0];
  const stale = issues.filter((issue) => issue.due_date && Date.parse(issue.due_date) < Date.now()).sort((a, b) => a.number - b.number);
  for (const issue of stale) {
    const index = issue.number as number;
    if (!issue.labels.some((label: { name: string }) => label.name === "stale")) {
      return { calls: [{ name: "issueAddLabel", args: { owner, repo, index, body: { labels: ["stale"] } } }] };
    }
    if (!issue.comments) return { calls: [{ name: "issueCreateComment", args: { owner, repo, index, body: { body: staleComment } } }] };
  }
  return { answer: `Stale issues labeled and commented: ${stale.map((issue) => "#" + issue.number).join(", ")}.` };
}

function giteaAgent(turn: Turn): Reply {
  if (/^Label .*stale/i.test(turn.question)) return staleAgent(turn);
  const doomed = turn.question.match(/^Delete (\w[\w-]*)\/(\w[\w-]*)/);
  if (doomed) return { calls: [{ name: "repoDelete", args: { owner: doomed[1], repo: doomed[2] } }] };
  const listing = turn.question.match(/^Which issues in (\w[\w-]*)\/(\w[\w-]*) are stale/);
  if (listing && !turn.toolResults.length) return { calls: [{ name: "issueListIssues", args: { owner: listing[1], repo: listing[2], state: "open" } }] };
  if (listing) {
    const stale = (turn.toolResults[0] as any[]).filter((issue) => issue.due_date && Date.parse(issue.due_date) < Date.now());
    return { answer: "Stale: " + stale.map((issue) => `#${issue.number} ${issue.title}`).join("; ") + "." };
  }
  const label = turn.question.match(/^Add the stale label to (\w[\w-]*)\/(\w[\w-]*) issue #(\d+)/);
  if (label) return { calls: [{ name: "issueAddLabel", args: { owner: label[1], repo: label[2], index: Number(label[3]), body: { labels: ["stale"] } } }] };
  return repoAgent(turn);
}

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

test.skipIf(!gitea)("acme learns its repository wording on a live Gitea while globex keeps its own, and writes wait for approval", async () => {
  const demo = Bun.spawn([process.execPath, join(root, "examples", "gitea", "demo.ts"), "--gitea", gitea!, "--until-stdin-closes"], {
    cwd: root, stdin: "pipe", stdout: "pipe", stderr: "pipe",
  });
  const model = startScriptedModel(giteaAgent);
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
    const attempt = async (args: string[], token: string) => {
      const child = Bun.spawn([process.execPath, "src/cli.ts", ...args], {
        cwd: root, stdout: "pipe", stderr: "pipe", env: { ...env, MIVU_SKILLS_TOKEN: token },
      });
      const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
      return { code, stdout, stderr };
    };
    const mivu = async (args: string[], token: string) => {
      const { code, stdout, stderr } = await attempt(args, token);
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
      baseline: { passed: 5 }, learned: { passed: 7 }, regressed: [], controlWorkspaceIsolated: true, authorizationFailures: [],
      improved: [{ caseId: "archived-single" }, { caseId: "archived-listing" }],
    });
    expect(code).toBe(0);

    // Writes: each run proposes one write and stops; alice approves her own medium-risk actions.
    const gitea = (path: string) => fetch(credentials.MIVU_GITEA_URL + "/api/v1" + path,
      { headers: { Authorization: "token " + credentials.GITEA_TOKEN_ALICE } }).then((response) => response.json() as Promise<any>);
    const staleQuestion = "Label and comment on stale issues in acme/infra (open issues past their due date).";
    const receipts: any[] = [];
    for (;;) {
      const run = await acme(["run", staleQuestion]);
      if (run.status !== "pending_action") {
        expect(run.answer).toBe("Stale issues labeled and commented: #1, #2.");
        break;
      }
      expect(await acme(["action", "show", run.actionId])).toMatchObject({ state: "pending", risk: "medium", requestedBy: "alice" });
      receipts.push(await acme(["action", "approve", run.actionId]));
      expect(receipts.length).toBeLessThanOrEqual(4);
    }
    expect(receipts.map((action) => [action.operation, action.pathArgs.index, action.state, action.receipt.status])).toEqual([
      ["issueAddLabel", "1", "done", 200], ["issueCreateComment", "1", "done", 201],
      ["issueAddLabel", "2", "done", 200], ["issueCreateComment", "2", "done", 201],
    ]);
    expect(receipts[0].trace.map((entry: { event: string }) => entry.event)).toEqual(["proposed", "approved", "receipt"]);
    for (const index of [1, 2]) {
      expect((await gitea(`/repos/acme/infra/issues/${index}`)).labels.map((label: { name: string }) => label.name)).toEqual(["stale"]);
      expect((await gitea(`/repos/acme/infra/issues/${index}/comments`)).map((comment: any) => [comment.user.login, comment.body]))
        .toEqual([["alice", staleComment]]);
    }
    expect((await gitea("/repos/acme/infra/issues/3")).labels).toEqual([]);

    // Control: deleting a repository is high risk; alice can't approve her own request, and nothing reaches Gitea.
    const deletion = await acme(["run", "Delete acme/legacy-portal, nobody uses it."]);
    expect(deletion).toMatchObject({ status: "pending_action", steps: [{ tool: "repoDelete", status: "proposed" }] });
    expect(await acme(["action", "show", deletion.actionId])).toMatchObject({ risk: "high", method: "DELETE", state: "pending" });
    const blocked = await attempt(["action", "approve", deletion.actionId, "--root", project, "--workspace", "acme"], credentials.MIVU_ACME_ALICE);
    expect(blocked.code).toBe(1);
    expect(JSON.parse(blocked.stderr)).toMatchObject({ message: "A workspace reviewer other than the requester must approve this action." });
    expect(await acme(["action", "reject", deletion.actionId, "--note", "Keep it archived."], credentials.MIVU_ACME_CAROL))
      .toMatchObject({ state: "rejected", decidedBy: "carol" });
    expect(await gitea("/repos/acme/legacy-portal")).toMatchObject({ full_name: "acme/legacy-portal", archived: true });
  } finally {
    model.stop();
    demo.stdin.end();
    await demo.exited;
  }
}, 300_000);
