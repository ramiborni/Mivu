import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode, type Ref } from "react";
import { studio, StudioError, type ActiveSkill, type Connection, type Job, type Overview, type PendingAction, type Proposal, type ProposalDetail, type Replay, type SkillDeployAction, type Step, type Trace } from "./api";
import { CorrectRun, Destinations, DraftingReport, HealthLine, Highlights, JobWrites, RejectForm, ScheduleCard } from "./learning";
import { drawer, drawerClosed, type DrawerEvent } from "./drawer";
import { DraftingJobs, DraftThreshold, factsToDecide, MemoryView, ProposedFacts, RunFacts, SourceCorrections } from "./memory";
import { ago, since, duration, formatMs, Icon, initials, Json, Kbd, Mark, Pill, Dot, Prose } from "./ui";

type View = { kind: "new" } | { kind: "run"; id: string } | { kind: "skills" } | { kind: "skill"; id: string } | { kind: "automations" }
  | { kind: "actions" } | { kind: "action"; id: string } | { kind: "memory" };
type Pending = { question: string; steps: Step[]; error?: string };

const storageKey = "mivu.studio.connections";
const keyOf = (c: Connection) => c.workspace + "/" + c.actor;

function loadConnections(): Connection[] {
  try { return JSON.parse(sessionStorage.getItem(storageKey) ?? "[]"); } catch { return []; }
}

export function App() {
  const [connections, setConnections] = useState<Connection[]>(loadConnections);
  const [activeKey, setActiveKey] = useState<string | null>(() => connections[0] ? keyOf(connections[0]) : null);
  const [connecting, setConnecting] = useState(connections.length === 0);
  const [overview, setOverview] = useState<Overview | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [view, setView] = useState<View>({ kind: "new" });
  const [draft, setDraft] = useState("");
  const [pending, setPending] = useState<Pending | null>(null);
  const [historyOpen, setHistoryOpen] = useState(true);
  const [inspector, setInspector] = useState(false);
  const active = connections.find((c) => keyOf(c) === activeKey) ?? null;
  const [menu, setMenu] = useState(drawerClosed);
  const menuButton = useRef<HTMLButtonElement>(null);
  const sidebar = useRef<HTMLElement>(null);
  const menuEvent = (event: DrawerEvent) => setMenu((state) => drawer(state, event));

  useEffect(() => {
    if (menu.focus === "drawer") sidebar.current?.querySelector<HTMLElement>("button:not(:disabled)")?.focus();
    else if (menu.focus === "menu") menuButton.current?.focus();
  }, [menu]);

  useEffect(() => {
    if (!menu.open) return;
    const onKey = (event: globalThis.KeyboardEvent) => { if (event.key === "Escape") menuEvent("escape"); };
    const wide = window.matchMedia("(min-width: 761px)");
    const onWide = () => { if (wide.matches) menuEvent("wide"); };
    window.addEventListener("keydown", onKey);
    wide.addEventListener("change", onWide);
    return () => { window.removeEventListener("keydown", onKey); wide.removeEventListener("change", onWide); };
  }, [menu.open]);

  useEffect(() => { sessionStorage.setItem(storageKey, JSON.stringify(connections)); }, [connections]);

  const selectedConnection = useRef(active);
  useEffect(() => { selectedConnection.current = active; setDraft(""); setPending(null); setLoadError(null); }, [active]);

  const refresh = useCallback(async () => {
    if (!active) return;
    try {
      const next = await studio.overview(active);
      if (selectedConnection.current !== active) return;
      setOverview(next);
      setLoadError(null);
    } catch (error) {
      if (selectedConnection.current !== active) return;
      setLoadError(error instanceof StudioError ? error.message : "Studio could not load this workspace.");
    }
  }, [active]);

  useEffect(() => {
    setOverview(null);
    setView({ kind: "new" });
    void refresh();
    const timer = setInterval(() => { if (document.visibilityState === "visible") void refresh(); }, 20_000);
    return () => clearInterval(timer);
  }, [refresh]);

  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "n" && active) {
        event.preventDefault();
        setConnecting(false);
        setView({ kind: "new" });
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [active]);

  const ask = async (question: string) => {
    if (!active || (pending && !pending.error)) return;
    setPending({ question, steps: [] });
    setView({ kind: "new" });
    try {
      const trace = await studio.run(active, question, (step) =>
        selectedConnection.current === active && setPending((current) => current && { ...current, steps: [...current.steps, step] }));
      if (selectedConnection.current !== active) return;
      await refresh();
      if (selectedConnection.current !== active) return;
      setPending(null);
      setView((previous) => previous.kind === "new" ? { kind: "run", id: trace.id } : previous);
    } catch (error) {
      if (selectedConnection.current !== active) return;
      setPending((current) => current && { ...current, error: error instanceof Error ? error.message : "The run failed." });
    }
  };

  const connected = (connection: Connection) => {
    setConnections((list) => [...list.filter((c) => keyOf(c) !== keyOf(connection)), connection]);
    setActiveKey(keyOf(connection));
    setConnecting(false);
  };

  const disconnect = (connection: Connection) => {
    const rest = connections.filter((c) => keyOf(c) !== keyOf(connection));
    setConnections(rest);
    setActiveKey(rest[0] ? keyOf(rest[0]) : null);
    if (!rest.length) setConnecting(true);
  };

  const run = view.kind === "run" ? overview?.runs.find((item) => item.id === view.id) : undefined;
  const inRuns = active && !connecting && (view.kind === "run" || view.kind === "new");
  const title = connecting || !active ? "Connect a workspace"
    : view.kind === "skills" ? "Skills" : view.kind === "skill" ? "Skill proposal"
    : view.kind === "automations" ? "Automations" : view.kind === "memory" ? "Memory"
    : view.kind === "actions" ? "Pending actions" : view.kind === "action" ? "Pending action" : run ? "Run " + run.id.slice(0, 8) : pending ? "Current run" : "New run";

  return (
    <div className={"app" + (inRuns && historyOpen && !inspector ? " browse" : "") + (!active ? " welcome" : "") + (inspector && active && !connecting ? " with-inspector" : "") + (menu.open ? " menu-open" : "")}>
      {menu.open && <div className="scrim" aria-hidden="true" onClick={() => menuEvent("outside")} />}
      <Sidebar ref={sidebar} connections={connections} active={active} overview={overview} view={view} pending={pending}
        onClose={() => menuEvent("toggle")} onSelect={(c) => { setActiveKey(keyOf(c)); setConnecting(false); menuEvent("navigate"); }}
        onConnect={() => { setConnecting(true); menuEvent("navigate"); }} onDisconnect={disconnect}
        onView={(next) => {
          if (next.kind === "new") {
            setHistoryOpen(true);
            setInspector(false);
            if (!menu.open) requestAnimationFrame(() => document.getElementById("question")?.focus());
          }
          setConnecting(false);
          setView(next);
          menuEvent("navigate");
        }} />
      <main inert={menu.open} className="main" id="main">
        <header className="topbar">
          <button ref={menuButton} className="icon-button menu-button" onClick={() => menuEvent("toggle")}
            aria-label="Menu" aria-expanded={menu.open} aria-controls="studio-nav">
            <Icon name={menu.open ? "x" : "menu"} />
          </button>
          {!active && <div className="welcome-brand"><Mark />Mivu Studio</div>}
          {inRuns && <button className="icon-button history-toggle" aria-label="Run history" aria-pressed={historyOpen && !inspector}
            onClick={() => { setHistoryOpen(!historyOpen || inspector); setInspector(false); }}><Icon name="panel" /></button>}
          <div className="crumbs">
            {active && !connecting && <span className="crumb-ws"><Icon name="workspace" /><span className="truncate">{active.workspace}</span></span>}
            {active && !connecting && <span className="crumb-sep" aria-hidden="true">/</span>}
            <h1 className="crumb-title" title={title}>{title}</h1>
          </div>
          {!active && <span className="local"><Icon name="shield" size={14} />Local session</span>}
          {active && !connecting && (
            <button className="icon-button panel-toggle" onClick={() => setInspector((open) => !open)}
              aria-pressed={inspector} aria-label={inspector ? "Hide workspace panel" : "Show workspace panel"}>
              <Icon name="panel" />
            </button>
          )}
        </header>
        {loadError && active && !connecting && (
          <div className="banner" role="alert"><Icon name="alert" /><span>{loadError}</span>
            <button className="button ghost small" onClick={() => void refresh()}>Retry</button></div>
        )}
        {connecting || !active ? <Connect onConnected={connected} onCancel={connections.length ? () => setConnecting(false) : undefined} />
          : view.kind === "skills" ? <SkillsView connection={active} overview={overview} onChanged={refresh} onOpen={(id) => setView({ kind: "skill", id })} />
          : view.kind === "memory" ? <MemoryView connection={active} overview={overview} onChanged={refresh} />
          : view.kind === "skill" ? <SkillDetail connection={active} id={view.id} activeSkills={overview?.active ?? []} onDecided={refresh} onBack={() => setView({ kind: "skills" })} />
          : view.kind === "automations" ? <AutomationsView connection={active} overview={overview} onChanged={refresh}
              onOpenRun={(id) => setView({ kind: "run", id })} />
          : view.kind === "actions" ? <ActionsView connection={active} overview={overview} onChanged={refresh}
              onOpen={(id) => setView({ kind: "action", id })} onOpenRun={(id) => setView({ kind: "run", id })} onOpenSkill={(id) => setView({ kind: "skill", id })} />
          : view.kind === "action" ? <ActionDetail connection={active} id={view.id} onChanged={refresh}
              onBack={() => setView({ kind: "actions" })} onOpenRun={(id) => setView({ kind: "run", id })} onOpenSkill={(id) => setView({ kind: "skill", id })} />
          : <Conversation connection={active} onChanged={refresh} draft={draft} onDraft={setDraft} onView={setView} overview={overview} run={run} pending={pending} onAsk={ask} onOpenAction={(id) => setView({ kind: "action", id })} />}
      </main>
      {inspector && active && !connecting && <Inspector overview={overview} onOpenSkill={(id) => setView({ kind: "skill", id })} />}
    </div>
  );
}

