import type { StoreKind } from "./config";

/** A signed-webhook destination of one workspace, with its secrets. */
export type DestinationRecord = {
  workspace: string; name: string; url: string; events: string[]; allowPrivate: boolean; secret: string;
  previousSecret: string | null;
  /** Epoch milliseconds until which `previousSecret` still signs. */
  previousSecretExpiresAt: number | null;
  createdBy: string; createdAt: string;
};

export type DeliveryState = "pending" | "retrying" | "delivered" | "uncertain" | "failed";

/** One event for one subject to one destination. Its ID is reused on every attempt. */
export type DeliveryRecord = {
  id: string; workspace: string; destination: string; event: string; subject: string; state: DeliveryState;
  attempts: number; lastStatus: number | null; lastError: string | null; lastAttemptAt: string | null;
  /** Epoch milliseconds: when a retrying delivery is next due, or when a claimed attempt's lease ends. */
  nextAttemptAt: number | null;
};

/** A schedule's reviewed destination, and a member's proposed change. `proposed` is "" when the proposal is "none". */
export type ScheduleRouteRecord = { destination: string | null; proposed: string | null; proposedBy: string | null };

export type DestinationRepository = {
  /** The workspace's destinations, by name. */
  list(workspace: string): Promise<DestinationRecord[]>;
  get(workspace: string, name: string): Promise<DestinationRecord | null>;
  /** Adds a destination; false when one with this name already exists. */
  insert(record: DestinationRecord): Promise<boolean>;
  remove(workspace: string, name: string): Promise<void>;
  rotate(workspace: string, name: string, secret: string, previousSecret: string, previousSecretExpiresAt: number): Promise<void>;

  /** The delivery for this destination, event and subject, created as `pending` with `id` if there was none. */
  ensureDelivery(workspace: string, destination: string, event: string, subject: string, id: string): Promise<DeliveryRecord>;
  delivery(id: string): Promise<DeliveryRecord | null>;
  /**
   * Moves a delivery to `next` only if it is still exactly as `expected` (state, attempts and next-attempt time): the
   * claim that keeps two senders from sending the same attempt. True when this caller won.
   */
  claimDelivery(id: string, expected: Pick<DeliveryRecord, "state" | "attempts" | "nextAttemptAt">,
    next: Pick<DeliveryRecord, "state" | "nextAttemptAt">): Promise<boolean>;
  recordAttempt(id: string, fields: Pick<DeliveryRecord, "state" | "attempts" | "lastStatus" | "lastError" | "lastAttemptAt" | "nextAttemptAt">): Promise<void>;
  /** Retrying deliveries of one event, soonest first. */
  retrying(workspace: string, event: string): Promise<Pick<DeliveryRecord, "destination" | "subject" | "nextAttemptAt">[]>;
  /** Ends a retrying delivery as failed with `reason`, without sending. */
  drop(workspace: string, destination: string, event: string, subject: string, reason: string): Promise<void>;

  route(workspace: string, automationId: string): Promise<ScheduleRouteRecord | null>;
  /** Records a member's proposed destination ("" for none), replacing an earlier proposal. */
  proposeRoute(workspace: string, automationId: string, proposed: string, proposedBy: string): Promise<void>;
  /** Makes the pending proposal, if any, the schedule's destination. */
  approveRoute(workspace: string, automationId: string): Promise<void>;
};

/** Everything Mivu keeps, whichever database holds it. Areas move here one at a time. */
export type Store = {
  kind: StoreKind;
  destinations: DestinationRepository;
  actions: ActionRepository;
  automations: AutomationRepository;
};

// ---- Pending actions ----

/** A stored pending action: everything but the history and duplicate states, which are derived when read. */
export type ActionRecord = Omit<import("../pending-actions").PendingAction, "trace" | "duplicates">;
export type ActionState = ActionRecord["state"];
/** The fields a decision, a receipt or a reconciliation changes. */
export type ActionChange = Partial<Pick<ActionRecord, "state" | "decidedBy" | "decidedAt" | "note" | "receipt" | "reconciliation">>;

