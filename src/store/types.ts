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
};