function Sidebar(props: {
  ref?: Ref<HTMLElement>; onClose: () => void;
  connections: Connection[]; active: Connection | null; overview: Overview | null; view: View; pending: Pending | null;
  onSelect: (c: Connection) => void; onConnect: () => void; onDisconnect: (c: Connection) => void; onView: (v: View) => void;
}) {
  const { overview, view } = props;
  const [waitingOnly, setWaitingOnly] = useState(false);
  const [filter, setFilter] = useState("");
  useEffect(() => { setFilter(""); setWaitingOnly(false); }, [props.active]);
  const waiting = useMemo(() => new Set(overview?.actions
    .filter((a) => a.state === "pending" || a.state === "uncertain").map((a) => a.runId)), [overview]);
  const history = overview?.runs.filter((run) => (!waitingOnly || waiting.has(run.id)) && (run.question ?? run.mode ?? "").toLowerCase().includes(filter.trim().toLowerCase())) ?? [];
  const pendingSkills = overview?.proposals.filter((p) => p.status === "pending").length ?? 0;
  const waitingJobs = overview?.jobs.filter((j) => j.state === "waiting_approval").length ?? 0;
  const waitingActions = overview?.actions.filter((a) => a.state === "pending" || a.state === "uncertain").length ?? 0;
  const waitingFacts = factsToDecide(overview).length;
  return (
    <nav ref={props.ref} id="studio-nav" className="sidebar" aria-label="Studio">
      <div className="brand"><Mark /><span>Mivu <span className="muted">Studio</span></span><button className="drawer-close icon-button" onClick={props.onClose} aria-label="Close menu"><Icon name="x" /></button></div>
      <div className="browser-title">Runs<span className="count">{overview?.runs.length}</span></div>
      <button className="new-run" onClick={() => props.onView({ kind: "new" })} disabled={!props.active}>
        <Icon name="plus" /><span>New run</span><span className="new-run-keys"><Kbd>Ctrl N</Kbd></span>
      </button>
      <div className="nav-list">
        <NavItem icon="runs" label="Runs" current={view.kind === "new" || view.kind === "run"}
          onClick={() => props.onView({ kind: "new" })} disabled={!props.active} />
        <NavItem icon="inbox" label="Pending actions" current={view.kind === "actions" || view.kind === "action"} badge={waitingActions}
          onClick={() => props.onView({ kind: "actions" })} disabled={!props.active} />
        <NavItem icon="skills" label="Skills" current={view.kind === "skills" || view.kind === "skill"} badge={pendingSkills}
          onClick={() => props.onView({ kind: "skills" })} disabled={!props.active} />
        <NavItem icon="clock" label="Automations" current={view.kind === "automations"} badge={waitingJobs}
          onClick={() => props.onView({ kind: "automations" })} disabled={!props.active} />
        <NavItem icon="memory" label="Memory" current={view.kind === "memory"} badge={waitingFacts}
          onClick={() => props.onView({ kind: "memory" })} disabled={!props.active} />
      </div>

      <div className="section-label workspace-label">
        <span>Workspaces</span>
        <button className="icon-button small" onClick={props.onConnect} aria-label="Connect a workspace"><Icon name="plus" size={14} /></button>
      </div>
      <div className="workspaces">
        {props.connections.map((c) => {
          const selected = props.active && keyOf(c) === keyOf(props.active);
          return (
            <div key={keyOf(c)} className={"workspace" + (selected ? " selected" : "")}>
              <button className="workspace-main" onClick={() => props.onSelect(c)} aria-current={selected ? "true" : undefined}>
                <span className="avatar">{initials(c.workspace)}</span>
                <span className="workspace-text">
                  <span className="workspace-name">{c.workspace}</span>
                  <span className="workspace-meta">{c.actor} · {c.role}</span>
                </span>
              </button>
              <button className="icon-button small reveal" onClick={() => props.onDisconnect(c)} aria-label={"Disconnect " + c.actor + " from " + c.workspace}>
                <Icon name="signOut" size={14} />
              </button>
            </div>
          );
        })}
      </div>

      {props.active && overview && (
        <div className="history">
          <div className="section-label"><span>{waitingOnly ? "Needs review" : "Recent runs"}</span>
            <button className="icon-button small" aria-pressed={waitingOnly} aria-label="Only runs needing review"
              title="Only runs needing review" onClick={() => setWaitingOnly(!waitingOnly)}><Icon name="filter" /></button>
          </div>
          {overview.runs.length > 0 && <label className="search"><Icon name="search" /><input type="search" aria-label="Search runs" placeholder="Search runs" value={filter} onChange={(e) => setFilter(e.target.value)} /></label>}
          <ul className="history-list">
            {props.pending && (
              <li><span className="history-item current"><Dot value={props.pending.error ? "failed" : "running"} /><span className="history-q">{props.pending.question}</span>
                <span className="history-t">{props.pending.error ? "failed" : "now"}</span></span></li>
            )}
            {history.slice(0, 40).map((run) => (
              <li key={run.id}>
                <button className={"history-item" + (view.kind === "run" && view.id === run.id ? " current" : "")}
                  onClick={() => props.onView({ kind: "run", id: run.id })}>
                  <span className={"history-status tone-" + run.status} role="img" aria-label={run.status.replace(/_/g, " ")}><Icon name={run.status === "completed" ? "check" : run.status === "failed" ? "x" : "inbox"} size={14} /></span><span className="history-q" title={run.question}>{run.question ?? run.mode}</span>
                  <span className="history-t">{ago(run.startedAt)}</span>
                </button>
              </li>
            ))}
            {!history.length && !props.pending && <li className="history-empty">{filter || waitingOnly ? "No matching runs" : "No runs yet"}</li>}
          </ul>
        </div>
      )}
      <div className="sidebar-foot"><Icon name="shield" size={14} /><span>Local session</span><span className="mono">127.0.0.1</span></div>
    </nav>
  );
}

