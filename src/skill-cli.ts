import { parseArgs } from "node:util";
import { ToolError } from "./http-tool";
import { authorizeSkillActor, requireReviewer } from "./skill-policy";
import { openSkillStore } from "./skill-store";
import { replaySkill } from "./skill-replay";
import { listDrafts } from "./skill-drafting";

export const skillUsage = "Usage: mivu skill <propose|list|show|replay|approve|reject|promote|rollback|active|health> --root <project> --workspace <workspace>";
const idPattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

export async function skillCommand(argv: string[]) {
  const [action, ...args] = argv;
  const { values, positionals } = parseArgs({
    args, allowPositionals: true,
    options: {
      root: { type: "string" }, workspace: { type: "string" }, skill: { type: "string" },
      draft: { type: "string" }, correction: { type: "string" }, note: { type: "string" },
      cases: { type: "string" },
    },
  });
  if (!values.root || !values.workspace || !idPattern.test(values.workspace)) {
    throw new ToolError("invalid_command", skillUsage);
  }
  const actor = await authorizeSkillActor(values.root, values.workspace);
  if (action === "propose") {
    const skill = values.skill;
    const correction = values.correction?.trim();
    if (!skill || !idPattern.test(skill) || !correction || correction.length > 4_000
      || !values.draft || positionals.length || values.note !== undefined || values.cases !== undefined) {
      throw new ToolError("invalid_skill_draft", "Supply a skill slug, a Markdown draft file, and a correction of up to 4000 characters.");
    }
    let draft: string;
    try {
      draft = (await Bun.file(values.draft).text()).trim();
    } catch {
      throw new ToolError("invalid_skill_draft", "Unable to read the Markdown draft.");
    }
    if (!draft || draft.length > 16_000 || draft.includes("\0")) {
      throw new ToolError("invalid_skill_draft", "A draft must contain between 1 and 16000 characters of Markdown.");
    }
    const store = openSkillStore(values.root, values.workspace);
    try {
      return store.propose(skill, draft, correction, actor.id);
    } finally {
      store.close();
    }
  }

  const decision = action === "approve" || action === "reject";
  const deployment = action === "promote" || action === "rollback";
  const list = action === "list" || action === "active";
  if (!(decision || deployment || list || action === "show" || action === "replay")
    || positionals.length !== (list ? 0 : 1)
    || values.skill !== undefined || values.draft !== undefined || values.correction !== undefined
    || (values.note !== undefined && (!decision || values.note.length > 4_000))
    || (action === "replay" ? !values.cases : values.cases !== undefined)) {
    throw new ToolError("invalid_command", skillUsage);
  }
  if (decision || deployment) requireReviewer(actor);
  const store = openSkillStore(values.root, values.workspace);
  try {
    if (action === "list") return store.list();
    if (action === "active") return store.active().map(({ draft: _draft, ...revision }) => revision);
    if (deployment) return store.deploy(positionals[0], actor.id, action === "rollback");
    if (action === "show") {
      const proposal = store.show(positionals[0]);
      const replays = store.replays(proposal.id);
      const drafting = listDrafts(values.root, values.workspace, { proposalId: proposal.id })[0];
      return { ...proposal, ...(replays.length ? { replays } : {}), ...(drafting ? { drafting } : {}) };
    }
    if (action === "replay" && values.cases) {
      const proposal = store.show(positionals[0]);
      const report = await replaySkill(values.root, values.workspace, proposal, values.cases);
      store.saveReplay(report);
      return report;
    }
    return store.decide(positionals[0], action === "approve" ? "approved" : "rejected", actor.id, values.note ?? null);
  } finally {
    store.close();
  }
}
