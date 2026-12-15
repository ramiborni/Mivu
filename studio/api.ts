/** Typed calls to Studio's local /api endpoint. Every call carries the workspace credential as a bearer token. */

export type Connection = { workspace: string; token: string; actor: string; role: string };

export type Step = {
  tool: string;
  /** From Studio run start to step completion, including model time. */
  elapsedMs?: number;
  args: Record<string, unknown>;
  status: "completed" | "failed" | "proposed";
  result?: unknown;
  /** Set on a proposed write: the pending action it created, or null when only recorded (replay). */
  actionId?: string | null;
  error?: string;
  httpStatus?: number;
};

/** The Studio actions that change which revision of a skill is active. */
export type SkillDeployAction = "skill-promote" | "skill-rollback";

export type SkillRef = { skill: string; proposalId: string; revision: number };

export type Trace = {
  id: string;
  workspace: string;
  actor: string;
  mode?: string;
  startedAt?: string;
  finishedAt?: string;
  question?: string;
  skills?: SkillRef[];
  status: "completed" | "failed" | "pending_action";
  /** The pending action a write-proposing run ended with. */
  actionId?: string | null;
  answer?: string;
  steps?: Step[];
  error?: string;
  httpStatus?: number;
  /** Why the model could not answer, as its provider reported it. */
  message?: string;
  /** Set in the overview: why the current actor cannot correct this run, or null. */
  blocked?: { correct: string | null };
  /** The remembered facts the run's prompt carried; `now` is each fact's state today ("erased" once its text is gone). */
  memory?: { facts: RunFact[]; leftOut: { user: number; workspace: number } };
};

export type RunFact = { id?: string; scope: FactScope; text?: string; removed?: true; now: FactState | "erased" | "unknown" };

export type FactScope = "user" | "workspace";
export type FactState = "proposed" | "confirmed" | "rejected" | "removed";
export type FactHighlight = { id: string; value: string; source: string; decision: "keep" | "remove" | null; decidedBy: string | null };
/** A remembered fact as Studio shows it, with why the current actor cannot take each step (null when they can). */
export type Fact = {
  id: string; scope: FactScope; userId: string | null; text: string; state: FactState;
  source: { kind: "person" } | { kind: "model"; runId: string } | { kind: "correction"; correctionId: string };
  createdBy: string; createdAt: string; updatedAt: string; highlights?: FactHighlight[];
  blocked: { confirm: string | null; reject: string | null; highlight: string | null; edit: string | null; remove: string | null };
};
export type FactEvent = { event: "added" | "confirmed" | "rejected" | "edited" | "removed"; actor: string; at: string; text?: string };

export type DraftingJob = {
  id: string; skill: string; proposalId: string; correctionIds: string[];
  state: "queued" | "running" | "proposed" | "no_pass" | "failed";
  draftId: string | null; skillProposalId: string | null; error: string | null; message: string | null;
  createdAt: string; finishedAt: string | null;
};

/** A correction a proposal was drafted from, with whether the actor may turn it into a user or workspace fact. */
export type SourceCorrection = {
  id: string; runId: string; source: "run" | "rejection"; correction: string | null; author: string; createdAt: string;
  question: string | null; factId?: string; blocked: { user: string | null; workspace: string | null };
};

export type Proposal = {
  id: string;
  skill: string;
  draft: string;
  correction: string;
  proposedBy: string;
  proposedAt: string;
  baseRevision: number;
  revision: number | null;
  status: "pending" | "approved" | "rejected";
  decidedBy: string | null;
  decidedAt: string | null;
};

export type ActiveSkill = { skill: string; proposalId: string; revision: number; draft: string };

export type Schedule = {
  id: string; owner: string; question: string; everyMinutes: number; status: "draft" | "active" | "paused"; nextDueAt: number | null;
  /** ISO time of the next run, or null while the schedule is not runnable. */
  nextRunAt: string | null;
  pausedReason: string | null; pausedAt: string | null;
  /** The reviewed write allowlist; empty means read-only. */
  writes: string[]; writesApprovedBy: string | null; writesApprovedAt: string | null;
  destination: string | null; proposedDestination: string | null;
  /** Why the current actor cannot resume or run it now, or null. */
  blocked: { resume: string | null; run: string | null };
};