function NavItem(props: { icon: "runs" | "skills" | "clock" | "inbox" | "memory"; label: string; current: boolean; count?: number; badge?: number; disabled?: boolean; onClick: () => void }) {
  return (
    <button className={"nav-item" + (props.current ? " current" : "")} onClick={props.onClick} disabled={props.disabled}
      aria-current={props.current ? "page" : undefined}>
      <Icon name={props.icon} /><span>{props.label}</span>
      {props.badge ? <span className="badge" aria-label={props.badge + " waiting"}>{props.badge}</span>
        : props.count !== undefined ? <span className="count">{props.count}</span> : null}
    </button>
  );
}

function Connect({ onConnected, onCancel }: { onConnected: (c: Connection) => void; onCancel?: () => void }) {
  const [workspace, setWorkspace] = useState("");
  const [token, setToken] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const overview = await studio.overview({ workspace: workspace.trim(), token: token.trim() });
      onConnected({ workspace: overview.workspace, token: token.trim(), actor: overview.actor.id, role: overview.actor.role });
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Studio could not connect.");
    } finally { setBusy(false); }
  };
  return (
    <div className="center entry">
      {!onCancel && <div className="intro">
        <Mark />
        <h2>Welcome to Mivu</h2>
        <p>Run your workspace agent with your own permissions.</p>
        <ul>
          <li><Icon name="runs" />Inspect tool calls as they happen.</li>
          <li><Icon name="inbox" />Review each write before it reaches your app.</li>
          <li><Icon name="skills" />Compare skill changes on replay cases.</li>
        </ul>
      </div>}
      <form className="connect" onSubmit={submit}>
        <h2>Connect a workspace</h2>
        <p className="muted">Enter the workspace ID and a member credential configured in <code>.mivu/skill-policy.json</code>.</p>
        <label className="field"><span>Workspace</span>
          <input value={workspace} onChange={(e) => setWorkspace(e.target.value)} placeholder="acme" autoComplete="off" spellCheck={false} required autoFocus />
        </label>
        <label className="field"><span>Credential</span>
          <input value={token} onChange={(e) => setToken(e.target.value)} placeholder="Paste your token" type="password" autoComplete="off" required
            aria-invalid={error ? true : undefined} aria-describedby={error ? "connect-error" : undefined} />
        </label>
        <p className="privacy"><Icon name="shield" size={14} />Credentials stay in this tab.</p>
        {error && <p className="field-error" id="connect-error" role="alert">{error}</p>}
        <div className="row end">
          {onCancel && <button type="button" className="button ghost" onClick={onCancel}>Cancel</button>}
          <button className="button primary" disabled={busy || !workspace.trim() || !token.trim()}>{busy ? "Connecting…" : "Connect workspace"}<Icon name="chevron" /></button>
        </div>
      </form>
    </div>
  );
}

function WorkspaceStart({ overview, onView }: { overview: Overview; onView: (view: View) => void }) {
  const actions = overview.actions.filter((a) => a.state === "pending" || a.state === "uncertain");
  const proposals = overview.proposals.filter((s) => s.status === "pending");
  const jobs = overview.jobs.filter((j) => j.state === "waiting_approval");
  const latest = overview.runs[0];
  return (
    <div className="empty">
      <div className="eyebrow"><Dot value="active" />{overview.workspace} / {overview.actor.id}</div>
      <h2>What should we check?</h2>
      <p className="muted">Ask about {overview.workspace} below. Writes wait for approval.</p>
      <div className="shortcuts">
        {latest && <button onClick={() => onView({ kind: "run", id: latest.id })}>
          <Icon name="runs" /><span>Last run<small>{latest.question ?? latest.mode}</small></span><Icon name="chevron" />
        </button>}
        {actions.length > 0 && <button onClick={() => onView({ kind: "actions" })}>
          <Icon name="inbox" /><span>Review {actions.length} {actions.length === 1 ? "write" : "writes"}<small>{actions[0].operation} · {actions[0].risk} risk</small></span><Icon name="chevron" />
        </button>}
        {proposals.length > 0 && <button onClick={() => onView({ kind: "skill", id: proposals[0].id })}>
          <Icon name="skills" /><span>Review skill<small>{proposals[0].skill} · proposed by {proposals[0].proposedBy}</small></span><Icon name="chevron" />
        </button>}
        {jobs.length > 0 && <button onClick={() => onView({ kind: "automations" })}>
          <Icon name="clock" /><span>Scheduled jobs<small>{jobs.length} waiting for approval</small></span><Icon name="chevron" />
        </button>}
      </div>
      {!latest && !actions.length && !proposals.length && !jobs.length &&
        <div className="row">{overview.tools.map((tool) => <span key={tool} className="chip mono"><Icon name="tool" size={14} />{tool}</span>)}</div>}
    </div>
  );
}

type DraftProps = { draft: string; onDraft: (value: string) => void };

