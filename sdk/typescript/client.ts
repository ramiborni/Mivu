export type RunRequest =
  | { mode: "workflow"; tool: string; args: Record<string, string> }
  | { mode: "native"; question: string }
  | { mode: "external"; question: string };

export type RunStep = {
  tool: string;
  args: Record<string, unknown>;
  status: "completed" | "failed";
  result?: unknown;
  error?: string;
  httpStatus?: number;
};

export type RunTrace = {
  id: string;
  workspace: string;
  actor: string;
  mode?: RunRequest["mode"];
  status: "completed" | "failed";
  /** Workflow and external runs. */
  tool?: string;
  args?: Record<string, string>;
  result?: unknown;
  /** Native runs. */
  question?: string;
  answer?: string;
  steps?: RunStep[];
  error?: string;
  httpStatus?: number;
};

export type Capabilities = {
  version: number; modes: RunRequest["mode"][]; automation: boolean; actions?: boolean; corrections?: boolean; skillDrafting?: boolean;
  skillHighlights?: boolean; automationWrites?: boolean; automationLimits?: boolean; destinations?: boolean;
  automationRunNow?: boolean; memory?: boolean; autoDrafting?: boolean;
};

/** A correction recorded from "correct this" on a run or from a rejection with a reason or corrected body. */
export type Correction = {
  id: string; workspace: string; source: "run" | "rejection"; runId: string; actionId: string | null; operation: string | null;
  correction: string | null; suggestedBody: unknown; author: string; createdAt: string; draftRequested: boolean;
  question: string | null; [key: string]: unknown;
};

export type Destination = { name: string; url: string; events: ("notification.approved" | "action.waiting" | "skill.drafted")[]; [key: string]: unknown };
export type DestinationEvent = Destination["events"][number];

export type FactScope = "user" | "workspace";
export type FactState = "proposed" | "confirmed" | "rejected" | "removed";

/** A short fact about a user or the workspace. The server owns its shape; see sdk/README.md. */
export type Fact = {
  id: string; scope: FactScope; userId: string | null; text: string; state: FactState; source: { kind: string; [key: string]: unknown };
  createdBy: string; createdAt: string; updatedAt: string;
  highlights?: { id: string; value: string; source: string; decision: "keep" | "remove" | null; decidedBy: string | null }[];
  [key: string]: unknown;
};
export type FactEvent = { event: "added" | "confirmed" | "rejected" | "edited" | "removed"; actor: string; at: string; text?: string };
export type FactFilter = { scope?: FactScope; user?: string; state?: FactState | "all" };

/** An automatic drafting job, queued when a skill revision reaches the workspace's drafting threshold. */
export type DraftingJob = {
  id: string; workspace: string; skill: string; proposalId: string; correctionIds: string[];
  state: "queued" | "running" | "proposed" | "no_pass" | "failed";
  draftId: string | null; skillProposalId: string | null; error: string | null; message: string | null;
  createdAt: string; finishedAt: string | null; [key: string]: unknown;
};

export type PendingActionState = "pending" | "approved" | "rejected" | "expired" | "executing" | "done" | "failed" | "uncertain";

/** A write the agent proposed. The server owns its shape; see sdk/README.md. */
export type PendingAction = {
  id: string;
  workspace: string;
  runId: string;
  operation: string;
  method: "POST" | "PUT" | "PATCH" | "DELETE";
  path: string;
  body: unknown;
  risk: "low" | "medium" | "high";
  requestedBy: string;
  state: PendingActionState;
  decidedBy: string | null;
  note: string | null;
  receipt: { status: number | null; response: unknown; error: string | null; approvedBy: string } | null;
  reconciliation: { outcome: "done" | "not_done"; by: string } | null;
  /** Earlier actions with the same request that were pending, or done in the last 24 hours, when this one was proposed. */
  duplicateOf: string[];
  duplicates: { id: string; state: PendingActionState; at: string }[];
  [key: string]: unknown;
};

export type AutomationRequest =
  | { action: "list" | "jobs" | "tick" }
  | { action: "activate" | "approve" | "reject" | "deliver" | "reconcile" | "resume" | "run"; input: string }
  | { action: "propose"; input: string; writes?: string[] }
  | { action: "allow"; input: string; writes: string[] }
  | { action: "route"; input: string; destination: string | null };

export class MivuClientError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
    this.name = "MivuClientError";
  }
}

export class MivuClient {
  private readonly origin: URL;

  constructor(origin: string, private readonly token: string) {
    const url = new URL(origin);
    const loopback = url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
    if ((!loopback && url.protocol !== "https:") || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
      throw new TypeError("Use an HTTPS origin or a loopback HTTP origin.");
    }
    if (!token || /[^!-~]/.test(token)) throw new TypeError("Supply a workspace bearer token without whitespace.");
    this.origin = url;
  }

  health(): Promise<{ status: "ok"; version: number }> {
    return this.request("/v1/health", undefined, false);
  }

