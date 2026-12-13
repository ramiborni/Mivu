import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { ToolError } from "./http-tool";
import type { replaySkill } from "./skill-replay";

type Replay = Awaited<ReturnType<typeof replaySkill>>;

type Decision = "approved" | "rejected";
type Proposal = {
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

export function openSkillStore(root: string, workspace: string) {
  const db = new Database(join(root, ".mivu", "skills.sqlite"), { create: true });
  try {
    db.run("PRAGMA busy_timeout = 5000");
    db.run(
      "CREATE TABLE IF NOT EXISTS skill_proposals (" +
      "id TEXT PRIMARY KEY, workspace TEXT NOT NULL, skill TEXT NOT NULL, draft TEXT NOT NULL, " +
      "correction TEXT NOT NULL, proposedBy TEXT NOT NULL, proposedAt TEXT NOT NULL, baseRevision INTEGER NOT NULL, " +
      "revision INTEGER, status TEXT NOT NULL DEFAULT 'pending', decidedBy TEXT, decidedAt TEXT, decisionNote TEXT, " +
      "UNIQUE (workspace, skill, revision), " +
      "CHECK ((status = 'pending' AND revision IS NULL AND decidedBy IS NULL AND decidedAt IS NULL) OR " +
      "(status = 'rejected' AND revision IS NULL AND decidedBy IS NOT NULL AND decidedAt IS NOT NULL) OR " +
      "(status = 'approved' AND revision IS NOT NULL AND decidedBy IS NOT NULL AND decidedAt IS NOT NULL)))",
    );
    db.run("CREATE TABLE IF NOT EXISTS skill_replays (" +
      "id TEXT PRIMARY KEY, workspace TEXT NOT NULL, proposalId TEXT NOT NULL, report TEXT NOT NULL)");
    db.run("CREATE TABLE IF NOT EXISTS skill_deployments (" +
      "sequence INTEGER PRIMARY KEY AUTOINCREMENT, workspace TEXT NOT NULL, skill TEXT NOT NULL, " +
      "proposalId TEXT NOT NULL, replayId TEXT NOT NULL, actor TEXT NOT NULL, deployedAt TEXT NOT NULL)");
  } catch (error) {
    db.close();
    throw error;
  }

  function show(id: string) {
    const row = db.query<Proposal, [string, string]>(
      "SELECT * FROM skill_proposals WHERE workspace = ? AND id = ?",
    ).get(workspace, id);
    if (!row) throw new ToolError("skill_proposal_not_found", "No proposal with this ID is visible in the workspace.");
    return row;
  }

  function latestRevision(skill: string) {
    return db.query<{ revision: number }, [string, string]>(
      "SELECT COALESCE(MAX(revision), 0) AS revision FROM skill_proposals WHERE workspace = ? AND skill = ?",
    ).get(workspace, skill)!.revision;
  }

  const propose = db.transaction((skill: string, draft: string, correction: string, actor: string) => {
    const id = randomUUID();
    db.run(
      "INSERT INTO skill_proposals (id, workspace, skill, draft, correction, proposedBy, proposedAt, baseRevision) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      [id, workspace, skill, draft, correction, actor, new Date().toISOString(), latestRevision(skill)],
    );
    return show(id);
  });

  const decide = db.transaction((id: string, decision: Decision, actor: string, note: string | null) => {
    const proposal = show(id);
    if (proposal.status === decision) return proposal;
    if (proposal.status !== "pending") {
      throw new ToolError("skill_already_decided", "The proposal already has a different decision.");
    }
    if (decision === "approved" && latestRevision(proposal.skill) !== proposal.baseRevision) {
      throw new ToolError("stale_skill_proposal", "A newer skill revision exists. Submit a fresh proposal.");
    }
    const revision = decision === "approved" ? proposal.baseRevision + 1 : null;
    db.run(
      "UPDATE skill_proposals SET status = ?, revision = ?, decidedBy = ?, decidedAt = ?, decisionNote = ? " +
      "WHERE workspace = ? AND id = ?",
      [decision, revision, actor, new Date().toISOString(), note, workspace, id],
    );
    return show(id);
  });

  function replays(id: string): Replay[] {
    return db.query<{ report: string }, [string, string]>(
      "SELECT report FROM skill_replays WHERE workspace = ? AND proposalId = ? ORDER BY rowid DESC",
    ).all(workspace, id).map(({ report }) => JSON.parse(report));
  }

  const deploy = db.transaction((id: string, actor: string, rollback = false) => {
    const requested = show(id);
    const previous = db.query<{ proposalId: string }, [string, string]>(
      "SELECT proposalId FROM skill_deployments WHERE workspace = ? AND skill = ? ORDER BY sequence DESC LIMIT 1",
    ).get(workspace, requested.skill);
    if (rollback && previous?.proposalId !== id) throw new ToolError("skill_not_active", "Select the active proposal to roll back.");
    const target = rollback ? db.query<{ proposalId: string }, [string, string, string]>(
      "SELECT proposalId FROM skill_deployments WHERE workspace = ? AND skill = ? AND proposalId <> ? ORDER BY sequence DESC LIMIT 1",
    ).get(workspace, requested.skill, id) : { proposalId: id };
    if (!target) throw new ToolError("skill_no_rollback", "No previous verified revision is available.");
    const proposal = show(target.proposalId);
    if (proposal.status !== "approved" || proposal.revision === null) {
      throw new ToolError("skill_not_approved", "A reviewer must approve this proposal before promotion.");
    }
    const replay = replays(proposal.id)[0];
    const digest = createHash("sha256").update(proposal.draft).digest("hex");
    if (replay?.verdict !== "passed" || replay.workspace !== workspace || replay.proposalId !== proposal.id
      || replay.baseRevision !== proposal.baseRevision || replay.draftSha256 !== digest
      || (replay.candidateRevision !== null && replay.candidateRevision !== proposal.revision)) {
      throw new ToolError("skill_replay_required", "The exact proposal needs a passing replay before promotion.");
    }
    if (previous?.proposalId !== proposal.id) {
      db.run("INSERT INTO skill_deployments (workspace, skill, proposalId, replayId, actor, deployedAt) VALUES (?, ?, ?, ?, ?, ?)",
        [workspace, proposal.skill, proposal.id, replay.id, actor, new Date().toISOString()]);
    }
    return { workspace, skill: proposal.skill, proposalId: proposal.id, revision: proposal.revision, replayId: replay.id };
  });

  return {
    show,
    replays,
    deploy: deploy.immediate,
    active() {
      return db.query<{ skill: string; proposalId: string; revision: number; draft: string }, [string]>(
        "SELECT d.skill, p.id AS proposalId, p.revision, p.draft FROM skill_deployments d " +
        "JOIN skill_proposals p ON p.id = d.proposalId AND p.workspace = d.workspace " +
        "WHERE d.sequence IN (SELECT MAX(sequence) FROM skill_deployments WHERE workspace = ? GROUP BY skill) ORDER BY d.skill",
      ).all(workspace);
    },
    saveReplay(report: Replay) {
      show(report.proposalId);
      db.run("INSERT INTO skill_replays (id, workspace, proposalId, report) VALUES (?, ?, ?, ?)",
        [report.id, workspace, report.proposalId, JSON.stringify(report)]);
    },
    list: () => db.query<Proposal, [string]>(
      "SELECT * FROM skill_proposals WHERE workspace = ? ORDER BY rowid DESC",
    ).all(workspace),
    propose: propose.immediate,
    /** Replaces a pending proposal's draft (a reviewer removing a highlighted value). Earlier replays no longer match it. */
    reviseDraft(id: string, draft: string) {
      if (show(id).status !== "pending") throw new ToolError("skill_already_decided", "Only a pending proposal's draft can change.");
      db.run("UPDATE skill_proposals SET draft = ? WHERE workspace = ? AND id = ? AND status = 'pending'", [draft, workspace, id]);
      return show(id);
    },
    decide: decide.immediate,
    close: () => db.close(),
  };
}