export type JobRefusal = { operation: string; reason: "write_not_allowed" | "over_cap" | "skipped_duplicate" | "schedule_paused" | string };

export type Job = {
  id: string;
  automationId: string;
  dueAt: number;
  state: "running" | "waiting_approval" | "actions_proposed" | "failed" | "approved" | "rejected" | "delivered" | "uncertain";
  runId: string | null;
  notification: string | null;
  decidedBy: string | null;
  decidedAt: string | null;
  receipt: string | null;
  actionIds: string[];
  refusals: JobRefusal[];
};

export type SkillHealth = { skill: string; proposalId: string; revision: number; runs: number; corrections: number;
  /** Corrections on this revision that count toward an automatic draft, and the workspace threshold (0 = off). */
  towardDraft: { corrections: number; threshold: number } };

export type Destination = {
  name: string; url: string; events: ("notification.approved" | "action.waiting" | "skill.drafted")[]; allowPrivate: boolean;
  createdBy: string; createdAt: string; previousSecretExpiresAt: string | null;
};

export type CaseResult = { id: string; question: string; baselinePassed: boolean; candidatePassed: boolean; failures: string[]; judged?: unknown; answer: string | null; inconclusive?: true };
export type Round = {
  draft: string; passed: boolean; violations: string[];
  size: { before: number; after: number; change: number; growth: number | null };
  cases: { fix: CaseResult | null; variations: CaseResult[]; heldOut: { id: string; baselinePassed: boolean; candidatePassed: boolean; regressed: boolean;
    /** Absent on records drafted before held-out failure reasons were kept. */
    failures?: { before: string[]; after: string[] }; error?: { error: string; message: string } }[] };
  cost: { inputTokens: number; outputTokens: number; usd: number | null };
};
/** The improve loop's record for one correction: every round, and the proposal it produced (or none). */
export type DraftRecord = {
  id: string; correctionId: string; status: "proposed" | "no_pass"; proposalId: string | null; skill: string;
  /** Every correction the draft took, when it took more than one (automatic drafts). */
  correctionIds?: string[];
  revises: SkillRef | null; createdBy: string; createdAt: string; model: string; rounds: Round[];
  stopped?: { error: string; message: string };
};
export type Highlight = { id: string; value: string; source: string; decision: "keep" | "remove" | null; decidedBy: string | null };
export type Learning = { proposalId: string; correctionId: string; highlights: Highlight[] };

/** A proposal as Studio shows it, with its replays, drafting rounds, highlights and why the actor cannot act. */
export type ProposalDetail = Proposal & {
  replays: Replay[]; drafts: DraftRecord[]; learning: Learning | null; baseDraft: string | null; corrections: SourceCorrection[];
  blocked: { approve: string | null; promote: string | null; highlight: string | null };
};

/** The result of drafting after a correction: the drafting record, or the error that stopped it (the correction is kept). */
export type Drafted = { draft: DraftRecord } | { draft: null; draftError: { error: string; message: string } };
export type Correction = { id: string; runId: string; correction: string | null; author: string } & Drafted;

export type ReplayArm = { status: string; answer?: string; error?: string; steps?: Step[]; failures: string[] };

export type ReplayCase = {
  id: string;
  question: string;
  baseline: ReplayArm;
  candidate: ReplayArm;
  baselinePassed: boolean;
  candidatePassed: boolean;
};

export type Replay = {
  id: string;
  proposalId: string;
  baseRevision: number | null;
  candidateRevision: number | null;
  verdict: "passed" | "regressed" | "no_improvement" | "failed" | string;
  recordedAt: string;
  model: string;
  host: string;
  summary: { caseCount: number; baselinePassed: number; candidatePassed: number; improved: string[]; regressed: string[] };
  cases: ReplayCase[];
};