  capabilities(): Promise<Capabilities> {
    return this.request("/v1/capabilities", undefined, false);
  }

  run(workspace: string, request: RunRequest): Promise<RunTrace> {
    return this.request(this.workspacePath(workspace, "runs"), request);
  }

  runs(workspace: string): Promise<RunTrace[]> {
    return this.request(this.workspacePath(workspace, "runs"));
  }

  automation(workspace: string, request: AutomationRequest): Promise<unknown> {
    return this.request(this.workspacePath(workspace, "automation"), request);
  }

  actions(workspace: string, state?: PendingActionState): Promise<PendingAction[]> {
    const query = state === undefined ? "" : "?state=" + encodeURIComponent(state);
    return this.request(this.workspacePath(workspace, "actions") + query);
  }

  action(workspace: string, id: string): Promise<PendingAction> {
    return this.request(this.actionPath(workspace, id));
  }

  approveAction(workspace: string, id: string, note?: string): Promise<PendingAction> {
    return this.request(this.actionPath(workspace, id) + "/approve", note === undefined ? {} : { note });
  }

  /**
   * A note or suggestedBody records a correction; draft also drafts a skill from it at once. judge (needs a note, no
   * suggestedBody) makes the note the rubric for the write's content.
   */
  rejectAction(workspace: string, id: string, note?: string,
    options: { suggestedBody?: unknown; draft?: boolean; judge?: boolean } = {}): Promise<PendingAction> {
    return this.request(this.actionPath(workspace, id) + "/reject", { ...(note === undefined ? {} : { note }), ...options });
  }

  reconcileAction(workspace: string, id: string, outcome: "done" | "not_done", check?: string): Promise<PendingAction> {
    return this.request(this.actionPath(workspace, id) + "/reconcile", check === undefined ? { outcome } : { outcome, check });
  }

  proposeAutomation(workspace: string, input: string, writes?: string[]): Promise<unknown> {
    return this.automation(workspace, writes === undefined ? { action: "propose", input } : { action: "propose", input, writes });
  }

  allowAutomation(workspace: string, id: string, writes: string[]): Promise<unknown> {
    return this.automation(workspace, { action: "allow", input: id, writes });
  }

  /** Proposes where the schedule's notifications go; null means the local fixture. Applies when a reviewer activates. */
  routeAutomation(workspace: string, id: string, destination: string | null): Promise<unknown> {
    return this.automation(workspace, { action: "route", input: id, destination });
  }

  /** Runs one job of an active schedule now; refused with automation_not_active when it is a draft or paused. Owner or reviewer. */
  runAutomation(workspace: string, id: string): Promise<unknown> {
    return this.automation(workspace, { action: "run", input: id });
  }

  /** "Correct this" on a run; drafts a skill unless draft is false. */
  correctRun(workspace: string, runId: string, correction: string, draft?: boolean): Promise<Correction> {
    return this.request(this.workspacePath(workspace, "runs") + "/" + encodeURIComponent(runId) + "/correct",
      draft === undefined ? { correction } : { correction, draft });
  }

  corrections(workspace: string): Promise<Correction[]> {
    return this.request(this.workspacePath(workspace, "corrections"));
  }

  correction(workspace: string, id: string): Promise<Correction> {
    return this.request(this.correctionPath(workspace, id));
  }

  suggestCorrection(workspace: string, id: string): Promise<unknown> {
    return this.request(this.correctionPath(workspace, id) + "/suggest", {});
  }

  /** with names other corrections on the same skill revision to draft from together. */
  draftCorrection(workspace: string, id: string, accept?: string[], withIds?: string[]): Promise<unknown> {
    return this.request(this.correctionPath(workspace, id) + "/draft",
      { ...(accept === undefined ? {} : { accept }), ...(withIds === undefined ? {} : { with: withIds }) });
  }

  /** Turns a correction into a fact: a user fact about the run's requester, or (reviewer) a workspace fact. */
  correctionToFact(workspace: string, id: string, scope: FactScope, text: string): Promise<{ correction: Correction; fact: Fact }> {
    return this.request(this.correctionPath(workspace, id) + "/fact", { scope, text });
  }

  correctionDrafts(workspace: string, id: string): Promise<unknown[]> {
    return this.request(this.correctionPath(workspace, id) + "/drafts");
  }

  skillHealth(workspace: string): Promise<unknown[]> {
    return this.request(this.workspacePath(workspace, "skills") + "/health");
  }

  resolveHighlight(workspace: string, proposalId: string, highlightId: string, decision: "keep" | "remove"): Promise<unknown> {
    return this.request(this.workspacePath(workspace, "skills") + "/" + encodeURIComponent(proposalId) + "/highlights/"
      + encodeURIComponent(highlightId), { decision });
  }

  /** Lists the facts the caller may see, newest first; by default proposed and confirmed ones. */
  memory(workspace: string, filter: FactFilter = {}): Promise<Fact[]> {
    const query = new URLSearchParams(Object.entries(filter).filter(([, value]) => value !== undefined) as [string, string][]).toString();
    return this.request(this.workspacePath(workspace, "memory") + (query ? "?" + query : ""));
  }