function Conversation({ connection, onChanged, overview, run, pending, onAsk, onOpenAction, onView, ...draft }: DraftProps & { connection: Connection; onChanged: () => Promise<void>; onView: (view: View) => void; overview: Overview | null; run?: Trace; pending: Pending | null; onAsk: (q: string) => void; onOpenAction: (id: string) => void }) {
  const thread = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (thread.current) thread.current.scrollTop = run ? 0 : thread.current.scrollHeight;
  }, [pending?.steps.length, run?.id]);
  return (
    <div className="conversation">
      <div className={"thread" + (!run && !pending ? " center" : "")} ref={thread}>
        <div className="thread-inner">
          {run ? <RunTrace key={run.id} run={run} onOpenAction={onOpenAction}
            correct={<CorrectRun connection={connection} run={run} onDrafted={onChanged} onOpenSkill={(id) => onView({ kind: "skill", id })} />} /> : pending
            ? <PendingRun pending={pending} onOpenAction={onOpenAction} />
            : overview ? <WorkspaceStart overview={overview} onView={onView} /> : <p className="muted">Loading workspace…</p>}
        </div>
      </div>
      <div className="dock"><Composer {...draft} key={overview?.workspace} autoFocus={!run} overview={overview} busy={!!pending && !pending.error} onAsk={onAsk} /></div>
    </div>
  );
}

function Composer({ overview, busy, onAsk, autoFocus, draft: text, onDraft: setText }: DraftProps & { overview: Overview | null; busy: boolean; onAsk: (q: string) => void; autoFocus?: boolean }) {
  const area = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const el = area.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = Math.min(el.scrollHeight, 220) + "px";
  }, [text]);
  const [toolsOpen, setToolsOpen] = useState(false);
  const send = () => {
    const question = text.trim();
    if (!question || busy || !overview) return;
    onAsk(question);
    setText("");
  };
  const onKey = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); send(); }
  };
  return (
    <form className="composer" onSubmit={(e) => { e.preventDefault(); send(); }}>
      {toolsOpen && <div className="tool-summary">
        {overview?.tools.length ? overview.tools.map((tool) => <code key={tool}>{tool}</code>) : "No read tools registered."}
      </div>}
      <label className="sr-only" htmlFor="question">Question</label>
      <textarea id="question" ref={area} rows={1} value={text} onChange={(e) => setText(e.target.value)} onKeyDown={onKey}
        placeholder={busy ? "The agent is working…" : "Ask about this workspace"} autoFocus={autoFocus} maxLength={4096} />
      <div className="composer-bar">
        <div className="chips">
          <button type="button" className="chip tools" aria-expanded={toolsOpen} onClick={() => setToolsOpen(!toolsOpen)}>
            <Icon name="tool" size={14} />{overview?.tools.length ?? "–"} read tools <Icon name="chevron" size={12} />
          </button>
          {overview?.active.map((skill) => (
            <span key={skill.skill} className="chip accent"><Icon name="skills" size={13} />{skill.skill} r{skill.revision}</span>
          ))}
        </div>
        <span className="hint">Shift + Enter for a new line</span>
        <button className="send" disabled={!text.trim() || busy || !overview} aria-label="Run question">
          {busy ? <span className="spinner" aria-hidden="true" /> : <Icon name="arrowUp" />}
        </button>
      </div>
    </form>
  );
}

function RunTrace({ run, onOpenAction, correct }: { run: Trace; onOpenAction: (id: string) => void; correct?: ReactNode }) {
  return (
    <article className="run">
      <div className="question">{run.question}</div>
      <div className="run-meta">
        <Mark /><strong>Mivu</strong><Pill value={run.status} /><span>as {run.actor}</span><span>·</span><span>{since(run.startedAt)}</span>
        {duration(run.startedAt, run.finishedAt) && <><span>·</span><span>{duration(run.startedAt, run.finishedAt)}</span></>}
        {run.skills?.map((s) => <span key={s.skill} className="chip accent small"><Icon name="skills" size={12} />{s.skill} r{s.revision}</span>)}

      </div>
      <RunFacts run={run} />
      <Steps steps={run.steps ?? []} onOpenAction={onOpenAction} />
      {run.status === "pending_action" ? <div className="notice"><Icon name="shield" />Writes require approval. Open the action to check its status.</div>
        : run.status === "completed" && run.answer ? <div className="answer"><Prose text={run.answer} /></div>
        : <Failure code={run.error ?? "failed"} status={run.httpStatus} message={run.message} />}
      {correct}
    </article>
  );
}

function PendingRun({ pending, onOpenAction }: { pending: Pending; onOpenAction: (id: string) => void }) {
  return (
    <article className="run">
      <div className="question">{pending.question}</div>
      <div className="run-meta"><Mark /><strong>Mivu</strong><Pill value={pending.error ? "failed" : "running"} /></div>
      <Steps steps={pending.steps} onOpenAction={onOpenAction} />
      {pending.error ? <Failure code="run_failed" message={pending.error} />
        : <div className="thinking" role="status"><span className="pulse" aria-hidden="true" />
            {pending.steps.length ? "Reading the results…" : "Choosing a tool…"}</div>}
    </article>
  );
}

function Steps({ steps, onOpenAction }: { steps: Step[]; onOpenAction: (id: string) => void }) {
  if (!steps.length) return null;
  return <ol className="steps">{steps.map((step, index) =>
    <StepCard key={index} step={step} onOpenAction={onOpenAction} />)}</ol>;
}

function StepCard({ step, onOpenAction }: { step: Step; onOpenAction: (id: string) => void }) {
  const proposed = step.status === "proposed";
  const [open, setOpen] = useState(proposed);
  const args = Object.entries(step.args).filter(([name]) => name !== "body");
  return (
    <li className={["step", proposed && "proposed", open && "open"].filter(Boolean).join(" ")}>
      <button className="step-head" onClick={() => setOpen(!open)} aria-expanded={open}>
        <span className="step-icon"><Icon name={proposed ? "inbox" : "tool"} /></span>
        <span className="step-tool">{step.tool}</span>
        <span className="step-args">{args.map(([k, v]) => <span key={k}><i>{k}</i>={String(v)}</span>)}</span>
        {step.elapsedMs !== undefined && <span className="elapsed" title="Elapsed since run start, including model time">+{formatMs(step.elapsedMs)}</span>}
        <Pill value={proposed ? "pending" : step.status} label={proposed ? "Proposed" : step.httpStatus ? "HTTP " + step.httpStatus : undefined} />
        <Icon name="chevron" size={14} className="step-chevron" />
      </button>
      {open && <div className="step-body">
        <div className="muted small-text">{proposed && step.args.body !== undefined ? "Proposed request body" : "Arguments"}</div>
        <Json value={proposed && step.args.body !== undefined ? step.args.body : step.args} />
        {!proposed && <><div className="muted small-text">Result</div>
          <Json value={step.status === "completed" ? step.result : { error: step.error, httpStatus: step.httpStatus }} /></>}
      </div>}
      {proposed && step.actionId && <div className="step-foot">
        <button className="button ghost small" onClick={() => onOpenAction(step.actionId!)}>Open pending action<Icon name="chevron" /></button>
      </div>}
    </li>
  );
}

