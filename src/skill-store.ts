import { createHash, randomUUID } from "node:crypto";
import { ToolError } from "./http-tool";
import { collections, records, serialized } from "./records";
import { publish } from "./events";
import type { replaySkill } from "./skill-replay";
import type { DocumentRepository } from "./store/types";

type Replay = Awaited<ReturnType<typeof replaySkill>>;

type Decision = "approved" | "rejected";
export type Proposal = {
  id: string;
  workspace: string;
  skill: string;
  draft: string;
  correction: string;
  proposedBy: string;
  proposedAt: string;
  baseRevision: number;
  revision: number | null;
  status: "pending" | Decision;
  decidedBy: string | null;
  decidedAt: string | null;
  decisionNote: string | null;
};
type Deployment = { skill: string; proposalId: string; replayId: string; actor: string; deployedAt: string };

/** Changes that number revisions or move the active revision are made one at a time per workspace. */
const area = "skills";

/** A workspace's skill proposals, their replay reports and the promotions that make a revision active. */
export function openSkillStore(root: string, workspace: string) {
  const proposals = records<Proposal>(root, collections.proposals);
  const replayReports = records<Replay>(root, collections.replays);
  const deployments = records<Deployment>(root, collections.deployments);

  const found = (proposal: Proposal | null | undefined) => {
    if (!proposal) throw new ToolError("skill_proposal_not_found", "No proposal with this ID is visible in the workspace.");
    return proposal;
  };
  const show = async (id: string) => found(await proposals.get(workspace, id));

  const latestRevision = (all: Proposal[], skill: string) => Math.max(0, ...all.filter((item) => item.skill === skill).map((item) => item.revision ?? 0));
  const listed = async <T>(documents: DocumentRepository, collection: string) =>
    (await documents.list<T>(collection, workspace)).map(({ record }) => record);

  /** Replay reports of a proposal, newest first. */
  const replays = async (id: string) => (await replayReports.list(workspace)).filter((report) => report.proposalId === id);

  return {
    show,
    replays,
    list: () => proposals.list(workspace),
    /** The active revision of each skill (its latest promotion), by skill name. */
    async active() {
      const all = await proposals.list(workspace);
      const latest = new Map<string, Deployment>();
      for (const deployment of await deployments.list(workspace)) if (!latest.has(deployment.skill)) latest.set(deployment.skill, deployment);
      return [...latest.values()].sort((a, b) => a.skill.localeCompare(b.skill)).flatMap((deployment) => {
        const proposal = all.find((item) => item.id === deployment.proposalId);
        return proposal ? [{ skill: deployment.skill, proposalId: proposal.id, revision: proposal.revision!, draft: proposal.draft }] : [];
      });
    },
    async propose(skill: string, draft: string, correction: string, actor: string) {
      const proposed = await serialized(root, workspace, area, async (documents) => {
        const proposal: Proposal = { id: randomUUID(), workspace, skill, draft, correction, proposedBy: actor, proposedAt: new Date().toISOString(),
          baseRevision: latestRevision(await listed<Proposal>(documents, collections.proposals), skill), revision: null, status: "pending",
          decidedBy: null, decidedAt: null, decisionNote: null };
        return { writes: [{ op: "insert", collection: collections.proposals, workspace, id: proposal.id, record: proposal }], result: proposal };
      });
      await publish(root, workspace, "skill.decided", proposed.id, { decision: "proposed", proposal: proposed });
      return proposed;
    },
    /** Replaces a pending proposal's draft (a reviewer removing a highlighted value). Earlier replays no longer match it. */
    async reviseDraft(id: string, draft: string) {
      const revised = await proposals.change(workspace, id, (current) => {
        if (current.status !== "pending") throw new ToolError("skill_already_decided", "Only a pending proposal's draft can change.");
        return { ...current, draft };
      });
      return found(revised);
    },
    async decide(id: string, decision: Decision, actor: string, note: string | null) {
      const { proposal: result, changed } = await serialized(root, workspace, area, async (documents) => {
        const all = await listed<Proposal>(documents, collections.proposals);
        const proposal = found(all.find((item) => item.id === id));
        if (proposal.status === decision) return { writes: [], result: { proposal, changed: false } };
        if (proposal.status !== "pending") throw new ToolError("skill_already_decided", "The proposal already has a different decision.");
        if (decision === "approved" && latestRevision(all, proposal.skill) !== proposal.baseRevision) {
          throw new ToolError("stale_skill_proposal", "A newer skill revision exists. Submit a fresh proposal.");
        }
        const decided: Proposal = { ...proposal, status: decision, revision: decision === "approved" ? proposal.baseRevision + 1 : null,
          decidedBy: actor, decidedAt: new Date().toISOString(), decisionNote: note };
        return { writes: [{ op: "put", collection: collections.proposals, workspace, id, record: decided }], result: { proposal: decided, changed: true } };
      });
      if (changed) await publish(root, workspace, "skill.decided", id, { decision, proposal: result });
      return result;
    },
    async saveReplay(report: Replay) {
      await show(report.proposalId);
      await replayReports.insert(workspace, report.id, report);
    },
    async deploy(id: string, actor: string, rollback = false) {
      const { deployed, changed } = await serialized(root, workspace, area, async (documents) => {
        const all = await listed<Proposal>(documents, collections.proposals);
        const requested = found(all.find((item) => item.id === id));
        const history = (await listed<Deployment>(documents, collections.deployments)).filter((item) => item.skill === requested.skill);
        const previous = history[0];
        if (rollback && previous?.proposalId !== id) throw new ToolError("skill_not_active", "Select the active proposal to roll back.");
        const targetId = rollback ? history.find((item) => item.proposalId !== id)?.proposalId : id;
        if (!targetId) throw new ToolError("skill_no_rollback", "No previous verified revision is available.");
        const proposal = found(all.find((item) => item.id === targetId));
        if (proposal.status !== "approved" || proposal.revision === null) {
          throw new ToolError("skill_not_approved", "A reviewer must approve this proposal before promotion.");
        }
        const replay = (await listed<Replay>(documents, collections.replays)).find((report) => report.proposalId === proposal.id);
        const digest = createHash("sha256").update(proposal.draft).digest("hex");
        if (replay?.verdict !== "passed" || replay.workspace !== workspace || replay.proposalId !== proposal.id
          || replay.baseRevision !== proposal.baseRevision || replay.draftSha256 !== digest
          || (replay.candidateRevision !== null && replay.candidateRevision !== proposal.revision)) {
          throw new ToolError("skill_replay_required", "The exact proposal needs a passing replay before promotion.");
        }
        const deployment: Deployment = { skill: proposal.skill, proposalId: proposal.id, replayId: replay.id, actor, deployedAt: new Date().toISOString() };
        const changed = previous?.proposalId !== proposal.id;
        return {
          writes: changed ? [{ op: "insert", collection: collections.deployments, workspace, id: randomUUID(), record: deployment }] : [],
          result: { changed, deployed: { workspace, skill: proposal.skill, proposalId: proposal.id, revision: proposal.revision, replayId: replay.id } },
        };
      });
      if (changed) {
        await publish(root, workspace, "skill.decided", deployed.proposalId, { decision: rollback ? "rolled_back" : "promoted",
          skill: deployed.skill, proposalId: deployed.proposalId, revision: deployed.revision, by: actor });
      }
      return deployed;
    },
  };
}
