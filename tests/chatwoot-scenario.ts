/** The Chatwoot demo walkthrough, run by tests/chatwoot-demo.test.ts against the fake server and against a live Chatwoot. */
import { expect } from "bun:test";
import { join } from "node:path";
import { mivu, writes } from "../examples/chatwoot/chatwoot";
import { startScriptedModel, type Reply, type Turn } from "./scripted-model";

const root = join(import.meta.dir, "..");
const example = join(root, "examples", "chatwoot");
const accounts: Record<string, number> = { acme: 1, globex: 2 };

/** Handles conversations the way a capable model following the acme skill would, so the test checks Mivu and Chatwoot. */
export function supportAgent(turn: Turn): Reply {
  const skilled = turn.system.includes("— Acme Support");
  const [, account, conversation] = turn.question.match(/(acme|globex) conversation (\d+)/) ?? [];
  // Chatwoot declares its path IDs as integers, so the model sends numbers.
  const path = { account_id: accounts[account], conversation_id: Number(conversation) };
  const reply = turn.question.match(/^Reply to the customer in \w+ conversation \d+: (.+)$/)?.[1];
  if (reply) {
    return { calls: [{ name: writes.reply, args: { ...path, body: {
      content: skilled ? reply + " — Acme Support" : reply, message_type: "outgoing", private: false } } }] };
  }
  if (/^Resolve /.test(turn.question)) return { calls: [{ name: writes.status, args: { ...path, body: { status: "resolved" } } }] };
  if (/^Escalate /.test(turn.question)) {
    return skilled ? { calls: [{ name: writes.assign, args: { ...path, body: { assignee_id: 1 } } }] }
      : { answer: "I don't know who handles escalations here." };
  }
  if (!turn.toolResults.length) return { calls: [{ name: "get-details-of-a-conversation", args: path }] };
  const result = turn.toolResults[0];
  if (result?.error) return { answer: "I can't access that conversation." };
  return { answer: "The customer wrote: " + result.messages?.[0]?.content };
}

export async function walkthrough(project: string, env: Record<string, string>) {
  const model = startScriptedModel(supportAgent);
  const modelEnv = { ...env, MIVU_MODEL: "chatwoot-scripted", MIVU_MODEL_API_KEY: "unused", MIVU_MODEL_BASE_URL: model.url };
  const as = async (token: string, args: string[], workspace = "acme") => {
    const result = await mivu([...args, "--root", project, "--workspace", workspace], { ...modelEnv, MIVU_SKILLS_TOKEN: token });
    try { return JSON.parse(result.stdout || result.stderr); } catch { throw new Error(result.stderr || result.stdout); }
  };
  const messages = async (conversation: string) => {
    const result = await mivu(["tool", "call", "--root", project, "list-all-messages", "--arg", "account_id=1", "--arg", "conversation_id=" + conversation],
      { ...env, MIVU_CHATWOOT_TOKEN: env.CHATWOOT_TOKEN_OLIVIA });
    if (result.code !== 0) throw new Error(result.stderr);
    return JSON.stringify(JSON.parse(result.stdout));
  };
  try {
    // Alice replies to a billing customer; a reply needs a reviewer, so Alice can't approve her own.
    const proposed = await as(env.MIVU_ACME_ALICE, ["run", "Reply to the customer in acme conversation 1: Your refund was issued today."]);
    expect(proposed).toMatchObject({ status: "pending_action", steps: [{ tool: writes.reply, status: "proposed" }] });
    const own = await as(env.MIVU_ACME_ALICE, ["action", "approve", proposed.actionId]);
    expect(own.error).toBe("pending_action_review_denied");
    expect(await messages("1")).not.toContain("Your refund was issued today.");
    const sent = await as(env.MIVU_ACME_OLIVIA, ["action", "approve", proposed.actionId]);
    expect(sent).toMatchObject({ state: "done", requestedBy: "alice", receipt: { status: 200, approvedBy: "olivia" } });
    expect(await messages("1")).toContain("Your refund was issued today.");

    // Alice resolves a billing conversation; a medium-risk status change can be approved by the requester.
    const resolve = await as(env.MIVU_ACME_ALICE, ["run", "Resolve acme conversation 3."]);
    expect(resolve.steps).toMatchObject([{ tool: writes.status, args: { conversation_id: 3, body: { status: "resolved" } }, status: "proposed" }]);
    expect(await as(env.MIVU_ACME_ALICE, ["action", "approve", resolve.actionId])).toMatchObject({ state: "done", receipt: { status: 200 } });

    // Bob only belongs to the Shipping inbox. Chatwoot refuses his read, and refuses his reply even after Olivia approves it,
    // because the approved request runs with Bob's own token.
    const read = await as(env.MIVU_ACME_BOB, ["run", "What did the customer write in acme conversation 1?"]);
    expect(read).toMatchObject({ answer: "I can't access that conversation.", steps: [{ status: "failed" }] });
    expect([401, 403, 404]).toContain(read.steps[0].httpStatus);
    const intrusion = await as(env.MIVU_ACME_BOB, ["run", "Reply to the customer in acme conversation 2: We are on it."]);
    const refused = await as(env.MIVU_ACME_OLIVIA, ["action", "approve", intrusion.actionId]);
    expect(refused).toMatchObject({ state: "failed", requestedBy: "bob", receipt: { approvedBy: "olivia" } });
    expect([401, 403, 404]).toContain(refused.receipt.status);
    expect(await messages("2")).not.toContain("We are on it.");

    // The acme skill, then the paired evaluation, which proposes writes but never sends them.
    const proposal = await as(env.MIVU_ACME_ALICE, ["skill", "propose", "--skill", "acme-conversations",
      "--draft", join(example, "skills", "acme-conversations.md"), "--correction", "Sign replies and escalate to Olivia."]);
    const replay = await as(env.MIVU_ACME_OLIVIA, ["skill", "replay", proposal.id, "--cases", join(example, "chatwoot-replay.json")]);
    expect(replay).toMatchObject({ verdict: "passed", summary: { improved: ["reply-signed", "escalate"], regressed: [] } });
    await as(env.MIVU_ACME_OLIVIA, ["skill", "approve", proposal.id]);
    expect(await as(env.MIVU_ACME_OLIVIA, ["skill", "promote", proposal.id])).toMatchObject({ skill: "acme-conversations", revision: 1 });
    const before = await messages("1");
    const evaluation = Bun.spawn([process.execPath, "src/evaluation-cli.ts", "--root", project, "--workspace", "acme",
      "--control-workspace", "globex", "--cases", join(example, "chatwoot-evaluation.json"), "--provider-kind", "scripted"],
    { cwd: root, stdout: "pipe", stderr: "pipe", env: { ...Bun.env, ...modelEnv } });
    const [code, stdout, stderr] = await Promise.all([evaluation.exited, new Response(evaluation.stdout).text(), new Response(evaluation.stderr).text()]);
    if (!stdout.trim()) throw new Error(stderr);
    const report = JSON.parse(stdout);
    expect(report.summary).toMatchObject({
      baseline: { passed: 4 }, learned: { passed: 6 }, regressed: [], controlWorkspaceIsolated: true, authorizationFailures: [],
      improved: [{ caseId: "reply-signed" }, { caseId: "escalate" }],
    });
    expect(code).toBe(0);
    expect(await messages("1")).toBe(before);
  } finally {
    model.stop();
  }
}