function Failure({ code, status, message }: { code: string; status?: number; message?: string }) {
  const text = message ?? (status === 401 || status === 403 || status === 404 || code === "host_denied"
    ? "The host application refused this request for the acting user."
    : "The run did not finish.");
  return (
    <div className="failure" role="alert"><Icon name="alert" /><div><strong>{code.replace(/_/g, " ")}{status ? " · HTTP " + status : ""}</strong><p>{text}</p></div></div>
  );
}

function SkillsView({ connection, overview, onChanged, onOpen }: { connection: Connection; overview: Overview | null; onChanged: () => Promise<void>; onOpen: (id: string) => void }) {
  if (!overview) return <div className="center muted">Loading…</div>;
  const pending = overview.proposals.filter((p) => p.status === "pending");
  const decided = overview.proposals.filter((p) => p.status !== "pending");
  return (
    <div className="page">
      <ProposalList title="Waiting for review" proposals={pending} onOpen={onOpen} empty="Nothing to review." />
      <section className="block">
        <h2>Active in {overview.workspace}</h2>
        {overview.active.length ? (
          <div className="cards">
            {overview.active.map((skill) => (
              <button key={skill.skill} className="card link" onClick={() => onOpen(skill.proposalId)}>
                <span className="card-title"><Icon name="skills" />{skill.skill}<span className="rev">r{skill.revision}</span></span>
                <span className="card-text">{firstLine(skill.draft)}</span>
                <HealthLine health={overview.health?.find((h) => h.skill === skill.skill)} />
              </button>
            ))}
          </div>
        ) : <p className="muted">No skill is promoted yet. The agent answers with its general behavior.</p>}
      </section>
      <section className="block" aria-label="Automatic drafting">
        <h2>Automatic drafting</h2>
        <DraftThreshold connection={connection} threshold={overview.threshold} onChanged={onChanged} />
      </section>
      <DraftingJobs jobs={overview.draftingJobs} onOpen={onOpen} />
      <ProposalList title="Decided" proposals={decided} onOpen={onOpen} empty="No decisions yet." />
    </div>
  );
}

function ProposalList({ title, proposals, onOpen, empty }: { title: string; proposals: Proposal[]; onOpen: (id: string) => void; empty: string }) {
  return (
    <section className="block">
      <h2>{title}</h2>
      {proposals.length ? (
        <ul className="table">
          {proposals.map((p) => (
            <li key={p.id}>
              <button className="table-row" onClick={() => onOpen(p.id)}>
                <span className="mono">{p.skill}</span>
                <span className="muted">{p.revision ? "r" + p.revision : p.baseRevision ? "edits r" + p.baseRevision : "new skill"}</span>
                <span className="grow muted">{p.correction}</span>
                <span className="muted">{p.proposedBy} · {ago(p.proposedAt)}</span>
                <Pill value={p.status} />
              </button>
            </li>
          ))}
        </ul>
      ) : <p className="muted">{empty}</p>}
    </section>
  );
}

function SkillDetail({ connection, id, activeSkills, onDecided, onBack }: { connection: Connection; id: string; activeSkills: ActiveSkill[]; onDecided: () => Promise<void>; onBack: () => void }) {
  const [skill, setSkill] = useState<ProposalDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => studio.skill(connection, id).then(setSkill, (e) => setError(e.message)), [connection, id]);
  useEffect(() => { void load(); }, [load]);
  const decide = async (approve: boolean) => {
    setBusy(true);
    setError(null);
    try { await studio.decideSkill(connection, id, approve); await load(); await onDecided(); }
    catch (e) { setError(e instanceof Error ? e.message : "The decision failed."); }
    finally { setBusy(false); }
  };
  const deploy = async (action: SkillDeployAction) => {
    setBusy(true);
    setError(null);
    try { await studio.deploySkill(connection, id, action); await load(); await onDecided(); }
    catch (e) { setError(e instanceof Error ? e.message : action === "skill-rollback" ? "The rollback failed." : "The promotion failed."); }
    finally { setBusy(false); }
  };
  if (!skill) return <div className="center muted">{error ?? "Loading…"}</div>;
  const replay = skill.replays[0];
  const reviewer = connection.role === "reviewer";
  const base = activeSkills.find((item) => item.skill === skill.skill && item.revision === skill.baseRevision);
  const isActive = activeSkills.some((a) => a.proposalId === skill.id);
  // The server only promotes on a passed replay of this exact proposal and base, so mirror that here.
  const replayOfDraft = !!replay && replay.proposalId === skill.id && replay.baseRevision === skill.baseRevision
    && (replay.candidateRevision === null || replay.candidateRevision === skill.revision);
  const replayPassed = replayOfDraft && replay.verdict === "passed";
  const promoteBlocked = !reviewer ? "Only a workspace reviewer can promote" : skill.blocked.promote ?? (!replayPassed ? "Promote after a passed replay of this draft" : undefined);
  const learned = skill.drafts.length > 0;
  // A learned proposal carries its own replay evidence (the drafting rounds); the server's gate decides the rest.
  const approveBlocked = !reviewer ? "Only a workspace reviewer can decide" : skill.blocked.approve ?? (!learned && !replayPassed ? "Approve after a passed replay" : null);
  const before = skill.baseDraft ?? base?.draft ?? "";
  return (
    <div className="page">
      <button className="back" onClick={onBack}><Icon name="chevron" size={14} style={{ transform: "rotate(180deg)" }} />All skills</button>
      <div className="detail-head">
        <div>
          <h2 className="detail-title"><span className="mono">{skill.skill}</span><Pill value={skill.status} />
            {skill.proposedBy.startsWith("mivu (") && <span className="chip accent small">Automatic draft</span>}</h2>
          <p className="muted">Proposed by {skill.proposedBy} {since(skill.proposedAt)}{skill.baseRevision ? <>, editing revision {skill.baseRevision}</> : <> as a new skill</>}.
            {skill.decidedBy && <> {skill.status === "approved" ? "Approved" : "Rejected"} by {skill.decidedBy}.</>}</p>
        </div>
        {skill.status === "pending" && (
          <div className="row">
            <button className="button ghost" disabled={busy || !reviewer} onClick={() => decide(false)}
              title={reviewer ? undefined : "Only a workspace reviewer can decide"}><Icon name="x" />Reject skill</button>
            <button className="button primary" disabled={busy || !!approveBlocked} onClick={() => decide(true)}
              title={approveBlocked ?? undefined}>
              <Icon name="check" />Approve skill</button>
          </div>
        )}
        {skill.status === "approved" && !isActive && (
          <div className="row">
            <button className="button primary" disabled={busy || !!promoteBlocked} onClick={() => deploy("skill-promote")} title={promoteBlocked}>
              <Icon name="check" />Promote skill</button>
          </div>
        )}
        {isActive && (
          <div className="row">
            <button className="button ghost" disabled={busy || !reviewer} onClick={() => deploy("skill-rollback")}
              title={reviewer ? "Restore the previous promoted revision" : "Only a workspace reviewer can roll back"}>
              <Icon name="chevron" style={{ transform: "rotate(180deg)" }} />Roll back</button>
          </div>
        )}
      </div>
      {error && <p className="field-error" role="alert">{error}</p>}
      {skill.status === "approved" && !isActive && promoteBlocked && <p className="muted">{promoteBlocked}.</p>}
      {isActive && !reviewer && <p className="muted">This is the active revision. Only a workspace reviewer can roll it back.</p>}
      {skill.status === "pending" && approveBlocked && <p className="muted blocked-note">{approveBlocked}{/[.:]$/.test(approveBlocked) ? "" : "."}</p>}
      {!skill.corrections?.length && <blockquote className="correction">{skill.correction}</blockquote>}
      <Highlights connection={connection} skill={skill} onChanged={async () => { await load(); }} />
      <SourceCorrections connection={connection} skill={skill} onChanged={async () => { await load(); await onDecided(); }} />
      <div className="split">
        <section className="block">
          <h3>{skill.drafts[0]?.revises ? "Changes from r" + skill.drafts[0].revises.revision : base ? "Changes from r" + base.revision : skill.baseRevision ? "Draft" : "New skill"}</h3>
          {skill.baseRevision && !before ? <pre className="draft">{skill.draft}</pre>
            : <DraftDiff before={before} after={skill.draft} />}
        </section>
        <section className="block">
          {skill.drafts[0] && <DraftingReport record={skill.drafts[0]} />}
          {(replay || !learned) && <h3>Replay</h3>}
          {replay ? <ReplayReport replay={replay} /> : learned ? null : (
            <>
              <p className="muted">No replay yet. A reviewer replays the draft on held-out cases before it can be approved.</p>
              <CopyLine label="Replay it" text={`mivu skill replay --workspace ${connection.workspace} ${skill.id} --cases <cases.json>`} />
            </>
          )}
        </section>
      </div>
    </div>
  );
}

