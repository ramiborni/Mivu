import { randomUUID } from "node:crypto";
import { clock } from "./clock";
import { deliverEvent, dropDelivery, dueDeliveries, exportedEvents, subscribedDestinations } from "./destinations";
import { ToolError } from "./http-tool";
import { collections, records } from "./records";

/**
 * Changes to Mivu's data that are exported as events, so the host app can keep its own copy wherever it likes. Each is
 * sent to the workspace's destinations that subscribe to it (signed, retried, like 0.4's events) and, in library mode,
 * to listeners registered with `onEvent`.
 */
export { exportedEvents };
export type ExportedEvent = (typeof exportedEvents)[number];

/** One exported change. `subject` is the ID of what changed; `id` is unique to this change. */
export type MivuEvent = { id: string; event: ExportedEvent; workspace: string; subject: string; at: string; data: Record<string, unknown> };

const listeners = new Set<(event: MivuEvent) => unknown>();

/**
 * Calls `listener` with every exported change made in this process, after it is stored. A listener that throws or
 * rejects is ignored: it never fails the change. Returns a function that removes the listener.
 */
export function onEvent(listener: (event: MivuEvent) => unknown) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Events kept for their destinations, so a retry sends exactly what the first attempt sent. */
const outbox = (root: string) => records<MivuEvent>(root, collections.events);
const sending = new Set<Promise<unknown>>();

/**
 * Exports one change. Listeners are called at once. If any destination subscribes, the event is stored and sent in the
 * background, so a slow or failing destination never delays or fails the change; the scheduler retries due sends.
 */
export async function publish(root: string, workspace: string, event: ExportedEvent, subject: string, data: Record<string, unknown>) {
  const record: MivuEvent = { id: randomUUID(), event, workspace, subject, at: new Date(clock.now()).toISOString(), data };
  for (const listener of listeners) {
    try { Promise.resolve(listener(record)).catch(() => undefined); } catch { /* a listener never fails the change */ }
  }
  let names: string[];
  try { names = await subscribedDestinations(root, workspace, event); } catch { return record; }
  if (!names.length) return record;
  await outbox(root).insert(workspace, record.id, record);
  const sent: Promise<unknown> = Promise.all(names.map((name) => send(root, record, name).catch(() => null)))
    .finally(() => sending.delete(sent));
  sending.add(sent);
  return record;
}

/** The delivery ID is fixed per destination and event, so receivers can discard repeats of a retried send. */
function send(root: string, record: MivuEvent, name: string) {
  return deliverEvent(root, record.workspace, name, record.event, record.id, (deliveryId, at) => ({
    deliveryId, event: record.event, workspace: record.workspace, at, eventId: record.id, subject: record.subject,
    occurredAt: record.at, data: record.data }));
}

/** Resends exported events whose retry time has come, with the same payload and delivery ID. */
export async function retryExportedEvents(root: string, workspace: string) {
  const results: Record<string, unknown>[] = [];
  for (const event of exportedEvents) {
    for (const { destination, subject } of await dueDeliveries(root, workspace, event)) {
      const record = await outbox(root).get(workspace, subject);
      if (!record) {
        await dropDelivery(root, workspace, destination, event, subject, "event_not_found");
        continue;
      }
      try { results.push({ eventId: subject, destination, ...(await send(root, record, destination)) }); }
      catch (error) {
        if (!(error instanceof ToolError)) throw error;
        results.push({ eventId: subject, destination, error: error.code });
      }
    }
  }
  return results;
}

/** Workspaces that have stored events, which the scheduler sweeps for due retries. */
export const eventWorkspaces = (root: string) => outbox(root).workspaces();

/** Resolves once every send started so far has finished (tests and short-lived processes). */
export async function settleEvents() {
  while (sending.size) await Promise.all([...sending]);
}