export type RiskLevel = "low" | "medium" | "high";

export type ActionTraceEntry =
  | { event: "proposed"; at: string; by: string; runId: string }
  | { event: "approved" | "rejected" | "expired"; at: string; by: string | null }
  | { event: "receipt"; at: string; status: number | null; error: string | null }
  | { event: "reconciled"; at: string; by: string; outcome: "done" | "not_done" };

/** A write the agent proposed, as Studio's API returns it. `blocked` gives the reason the current actor cannot take a step, or null. */
export type PendingAction = {
  id: string; workspace: string; runId: string; operation: string;
  method: "POST" | "PUT" | "PATCH" | "DELETE"; path: string; body: unknown;
  risk: RiskLevel; reviewerRequired: boolean; requestedBy: string;
  state: "pending" | "approved" | "rejected" | "expired" | "executing" | "done" | "failed" | "uncertain";
  createdAt: string; expiresAt: string; decidedBy: string | null; decidedAt: string | null; note: string | null;
  receipt: { status: number | null; response: unknown; error: string | null; approvedBy: string; at: string; idempotencyKey: string | null } | null;
  reconciliation: { outcome: "done" | "not_done"; by: string; at: string; check: { operation: string; response: unknown; error: string | null } | null } | null;
  trace: ActionTraceEntry[];
  /** Earlier actions with the same request (pending, or done in the last 24 hours) when this one was proposed. */
  duplicateOf: string[];
  duplicates: { id: string; state: PendingAction["state"]; at: string }[];
  blocked: { approve: string | null; reject: string | null; reconcile: string | null };
};

export type Overview = {
  workspace: string;
  actor: { id: string; role: string };
  tools: string[];
  proposals: Proposal[];
  active: ActiveSkill[];
  runs: Trace[];
  schedules: Schedule[];
  jobs: Job[];
  actions: PendingAction[];
  health: SkillHealth[];
  /** Proposed and confirmed facts the actor may see. */
  facts: Fact[];
  /** Corrections a skill revision needs before Mivu drafts from them on its own; 0 means off. */
  threshold: number;
  draftingJobs: DraftingJob[];
  /** Empty for members who cannot manage destinations; `blocked.destinations` says why. */
  destinations: Destination[];
  blocked: { destinations: string | null };
};

export class StudioError extends Error {
  constructor(readonly code: string, message: string, readonly status: number) {
    super(message);
  }
}

const messages: Record<string, string> = {
  invalid_workspace: "Workspace IDs use letters, digits, - and _.",
  skill_access_denied: "That credential cannot access this workspace.",
  skill_review_denied: "Only a workspace reviewer can decide this.",
};

async function post(connection: Pick<Connection, "workspace" | "token">, body: Record<string, unknown>) {
  let response: Response;
  try {
    response = await fetch("/api", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + connection.token },
      body: JSON.stringify({ workspace: connection.workspace, ...body }),
    });
  } catch {
    throw new StudioError("offline", "Studio is not reachable. Is `mivu studio` still running?", 0);
  }
  return response;
}

async function call<T>(connection: Pick<Connection, "workspace" | "token">, body: Record<string, unknown>): Promise<T> {
  const response = await post(connection, body);
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    const code = data?.error ?? "request_failed";
    throw new StudioError(code, messages[code] ?? data?.message ?? "The request failed.", response.status);
  }
  return data as T;
}