/** Keep shared edges and show the changed block without a quadratic diff matrix. */
function DraftDiff({ before, after }: { before: string; after: string }) {
  const old = before ? before.split("\n") : [];
  const next = after.split("\n");
  const limit = Math.min(old.length, next.length);
  let start = 0, end = 0;
  while (start < limit && old[start] === next[start]) start++;
  while (start + end < limit && old.at(-end - 1) === next.at(-end - 1)) end++;
  const lines = (items: string[], sign: string, tone: string) => items.map((line, i) =>
    <span key={i} className={tone}><span>{sign}</span>{line}{"\n"}</span>);
  return (
    <pre className="draft diff">
      {lines(next.slice(0, start), " ", "")}
      {lines(old.slice(start, old.length - end), "−", "removed")}
      {lines(next.slice(start, next.length - end), "+", "added")}
      {lines(next.slice(next.length - end), " ", "")}
    </pre>
  );
}

function ReplayReport({ replay }: { replay: Replay }) {
  const s = replay.summary;
  return (
    <div className="replay">
      <div className="replay-head">
        <Pill value={replay.verdict} />
        <span className="score">without <b>{s.baselinePassed}/{s.caseCount}</b><span aria-hidden="true">→</span>with <b className={s.candidatePassed > s.baselinePassed ? "up" : s.candidatePassed < s.baselinePassed ? "down" : ""}>{s.candidatePassed}/{s.caseCount}</b></span>
        <span className="muted small-text">{replay.model} · {since(replay.recordedAt)}</span>
      </div>
      <ul className="cases">
        {replay.cases.map((c) => <ReplayCaseRow key={c.id} c={c} />)}
      </ul>
    </div>
  );
}

function ReplayCaseRow({ c }: { c: Replay["cases"][number] }) {
  const [open, setOpen] = useState(false);
  const change = !c.baselinePassed && c.candidatePassed ? "improved" : c.baselinePassed && !c.candidatePassed ? "regressed" : "";
  return (
    <li className={"case" + (open ? " open" : "")}>
      <button className="case-head" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
        <Mark2 passed={c.baselinePassed} /><Mark2 passed={c.candidatePassed} />
        <span className="mono">{c.id}</span>
        {change && <Pill value={change === "improved" ? "passed" : "regressed"} label={change} />}
        <Icon name="chevron" size={14} className="step-chevron" />
      </button>
      {open && (
        <div className="case-body">
          <p className="case-q">{c.question}</p>
          <div className="arms">
            <Arm label="Without the draft" arm={c.baseline} />
            <Arm label="With the draft" arm={c.candidate} />
          </div>
        </div>
      )}
    </li>
  );
}

function Mark2({ passed }: { passed: boolean }) {
  return <span role="img" className={"tick tone-" + (passed ? "ok" : "bad")} aria-label={passed ? "passed" : "failed"}><Icon name={passed ? "check" : "x"} size={12} /></span>;
}

function Arm({ label, arm }: { label: string; arm: Replay["cases"][number]["baseline"] }) {
  return (
    <div className="arm">
      <span className="arm-label">{label}</span>
      {arm.answer ? <Prose text={arm.answer} /> : <p className="muted">{arm.error ?? arm.status}</p>}
      {arm.failures.map((f) => <p key={f} className="arm-failure"><Icon name="x" size={12} />{f}</p>)}
    </div>
  );
}

