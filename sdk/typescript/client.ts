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

export type Capabilities = { version: number; modes: RunRequest["mode"][]; automation: boolean; actions?: boolean };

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
  | { action: "propose" | "activate" | "approve" | "reject" | "deliver" | "reconcile"; input: string };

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

  rejectAction(workspace: string, id: string, note?: string): Promise<PendingAction> {
    return this.request(this.actionPath(workspace, id) + "/reject", note === undefined ? {} : { note });
  }

  reconcileAction(workspace: string, id: string, outcome: "done" | "not_done", check?: string): Promise<PendingAction> {
    return this.request(this.actionPath(workspace, id) + "/reconcile", check === undefined ? { outcome } : { outcome, check });
  }

  private actionPath(workspace: string, id: string) {
    return this.workspacePath(workspace, "actions") + "/" + encodeURIComponent(id);
  }

  private workspacePath(workspace: string, resource: "runs" | "automation" | "actions") {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(workspace)) throw new TypeError("Invalid Mivu workspace ID.");
    return "/v1/workspaces/" + workspace + "/" + resource;
  }

  private async request<T>(path: string, payload?: object, authenticated = true): Promise<T> {
    const headers = new Headers({ Accept: "application/json" });
    if (authenticated) headers.set("Authorization", "Bearer " + this.token);
    if (payload) headers.set("Content-Type", "application/json");
    const response = await fetch(new URL(path, this.origin), {
      method: payload ? "POST" : "GET",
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