export type ActionRepository = {
  insert(record: ActionRecord): Promise<void>;
  get(workspace: string, id: string): Promise<ActionRecord | null>;
  /** The workspace's actions, newest first. */
  list(workspace: string): Promise<ActionRecord[]>;
  /** Marks pending actions whose expiry is at or before `now` (an ISO time) as expired. */
  expire(workspace: string, now: string): Promise<void>;
  /**
   * Actions with the same operation, method and path that are pending or executing and not expired at `now`, or done
   * since `doneSince`; oldest first. The caller compares bodies.
   */
  sameRequest(workspace: string, request: Pick<ActionRecord, "operation" | "method" | "path">, now: string, doneSince: string): Promise<ActionRecord[]>;
  /**
   * Applies `change` only if the action is still in `expected.state` (and, with `unexpiredAt`, expires after that ISO
   * time). True when this caller made the change: approvals, rejections, receipts and reconciliations all go through it.
   */
  update(workspace: string, id: string, expected: { state: ActionState; unexpiredAt?: string }, change: ActionChange): Promise<boolean>;
  /** How many of a schedule's actions are pending and not expired at `now`. */
  countPending(workspace: string, automationId: string, now: string): Promise<number>;
};

// ---- Automations ----

export type AutomationStatus = "draft" | "active" | "paused";
export type AutomationRecord = {
  id: string; workspace: string; owner: string; question: string; everyMinutes: number; timezone: "UTC";
  /** `paused`: the schedule stopped itself (see `pausedReason`) and is not run until its owner or a reviewer resumes it. */
  status: AutomationStatus; nextDueAt: number | null;
  pausedReason: string | null; pausedAt: string | null;
  /** The reviewed write allowlist: operations this schedule's runs may propose. Empty means read-only. */
  writes: string[];
  /** The reviewer whose activation approved `writes`; cleared whenever the allowlist changes. */
  writesApprovedBy: string | null; writesApprovedAt: string | null;
};
export type JobState = "running" | "waiting_approval" | "actions_proposed" | "failed" | "approved" | "rejected" | "delivered" | "uncertain";
export type JobRefusal = { operation: string; reason: string };
export type JobRecord = {
  id: string; workspace: string; automationId: string; dueAt: number; state: JobState;
  leaseId: string; leaseUntil: number; runId: string | null; notification: string | null;
  decidedBy: string | null; decidedAt: string | null; receipt: string | null;
  /** Pending actions the job's run proposed through the schedule's allowlist. */
  actionIds: string[];
  /** Writes the run tried that were refused, with why. Nothing was created for them. */
  refusals: JobRefusal[];
};

export type AutomationRepository = {
  insertSchedule(record: AutomationRecord): Promise<void>;
  schedule(workspace: string, id: string): Promise<AutomationRecord | null>;
  /** The workspace's schedules, newest first. */
  schedules(workspace: string): Promise<AutomationRecord[]>;
  /** Applies `change` if the schedule exists and, when `status` is given, has that status. True when it changed. */
  updateSchedule(workspace: string, id: string, status: AutomationStatus | null, change: Partial<Omit<AutomationRecord, "id" | "workspace">>): Promise<boolean>;
  /** The active schedule due soonest at or before `now`, if any. */
  dueSchedule(workspace: string, now: number): Promise<AutomationRecord | null>;
  /** Moves an active schedule's next due time from `from` to `to`; false if another worker already moved it. */
  advanceSchedule(workspace: string, id: string, from: number, to: number): Promise<boolean>;

  /** Adds a job; false when the schedule already has a job for that due time. */
  insertJob(record: JobRecord): Promise<boolean>;
  job(workspace: string, id: string): Promise<JobRecord | null>;
  /** The workspace's jobs, newest first. */
  jobs(workspace: string): Promise<JobRecord[]>;
  /** The running job due soonest whose lease ended at or before `now`, if any. */
  strandedJob(workspace: string, now: number): Promise<JobRecord | null>;
  /** Applies `change` only if the job is in one of `expected.states` (and holds `expected.leaseId`, when given). */
  updateJob(workspace: string, id: string, expected: { states: JobState[]; leaseId?: string }, change: Partial<Omit<JobRecord, "id" | "workspace">>): Promise<boolean>;
  /** Workspaces with an active schedule or a running job, for the scheduler's sweep. */
  scheduledWorkspaces(): Promise<string[]>;

  /** The local fixture destination: the notification it holds for a job, if any. */
  fixtureReceipt(workspace: string, jobId: string): Promise<string | null>;
  /** Stores a notification in the local fixture destination; an existing one is kept. */
  recordFixtureReceipt(workspace: string, jobId: string, notification: string): Promise<void>;
};