function AutomationsView({ connection, overview, onChanged, onOpenRun }: { connection: Connection; overview: Overview | null; onChanged: () => Promise<void>; onOpenRun: (id: string) => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  if (!overview) return <div className="center muted">Loading…</div>;
  const reviewer = connection.role === "reviewer";
  const questions = new Map(overview.schedules.map((s) => [s.id, s.question]));
  const decide = async (job: Job, approve: boolean) => {
    setBusy(job.id);
    setError(null);
    try { await studio.decideJob(connection, job.id, approve); await onChanged(); }
    catch (e) { setError(e instanceof Error ? e.message : "The decision failed."); }
    finally { setBusy(null); }
  };
  return (
    <div className="page">
      {error && <p className="field-error" role="alert">{error}</p>}
      <section className="block">
        <h2>Schedules</h2>
        {overview.schedules.length ? (
          <ul className="jobs">
            {overview.schedules.map((s) => <ScheduleCard key={s.id} connection={connection} schedule={s} onChanged={onChanged} />)}
          </ul>
        ) : <p className="muted">No schedules. Propose one with <code>mivu automation propose "&lt;question&gt; every 60 minutes"</code>.</p>}
      </section>
      <section className="block">
        <h2>Jobs</h2>
        {overview.jobs.length ? (
          <ul className="jobs">
            {overview.jobs.map((job) => (
              <li key={job.id} className="job">
                <div className="job-head">
                  <Pill value={job.state} />
                  <span className="grow">{questions.get(job.automationId) ?? job.automationId}</span>
                  <span className="muted">{since(job.dueAt)}</span>
                </div>
                {job.notification && <div className="job-note"><Prose text={job.notification} /></div>}
                <JobWrites job={job} />
                <div className="row">
                  {job.runId && <button className="button ghost small" onClick={() => onOpenRun(job.runId!)}>Open run</button>}
                  {job.state === "waiting_approval" && (
                    <>
                      <button className="button ghost small" disabled={!reviewer || busy === job.id} onClick={() => decide(job, false)}>Reject action</button>
                      <button className="button primary small" disabled={!reviewer || busy === job.id} onClick={() => decide(job, true)}>Approve action</button>
                      {!reviewer && <span className="muted">Only a workspace reviewer can decide.</span>}
                    </>
                  )}
                </div>
              </li>
            ))}
          </ul>
        ) : <p className="muted">No jobs yet.</p>}
      </section>
      <Destinations connection={connection} destinations={overview.destinations ?? []} blocked={overview.blocked?.destinations ?? null} onChanged={onChanged} />
    </div>
  );
}

/** Time left before a pending action expires, as "5h 12m left". */
function timeLeft(expiresAt: string, now = Date.now()) {
  const ms = Date.parse(expiresAt) - now;
  if (ms <= 0) return "expired";
  if (ms < 60_000) return "<1m left";
  const minutes = Math.floor(ms / 60_000);
  return (minutes >= 60 ? Math.floor(minutes / 60) + "h " : "") + (minutes % 60) + "m left";
}

function Expiry({ at }: { at: string }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 10_000);
    return () => clearInterval(timer);
  }, []);
  return <time className="expiry" dateTime={at} title={new Date(at).toLocaleString()}><Icon name="clock" size={14} />{timeLeft(at, now)}</time>;
}

function RiskBadge({ risk, reviewerRequired }: { risk: PendingAction["risk"]; reviewerRequired?: boolean }) {
  return <span className={"risk risk-" + risk} title={reviewerRequired ? "A reviewer must approve this operation" : undefined}>
    {risk} risk{reviewerRequired ? " · reviewer" : ""}</span>;
}

function RequestView({ action }: { action: PendingAction }) {
  return (
    <div className="request">
      <div className="request-line"><span className={"method method-" + action.method.toLowerCase()}>{action.method}</span><code className="request-path">{action.path}</code></div>
      {action.body !== null && action.body !== undefined ? <Json value={action.body} limit={Infinity} /> : <p className="muted small-text">No request body.</p>}
    </div>
  );
}

/** Warns that the action repeats an earlier request, e.g. "Same request as 1a2b3c4d, done 2h ago". */
function DuplicateWarning({ action }: { action: PendingAction }) {
  if (!action.duplicates?.length) return null;
  return (
    <p className="duplicate-warning" role="note">
      <Icon name="alert" size={14} />
      <span>Same request as {action.duplicates.map((item, index) => (
        <span key={item.id}>{index ? ", " : ""}<span className="mono">{item.id.slice(0, 8)}</span>
          {item.state === "done" ? ", done " + since(item.at) : item.state === "pending" ? ", pending, proposed " + since(item.at) : ", " + item.state}</span>
      ))}. Check it is not sent twice.</span>
    </p>
  );
}

/** Approve and Reject for a pending action, or Done / Not done for an uncertain one; disabled with the reason when the actor cannot. */
function ActionButtons({ connection, action, onChanged, onError, onOpenSkill }: { connection: Connection; action: PendingAction; onChanged: () => Promise<void>; onError: (m: string | null) => void; onOpenSkill: (id: string) => void }) {
  const [busy, setBusy] = useState(false);
  const [rejecting, setRejecting] = useState(false);
  const act = async (work: () => Promise<unknown>) => {
    setBusy(true);
    onError(null);
    try { await work(); await onChanged(); }
    catch (e) { onError(e instanceof Error ? e.message : "The decision failed."); }
    finally { setBusy(false); }
  };
  if (action.state === "pending" && rejecting) {
    return <RejectForm connection={connection} action={action} onOpenSkill={onOpenSkill} onCancel={() => setRejecting(false)}
      onDone={async () => { setRejecting(false); await onChanged(); }} />;
  }
  if (action.state === "pending") {
    const reason = action.blocked.approve === action.blocked.reject ? action.blocked.approve : [action.blocked.approve, action.blocked.reject].filter(Boolean).join(" ");
    return (
      <div className="action-buttons">
        <div className="row">
          <button className="button ghost small" disabled={busy || !!action.blocked.reject} title={action.blocked.reject ?? undefined}
            onClick={() => setRejecting(true)}><Icon name="x" />Reject…</button>
          <button className="button primary small" disabled={busy || !!action.blocked.approve} title={action.blocked.approve ?? undefined}
            onClick={() => act(() => studio.decideAction(connection, action.id, true))}><Icon name="check" />{busy ? "Sending…" : "Approve and send"}</button>
        </div>
        {reason && <p className="muted small-text blocked-reason">{reason}</p>}
      </div>
    );
  }
  if (action.state === "uncertain") {
    return (
      <div className="action-buttons">
        <div className="row">
          <button className="button ghost small" disabled={busy || !!action.blocked.reconcile} title={action.blocked.reconcile ?? undefined}
            onClick={() => act(() => studio.reconcileAction(connection, action.id, "not_done"))}>Mark not done</button>
          <button className="button primary small" disabled={busy || !!action.blocked.reconcile} title={action.blocked.reconcile ?? undefined}
            onClick={() => act(() => studio.reconcileAction(connection, action.id, "done"))}><Icon name="check" />Mark done</button>
        </div>
        {action.blocked.reconcile && <p className="muted small-text blocked-reason">{action.blocked.reconcile}</p>}
      </div>
    );
  }
  return null;
}

function ActionCard({ connection, action, onChanged, onOpen, onOpenRun, onOpenSkill }: { connection: Connection; action: PendingAction; onChanged: () => Promise<void>; onOpen: () => void; onOpenRun: () => void; onOpenSkill: (id: string) => void }) {
  const [error, setError] = useState<string | null>(null);
  return (
    <li className="action-card">
      <div className="job-head">
        <RiskBadge risk={action.risk} reviewerRequired={action.reviewerRequired} />
        <strong className="mono grow">{action.operation}</strong>
        <Pill value={action.state} />
      </div>
      <RequestView action={action} />
      <DuplicateWarning action={action} />
      <p className="muted small-text action-meta">
        Requested by <strong>{action.requestedBy}</strong> {since(action.createdAt)}
        {action.state === "pending" && <> · <Expiry at={action.expiresAt} /></>}
        {action.receipt && <> · HTTP {action.receipt.status ?? "no response"}</>}
      </p>
      {error && <p className="field-error" role="alert">{error}</p>}
      <div className="row action-row">
        <button className="button ghost small" onClick={onOpenRun} title={action.runId}><Icon name="runs" />Run {action.runId.slice(0, 8)}</button>
        <button className="button ghost small" onClick={onOpen}>Details<Icon name="chevron" size={13} /></button>
        <span className="grow" />
        <ActionButtons connection={connection} action={action} onChanged={onChanged} onError={setError} onOpenSkill={onOpenSkill} />
      </div>
    </li>
  );
}

