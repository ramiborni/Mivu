import { MivuClient, MivuClientError } from "./client";

const env = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(name + " is required.");
  return value;
};
const workspace = env("MIVU_SDK_WORKSPACE");
const client = new MivuClient(env("MIVU_SDK_ORIGIN"), env("MIVU_SDK_TOKEN"));

const rejects = async (action: () => unknown) => {
  try { await action(); return false; } catch (error) { return !(error instanceof MivuClientError); }
};
const failure = async (action: () => Promise<unknown>) => {
  try { await action(); } catch (error) {
    if (error instanceof MivuClientError) return { status: error.status, code: error.code };
    throw error;
  }
  throw new Error("The request unexpectedly succeeded.");
};

const workflow = await client.run(workspace, {
  mode: "workflow", tool: env("MIVU_SDK_TOOL"), args: JSON.parse(env("MIVU_SDK_ARGS")),
});
const reviewer = new MivuClient(env("MIVU_SDK_ORIGIN"), env("MIVU_SDK_REVIEWER_TOKEN"));
const approveId = env("MIVU_SDK_APPROVE_ACTION");
const rejectId = env("MIVU_SDK_REJECT_ACTION");
const actions = {
  pending: (await client.actions(workspace, "pending")).map((action) => action.id),
  shown: await client.action(workspace, approveId),
  approved: await client.approveAction(workspace, approveId, "Approved by the SDK."),
  rejected: await client.rejectAction(workspace, rejectId),
  conflict: await failure(() => client.approveAction(workspace, rejectId)),
  reconciled: await reviewer.reconcileAction(workspace, env("MIVU_SDK_UNCERTAIN_ACTION"), "done"),
};
const native = await client.run(workspace, { mode: "native", question: env("MIVU_SDK_QUESTION") });
console.log(JSON.stringify({
  health: await client.health(),
  capabilities: await client.capabilities(),
  rejected: {
    origin: await rejects(() => new MivuClient("http://example.com", "token")),
    token: await rejects(() => new MivuClient(env("MIVU_SDK_ORIGIN"), "bad token")),
    workspace: await rejects(() => client.runs("../x")),
  },
  denied: await failure(() => client.runs(env("MIVU_SDK_OTHER_WORKSPACE"))),
  invalid: await failure(() => client.automation(workspace, { action: "approve" } as never)),
  workflow,
  native,
  runs: (await client.runs(workspace)).map((run) => run.id),
  automations: await client.automation(workspace, { action: "list" }),
  actions,
}));
