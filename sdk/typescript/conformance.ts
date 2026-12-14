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
  rejected: await client.rejectAction(workspace, rejectId, "Mention the caller.", { suggestedBody: { text: "Customer called about ord-100." } }),
  conflict: await failure(() => client.approveAction(workspace, rejectId)),
  judged: await failure(() => client.rejectAction(workspace, rejectId, undefined, { judge: true })),
  reconciled: await reviewer.reconcileAction(workspace, env("MIVU_SDK_UNCERTAIN_ACTION"), "done"),
};
const corrected = await client.correctRun(workspace, workflow.id, "Mention the carrier.", false);
const rejection = (await client.corrections(workspace)).find((item) => item.actionId === rejectId)!;
const learning = {
  corrected,
  corrections: (await client.corrections(workspace)).map((item) => item.id),
  shown: await client.correction(workspace, corrected.id),
  drafts: await client.correctionDrafts(workspace, corrected.id),
  rejection,
  suggest: await failure(() => client.suggestCorrection(workspace, rejection.id)),
  draft: await failure(() => client.draftCorrection(workspace, rejection.id)),
  health: await client.skillHealth(workspace),
  highlight: await failure(() => reviewer.resolveHighlight(workspace, "missing", "h1", "keep")),
};
const name = env("MIVU_SDK_DESTINATION");
const added = await reviewer.addDestination(workspace, name, "https://hooks.example.com/mivu", { events: ["notification.approved", "action.waiting"] });
const exists = await failure(() => reviewer.addDestination(workspace, name, "https://hooks.example.com/mivu"));
const listed = (await reviewer.destinations(workspace)).map((item) => item.name);
const rotated = await reviewer.rotateDestination(workspace, name);
const proposed = await client.proposeAutomation(workspace, "What is the status of order ord-100? every 60 minutes", ["noteCreate"]) as { id: string };
const automation = {
  proposed,
  routed: await client.routeAutomation(workspace, proposed.id, name),
  allowed: await reviewer.allowAutomation(workspace, proposed.id, ["noteCreate"]),
  notActive: await failure(() => client.runAutomation(workspace, proposed.id)),
  activated: await reviewer.automation(workspace, { action: "activate", input: proposed.id }),
  notPaused: await failure(() => reviewer.automation(workspace, { action: "resume", input: proposed.id })),
  ran: await client.runAutomation(workspace, proposed.id),
  listed: (await client.automation(workspace, { action: "list" }) as { id: string }[]).find((item) => item.id === proposed.id),
};
const destinations = { added, exists, listed, rotated, removed: await reviewer.removeDestination(workspace, name) };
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
  learning,
  automation,
  destinations,
}));