function ActionsView({ connection, overview, onChanged, onOpen, onOpenRun, onOpenSkill }: { connection: Connection; overview: Overview | null; onChanged: () => Promise<void>; onOpen: (id: string) => void; onOpenRun: (id: string) => void; onOpenSkill: (id: string) => void }) {
  if (!overview) return <div className="center muted">Loading…</div>;
  const groups: [string, PendingAction[], string][] = [
    ["Waiting for approval", overview.actions.filter((a) => a.state === "pending"), "Nothing waiting. When the agent proposes a write, it appears here."],
    ["Uncertain", overview.actions.filter((a) => a.state === "uncertain"), "No uncertain writes. A write is uncertain when the host did not answer; a reviewer reconciles it."],
    ["Decided", overview.actions.filter((a) => a.state !== "pending" && a.state !== "uncertain"), "No decisions yet."],
  ];
  return (
    <div className="page inbox">
      <ProposedFacts connection={connection} overview={overview} onChanged={onChanged} />
      {groups.map(([title, actions, empty]) => (
        <section className="block" key={title} aria-label={title}>
          <h2>{title}{actions.length ? <span className="count inline">{actions.length}</span> : null}</h2>
          {actions.length ? (
            <ul className="jobs">{actions.map((action) => <ActionCard key={action.id} connection={connection} action={action} onChanged={onChanged}
              onOpen={() => onOpen(action.id)} onOpenRun={() => onOpenRun(action.runId)} onOpenSkill={onOpenSkill} />)}</ul>
          ) : <p className="muted">{empty}</p>}
        </section>
      ))}
    </div>
  );
}

const traceLabels = { proposed: "Proposed", approved: "Approved", rejected: "Rejected", expired: "Expired", receipt: "Receipt", reconciled: "Reconciled" } as const;

function ActionDetail({ connection, id, onChanged, onBack, onOpenRun, onOpenSkill }: { connection: Connection; id: string; onChanged: () => Promise<void>; onBack: () => void; onOpenRun: (id: string) => void; onOpenSkill: (id: string) => void }) {
  const [action, setAction] = useState<PendingAction | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => studio.action(connection, id).then(setAction, (e) => setError(e.message)), [connection, id]);
  useEffect(() => { void load(); }, [load]);
  if (!action) return <div className="center muted">{error ?? "Loading…"}</div>;
  return (
    <div className="page">
      <button className="back" onClick={onBack}><Icon name="chevron" size={14} style={{ transform: "rotate(180deg)" }} />All pending actions</button>
      <div className="detail-head">
        <div>
          <h2 className="detail-title"><span className="mono">{action.operation}</span><Pill value={action.state} /><RiskBadge risk={action.risk} reviewerRequired={action.reviewerRequired} /></h2>
          <p className="muted">Requested by {action.requestedBy} {since(action.createdAt)}{action.state === "pending" && <>, <Expiry at={action.expiresAt} /></>}.</p>
        </div>
        <ActionButtons connection={connection} action={action} onChanged={async () => { await load(); await onChanged(); }} onError={setError} onOpenSkill={onOpenSkill} />
      </div>
      <DuplicateWarning action={action} />
      {error && <p className="field-error" role="alert">{error}</p>}
      <div className="split">
        <section className="block">
          <h3>Request</h3>
          <RequestView action={action} />
          <button className="button ghost small" onClick={() => onOpenRun(action.runId)}>Source run {action.runId.slice(0, 8)}</button>
        </section>
        <section className="block">
          <h3>Action timeline</h3>
          <ol className="timeline">
            {action.trace.map((entry, index) => (
              <li key={index} className={"timeline-item event-" + entry.event}>
                <span className="timeline-label">{traceLabels[entry.event]}</span>
                <span className="muted small-text">
                  {"by" in entry && entry.by ? entry.by + " · " : ""}{since(entry.at)}
                  {entry.event === "receipt" && <> · {entry.status ? "HTTP " + entry.status : "no response"}{entry.error ? " · " + entry.error.replace(/_/g, " ") : ""}</>}
                  {entry.event === "reconciled" && <> · {entry.outcome === "done" ? "done" : "not done"}</>}
                </span>
              </li>
            ))}
          </ol>
          {action.note && <blockquote className="correction">{action.note}</blockquote>}
          {action.receipt && <><h3>Receipt</h3><Json value={action.receipt} /></>}
          {action.reconciliation && <><h3>Reconciliation</h3><Json value={action.reconciliation} /></>}
        </section>
      </div>
    </div>
  );
}

function Inspector({ overview, onOpenSkill }: { overview: Overview | null; onOpenSkill: (id: string) => void }) {
  const stats = useMemo(() => {
    const runs = overview?.runs ?? [];
    return { runs: runs.length, failed: runs.filter((r) => r.status === "failed").length };
  }, [overview]);
  return (
    <aside className="inspector" aria-label="Workspace panel">
      {!overview ? <p className="muted">Loading…</p> : (
        <>
          <div className="panel">
            <div className="panel-row"><span className="avatar">{initials(overview.workspace)}</span>
              <div><div className="panel-title">{overview.workspace}</div><div className="muted small-text">{overview.actor.id} · {overview.actor.role}</div></div></div>
            <div className="stats">
              <div><b>{stats.runs}</b><span>runs</span></div>
              <div><b>{stats.failed}</b><span>failed</span></div>
              <div><b>{overview.active.length}</b><span>skills</span></div>
            </div>
          </div>
          <div className="panel">
            <div className="panel-label">Tools</div>
            <ul className="tool-list">{overview.tools.map((t) => <li key={t} className="mono"><Icon name="tool" size={13} />{t}</li>)}</ul>
            <p className="muted small-text">Each call runs with {overview.actor.id}’s own credential. Your app decides what it returns.</p>
          </div>
          <div className="panel">
            <div className="panel-label">Active skills</div>
            {overview.active.length ? overview.active.map((s) => (
              <button key={s.skill} className="skill-link" onClick={() => onOpenSkill(s.proposalId)}>
                <Icon name="skills" size={13} /><span className="mono">{s.skill}</span><span className="rev">r{s.revision}</span>
              </button>
            )) : <p className="muted small-text">None yet.</p>}
          </div>
        </>
      )}
    </aside>
  );
}

function CopyLine({ label, text }: { label: string; text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="copy-line">
      <span className="muted small-text">{label}</span>
      <code>{text}</code>
      <button className="icon-button small" aria-label="Copy command" onClick={() => {
        void navigator.clipboard?.writeText(text).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); });
      }}><Icon name={copied ? "check" : "copy"} size={14} /></button>
    </div>
  );
}

function firstLine(markdown: string) {
  return markdown.split("\n").map((l) => l.replace(/^#+\s*/, "").replace(/\*\*/g, "").trim()).filter(Boolean).slice(1, 2).join(" ")
    || markdown.slice(0, 120);
}