  /** A person's fact is confirmed at once when the caller may confirm it, otherwise proposed. */
  addFact(workspace: string, scope: FactScope, text: string, user?: string): Promise<Fact> {
    return this.request(this.workspacePath(workspace, "memory"), user === undefined ? { scope, text } : { scope, text, user });
  }

  fact(workspace: string, id: string): Promise<Fact & { history: FactEvent[] }> {
    return this.request(this.factPath(workspace, id));
  }

  confirmFact(workspace: string, id: string): Promise<Fact> {
    return this.request(this.factPath(workspace, id) + "/confirm", {});
  }

  rejectFact(workspace: string, id: string): Promise<Fact> {
    return this.request(this.factPath(workspace, id) + "/reject", {});
  }

  removeFact(workspace: string, id: string): Promise<Fact> {
    return this.request(this.factPath(workspace, id) + "/remove", {});
  }

  editFact(workspace: string, id: string, text: string): Promise<Fact> {
    return this.request(this.factPath(workspace, id) + "/edit", { text });
  }

  resolveFactHighlight(workspace: string, id: string, highlightId: string, decision: "keep" | "remove"): Promise<Fact> {
    return this.request(this.factPath(workspace, id) + "/highlights/" + encodeURIComponent(highlightId), { decision });
  }

  /** Erases every fact about a user, history included. The user or a reviewer. */
  eraseUserFacts(workspace: string, userId: string): Promise<{ userId: string; erased: string[] }> {
    return this.request(this.workspacePath(workspace, "memory") + "/users/" + encodeURIComponent(userId), undefined, true, "DELETE");
  }

  draftThreshold(workspace: string): Promise<{ threshold: number }> {
    return this.request(this.workspacePath(workspace, "skills") + "/threshold");
  }

  /** A whole number from 0 (off) to 20. Reviewer. */
  setDraftThreshold(workspace: string, threshold: number): Promise<{ threshold: number; updatedBy: string }> {
    return this.request(this.workspacePath(workspace, "skills") + "/threshold", { threshold });
  }

  draftingJobs(workspace: string): Promise<DraftingJob[]> {
    return this.request(this.workspacePath(workspace, "drafting-jobs"));
  }

  destinations(workspace: string): Promise<Destination[]> {
    return this.request(this.workspacePath(workspace, "destinations"));
  }

  /** The reply carries the signing secret; it is shown only here and on rotate. */
  addDestination(workspace: string, name: string, url: string, options: { events?: DestinationEvent[]; allowPrivate?: boolean } = {}):
    Promise<Destination & { secret: string }> {
    return this.request(this.workspacePath(workspace, "destinations"), { name, url, ...options });
  }

  removeDestination(workspace: string, name: string): Promise<{ name: string; removed: true }> {
    return this.request(this.destinationPath(workspace, name), undefined, true, "DELETE");
  }

  rotateDestination(workspace: string, name: string): Promise<Destination & { secret: string }> {
    return this.request(this.destinationPath(workspace, name) + "/rotate", {});
  }

  private correctionPath(workspace: string, id: string) {
    return this.workspacePath(workspace, "corrections") + "/" + encodeURIComponent(id);
  }

  private factPath(workspace: string, id: string) {
    return this.workspacePath(workspace, "memory") + "/" + encodeURIComponent(id);
  }

  private destinationPath(workspace: string, name: string) {
    return this.workspacePath(workspace, "destinations") + "/" + encodeURIComponent(name);
  }

  private actionPath(workspace: string, id: string) {
    return this.workspacePath(workspace, "actions") + "/" + encodeURIComponent(id);
  }

  private workspacePath(workspace: string, resource: "runs" | "automation" | "actions" | "corrections" | "skills" | "destinations"
    | "memory" | "drafting-jobs") {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(workspace)) throw new TypeError("Invalid Mivu workspace ID.");
    return "/v1/workspaces/" + workspace + "/" + resource;
  }

  private async request<T>(path: string, payload?: object, authenticated = true, method = payload ? "POST" : "GET"): Promise<T> {
    const headers = new Headers({ Accept: "application/json" });
    if (authenticated) headers.set("Authorization", "Bearer " + this.token);
    if (payload) headers.set("Content-Type", "application/json");
    const response = await fetch(new URL(path, this.origin), {
      method,
      headers,
      body: payload ? JSON.stringify(payload) : undefined,
      redirect: "error",
      signal: AbortSignal.timeout(90_000),
    });
    let result: any;
    try { result = await response.json(); }
    catch { throw new MivuClientError(response.status, "invalid_response", "Mivu returned invalid JSON."); }
    if (!response.ok) {
      throw new MivuClientError(response.status, result?.error ?? "request_failed", result?.message ?? "Mivu request failed.");
    }
    return result as T;
  }
}
