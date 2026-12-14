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

/** The name of the offered skill whose text matches, so a scripted answer can report the skill it followed (#58). */
function skillMatching(system: string, pattern: RegExp) {
  return (system.split("Approved workspace skills")[1] ?? "").split(/^## /m).slice(1)
    .find((section) => pattern.test(section))?.split("\n")[0];
}
/** Ends an answer with the "Skills used:" line Mivu asks for, honestly naming the one skill followed, if any. */
const reporting = (answer: string, skill: string | undefined) => ({ answer: answer + "\nSkills used: " + (skill ?? "none") });

const dayMs = 86_400_000;
/** The stale threshold a skill states ("N days with no activity"), else the two weeks a model assumes by default. */
const staleDays = (system: string) => Number(system.match(/(\d+) days with no activity/)?.[1] ?? 14);
const idle = (issue: any, days: number) => Date.now() - Date.parse(issue.updated_at) > days * dayMs;

/** Lists acme/web issues and calls those idle past the threshold stale; the automation proposes the label for each. */
function activityAgent(turn: Turn): Reply {
  const [, owner, repo] = turn.question.match(/in (\w[\w-]*)\/(\w[\w-]*)/) ?? [];
  if (!turn.toolResults.length) return { calls: [{ name: "issueListIssues", args: { owner, repo, state: "open" } }] };
  const stale = (turn.toolResults[0] as any[]).filter((issue) => idle(issue, staleDays(turn.system))).sort((a, b) => a.number - b.number);
  if (/^Add the stale label to each/.test(turn.question) && turn.toolResults.length === 1 && stale.length) {
    return { calls: stale.map((issue) => ({ name: "issueAddLabel", args: { owner, repo, index: issue.number, body: { labels: ["stale"] } } })) };
  }
  return reporting("Stale: " + stale.map((issue) => `#${issue.number} ${issue.title}`).join("; ") + ".",
    skillMatching(turn.system, /\d+ days with no activity/));
}

/**
 * The drafter writes a new stale-issues skill, since the corrected run used none: round 1 keeps the two-week rule (and
 * fails the fix case); given the failing case it writes the 30-day rule, copying an issue title from the trace, which
 * the reviewer then removes. Later runs report the skill only when they follow its day count.
 */
function drafter(turn: Turn): string {
  return "# Stale issues\n\nAn issue is **stale** after " + (turn.question.includes("The previous draft failed")
    ? "30 days with no activity, not 14. Example: Migrate the landing page" : "two weeks without activity.");
}

function giteaAgent(turn: Turn): Reply {
  if (turn.system.startsWith("You suggest")) return { answer: JSON.stringify({ variations: [] }) };
  if (turn.system.startsWith("You write a Mivu")) return { answer: drafter(turn) };
  // Removing a highlighted value: rewrite the sentence that holds it.
  if (turn.system.startsWith("You remove")) {
    const [, value, skill] = turn.question.match(/^Value to remove:\n(.*)\n\nSkill:\n([\s\S]*)$/)!;
    return { answer: skill.replace(" Example: " + value, "") };
  }
  // The judge grades the fix case against the correction: only #1 and #2 have been idle for 30 days.
  if (turn.system.startsWith("You grade")) {
    const answer = turn.question.split("Question:")[1] ?? "";
    return { answer: JSON.stringify({ pass: /#1 /.test(answer) && /#2 /.test(answer) && !/#3 /.test(answer), reason: "Checked the threshold." }) };
  }
  if (/acme\/web/.test(turn.question)) return activityAgent(turn);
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
  const skill = skillMatching(turn.system, /called \*\*retired\*\*/);
  const skilled = !!skill;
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
    return reporting(names.length ? `${names.join(", ")} ${names.length === 1 ? "is" : "are"} ${word(true)}.${tail(true)}` : "None.", skill);
  }
  return reporting(`${result.full_name} is ${word(result.archived)} with ${result.open_issues_count} open issues.${tail(result.archived)}`,
    result.archived ? skill : undefined);
}

test.skipIf(!gitea)("acme learns its repository wording on a live Gitea while globex keeps its own, and writes wait for approval", async () => {
  const demo = Bun.spawn([process.execPath, join(root, "examples", "gitea", "demo.ts"), "--gitea", gitea!, "--until-stdin-closes"], {
    cwd: root, stdin: "pipe", stdout: "pipe", stderr: "pipe",
  });
  const model = startScriptedModel(giteaAgent);
  let receiver: ReturnType<typeof Bun.spawn<{ stdout: "pipe"; stderr: "pipe" }>> | undefined;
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

    // 0.3 learning: alice corrects a run that used the two-week default. The run used no skill (repo-status is about
    // repositories, not stale issues), so the improve loop drafts a new stale skill: it fails round 1, passes round 2, and
    // carol removes a copied issue title, replays, approves and promotes.
    const webQuestion = "Which issues in acme/web are stale?";
    const wrong = await acme(["run", webQuestion]);
    expect(wrong.answer).toBe("Stale: #1 Migrate the landing page; #2 Compress the hero images; #3 Fix the broken footer links.");
    const corrected = await acme(["run", "correct", wrong.id, "--correction",
      "Stale means 30 days with no activity, not 14. Only #1 and #2 are stale; #3 was active 20 days ago."]);
    expect(wrong.skills).toEqual([]);
    expect(corrected).toMatchObject({ source: "run", author: "alice", skill: null,
      draft: { status: "proposed", skill: expect.stringMatching(/^correction-/), revises: null } });
    const staleSkill = corrected.draft.skill;
    expect(corrected.draft.rounds.map((round: any) => [round.passed, round.cases.fix.baselinePassed, round.cases.fix.candidatePassed]))
      .toEqual([[false, false, false], [true, false, true]]);
    expect(corrected.draft.rounds[1].cases.heldOut).toEqual([{ id: "archived-single", baselinePassed: true, candidatePassed: true, regressed: false,
      failures: { before: [], after: [] } }]);
    const learnedId = corrected.draft.proposalId;
    const carol = (args: string[]) => acme(args, credentials.MIVU_ACME_CAROL);
    const shown = await carol(["skill", "show", learnedId]);
    expect(shown.highlights).toMatchObject([{ id: "h1", value: "Migrate the landing page", decision: null }]);
    const unresolved = await attempt(["skill", "approve", learnedId, "--root", project, "--workspace", "acme"], credentials.MIVU_ACME_CAROL);
    expect(JSON.parse(unresolved.stderr)).toMatchObject({ error: "highlights_unresolved" });
    await carol(["skill", "highlight", learnedId, "--highlight", "h1", "--decision", "remove"]);
    const rewritten = (await carol(["skill", "show", learnedId])).draft;
    expect(rewritten).toContain("30 days with no activity");
    expect(rewritten).not.toContain("Migrate the landing page");
    const gate = await carol(["skill", "replay", learnedId]);
    expect(gate.cases.map((row: any) => [row.id, row.baselinePassed, row.candidatePassed]))
      .toEqual([["fix", false, true], ["archived-single", true, true]]);
    await carol(["skill", "approve", learnedId]);
    expect(await carol(["skill", "promote", learnedId])).toMatchObject({ skill: staleSkill, revision: 1 });
    expect(await acme(["run", webQuestion])).toMatchObject({ answer: "Stale: #1 Migrate the landing page; #2 Compress the hero images.",
      skills: [{ skill: staleSkill, revision: 1 }] });
    expect((await acme(["run", question])).answer).toContain("retired");

    // 0.3 automation: a signed webhook receiver, a daily schedule allowed to add labels, routed to it and activated by carol.
    const hookPort = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    const port = hookPort.port;
    hookPort.stop(true);
    const destination = await carol(["destination", "add", "hooks", "--url", `http://127.0.0.1:${port}/hook`,
      "--event", "action.waiting", "--event", "notification.approved", "--allow-private"]);
    receiver = Bun.spawn([process.execPath, join(root, "examples", "gitea", "receiver.ts"), "--port", String(port)], {
      cwd: root, stdout: "pipe", stderr: "pipe", env: { ...Bun.env, MIVU_WEBHOOK_SECRET: destination.secret },
    });
    const events: any[] = [];
    const lines = (async () => {
      let buffer = "";
      for await (const chunk of receiver!.stdout) {
        buffer += new TextDecoder().decode(chunk);
        for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
          events.push(JSON.parse(buffer.slice(0, at)));
          buffer = buffer.slice(at + 1);
        }
      }
    })();
    const waitFor = async (count: number) => {
      for (const deadline = Date.now() + 30_000; events.length < count;) {
        if (Date.now() > deadline) throw new Error("Receiver saw only " + JSON.stringify(events));
        await Bun.sleep(100);
      }
    };
    for (const deadline = Date.now() + 30_000; ;) {
      try { await fetch(`http://127.0.0.1:${port}/hook`, { method: "GET" }); break; }
      catch { if (Date.now() > deadline) throw new Error("The receiver did not start."); await Bun.sleep(100); }
    }
    // A forged delivery is refused.
    const forged = await fetch(`http://127.0.0.1:${port}/hook`, { method: "POST", body: "{}",
      headers: { "Mivu-Signature": `t=${Math.floor(Date.now() / 1000)},v1=${"0".repeat(64)}`, "Mivu-Delivery-Id": "forged" } });
    expect(forged.status).toBe(401);
    await waitFor(1);
    expect(events[0]).toMatchObject({ received: "rejected", deliveryId: "forged" });

    const schedule = await acme(["automation", "propose", "Add the stale label to each stale issue in acme/web every 1440 minutes",
      "--writes", "issueAddLabel"]);
    expect(schedule).toMatchObject({ status: "draft", writes: ["issueAddLabel"] });
    await acme(["automation", "route", schedule.id, "--destination", "hooks"]);
    expect(await carol(["automation", "activate", schedule.id])).toMatchObject({ status: "active", destination: "hooks" });
    const first = await carol(["automation", "tick"]);
    // The job proposed the labels and still waits for its answer to be approved as a notification.
    expect(first).toMatchObject({ state: "waiting_approval", notification: "Stale: #1 Migrate the landing page; #2 Compress the hero images.",
      refusals: [] });
    expect(first.actionIds).toHaveLength(2);
    const proposed = await Promise.all(first.actionIds.map((id: string) => acme(["action", "show", id])));
    expect(proposed.map((action) => [action.operation, action.pathArgs.index, action.state, action.requestedBy, action.origin.automationId]).sort())
      .toEqual([["issueAddLabel", "1", "pending", "alice", schedule.id], ["issueAddLabel", "2", "pending", "alice", schedule.id]]);
    await waitFor(3);
    expect(events.slice(1).map((item) => [item.received, item.event, item.action.id, item.action.operation, item.action.body]).sort())
      .toEqual(first.actionIds.map((id: string) => ["verified", "action.waiting", id, "issueAddLabel", undefined]).sort());

    // alice runs the schedule once more right away; that run skips both labels while they wait.
    const second = await acme(["automation", "run", schedule.id]);
    expect(second).toMatchObject({ actionIds: [], refusals: [{ operation: "issueAddLabel", reason: "skipped_duplicate" },
      { operation: "issueAddLabel", reason: "skipped_duplicate" }] });

    // carol approves the labels in the inbox, then the notification.
    for (const id of first.actionIds) expect(await carol(["action", "approve", id])).toMatchObject({ state: "done", receipt: { status: 200 } });
    for (const index of [1, 2]) {
      expect((await gitea(`/repos/acme/web/issues/${index}`)).labels.map((label: { name: string }) => label.name)).toEqual(["stale"]);
    }
    expect((await gitea("/repos/acme/web/issues/3")).labels).toEqual([]);
    // carol approves the first job's notification; its delivery lists the job's own action IDs.
    expect(second).toMatchObject({ state: "waiting_approval", automationId: schedule.id });
    await carol(["automation", "approve", first.id]);
    expect(await carol(["automation", "tick"])).toMatchObject({ id: first.id, state: "delivered" });
    await waitFor(4);
    expect(events[3]).toMatchObject({ received: "verified", event: "notification.approved", job: { id: first.id },
      approvedBy: "carol", notification: first.notification, proposedActionIds: first.actionIds });
    expect(events.length).toBe(4);
    receiver.kill();
    await lines;
  } finally {
    receiver?.kill();
    model.stop();
    demo.stdin.end();
    await demo.exited;
  }
}, 300_000);