export const studio = {
  overview: (c: Pick<Connection, "workspace" | "token">) => call<Overview>(c, { action: "overview" }),
  skill: (c: Connection, id: string) => call<ProposalDetail>(c, { action: "skill-show", id }),
  resolveHighlight: (c: Connection, id: string, highlight: string, decision: "keep" | "remove") =>
    call<Learning>(c, { action: "skill-highlight", id, highlight, decision }),
  correctRun: (c: Connection, id: string, correction: string) => call<Correction>(c, { action: "run-correct", id, correction }),
  rejectAction: (c: Connection, id: string, input: { note?: string; suggestedBody?: unknown; draft?: boolean; judge?: boolean }) =>
    call<PendingAction & ({ correctionId?: string } & Partial<Drafted>)>(c, { action: "action-reject", id, ...input }),
  resumeSchedule: (c: Connection, id: string) => call<Schedule>(c, { action: "automation-resume", id }),
  /** Run now: one job at once, as `mivu automation run`; the next due time is unchanged. */
  runSchedule: (c: Connection, id: string) => call<Job>(c, { action: "automation-run", id }),
  addDestination: (c: Connection, input: { name: string; url: string; events: string[] }) =>
    call<Destination & { secret: string }>(c, { action: "destination-add", ...input }),
  rotateDestination: (c: Connection, name: string) => call<Destination & { secret: string }>(c, { action: "destination-rotate", name }),
  removeDestination: (c: Connection, name: string) => call<{ name: string; removed: true }>(c, { action: "destination-remove", name }),
  decideSkill: (c: Connection, id: string, approve: boolean) => call<Proposal>(c, { action: approve ? "skill-approve" : "skill-reject", id }),
  deploySkill: (c: Connection, id: string, action: SkillDeployAction) =>
    call<{ skill: string; proposalId: string; revision: number }>(c, { action, id }),
  action: (c: Connection, id: string) => call<PendingAction>(c, { action: "action-show", id }),
  decideAction: (c: Connection, id: string, approve: boolean) => call<PendingAction>(c, { action: approve ? "action-approve" : "action-reject", id }),
  reconcileAction: (c: Connection, id: string, outcome: "done" | "not_done", check?: string) =>
    call<PendingAction>(c, { action: "action-reconcile", id, outcome, ...(check ? { check } : {}) }),
  decideJob: (c: Connection, id: string, approve: boolean) => call<Job>(c, { action: approve ? "job-approve" : "job-reject", id }),
  /** Every fact the actor may see, removed and rejected ones included. */
  facts: (c: Connection) => call<{ facts: Fact[] }>(c, { action: "memory-list" }),
  addFact: (c: Connection, input: { scope: FactScope; text: string; user?: string }) => call<Fact>(c, { action: "memory-add", ...input }),
  factHistory: (c: Connection, id: string) => call<Fact & { history: FactEvent[] }>(c, { action: "memory-history", id }),
  decideFact: (c: Connection, id: string, confirm: boolean) => call<Fact>(c, { action: confirm ? "memory-confirm" : "memory-reject", id }),
  editFact: (c: Connection, id: string, text: string) => call<Fact>(c, { action: "memory-edit", id, text }),
  removeFact: (c: Connection, id: string) => call<Fact>(c, { action: "memory-remove", id }),
  resolveFactHighlight: (c: Connection, id: string, highlight: string, decision: "keep" | "remove") =>
    call<Fact>(c, { action: "memory-highlight", id, highlight, decision }),
  correctionToFact: (c: Connection, id: string, scope: FactScope, text: string) =>
    call<{ fact: Fact }>(c, { action: "correction-fact", id, scope, text }),
  setThreshold: (c: Connection, threshold: number) => call<{ threshold: number }>(c, { action: "threshold-set", threshold }),

  /** Runs the agent and reports each tool call as it happens. Resolves with the saved trace. */
  async run(c: Connection, question: string, onStep: (step: Step) => void): Promise<Trace> {
    const response = await post(c, { action: "run-stream", question });
    if (!response.ok || !response.body) {
      const data = await response.json().catch(() => null);
      const code = data?.error ?? "request_failed";
      throw new StudioError(code, messages[code] ?? data?.message ?? "The run failed.", response.status);
    }
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += value;
      let newline: number;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (!line.trim()) continue;
        const event = JSON.parse(line);
        if (event.type === "step") onStep(event.step);
        else if (event.type === "trace") return event.trace;
        else if (event.type === "error") throw new StudioError(event.error, event.message, 500);
      }
    }
    throw new StudioError("incomplete_run", "The run ended without a result.", 500);
  },
};
