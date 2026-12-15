// 0.4 controls: remembered facts (the Memory page, proposed facts in the inbox, the facts a run used), the automatic
// drafting threshold and jobs, and the corrections a proposal was drafted from. Every control calls Studio's /api,
// which uses the same core functions as `mivu memory` and `mivu correction`, and shows a blocked control with the reason.
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { studio, type Connection, type DraftingJob, type Fact, type FactEvent, type FactScope, type Overview, type ProposalDetail,
  type SourceCorrection, type Trace } from "./api";
import { ago, Icon, Pill, since } from "./ui";

const factLimit = 280;
const message = (error: unknown, fallback: string) => error instanceof Error ? error.message : fallback;

/** Who a fact is about and where it came from, in one line. */
function factOrigin(fact: Fact) {
  const about = fact.scope === "workspace" ? "Workspace" : "About " + fact.userId;
  const from = fact.source.kind === "model" ? "proposed by the agent in run " + fact.source.runId.slice(0, 8)
    : fact.source.kind === "correction" ? "from a correction by " + fact.createdBy : "added by " + fact.createdBy;
  return about + " · " + from + " · " + ago(fact.createdAt);
}

/** One fact with the steps the actor may take: resolve highlights, confirm or reject, edit, remove, and its history. */
export function FactItem({ connection, fact, onChanged }: { connection: Connection; fact: Fact; onChanged: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(fact.text);
  const [history, setHistory] = useState<FactEvent[] | null>(null);
  const act = async (step: () => Promise<unknown>, fallback: string) => {
    setBusy(true);
    setError(null);
    try { await step(); await onChanged(); return true; }
    catch (e) { setError(message(e, fallback)); return false; }
    finally { setBusy(false); }
  };
  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (await act(() => studio.editFact(connection, fact.id, text.trim()), "The fact was not edited.")) setEditing(false);
  };
  const toggleHistory = async () => {
    if (history) { setHistory(null); return; }
    try { setHistory((await studio.factHistory(connection, fact.id)).history); }
    catch (e) { setError(message(e, "The history did not load.")); }
  };
  const open = (fact.highlights ?? []).filter((item) => !item.decision);
  const live = fact.state === "proposed" || fact.state === "confirmed";
  return (
    <li className={"fact" + (fact.state === "proposed" ? " proposed" : "") + (live ? "" : " gone")}>
      <div className="fact-head">
        {editing ? null : <p className="fact-text">{fact.text}</p>}
        <Pill value={fact.state} />
      </div>
      <p className="muted small-text fact-origin">{factOrigin(fact)}</p>
      {editing && (
        <form className="fact-form" onSubmit={save}>
          <label className="field"><span>Fact</span>
            <textarea value={text} onChange={(e) => setText(e.target.value)} maxLength={factLimit} rows={2} autoFocus disabled={busy} />
          </label>
          <div className="row end">
            <button type="button" className="button ghost small" disabled={busy} onClick={() => { setEditing(false); setText(fact.text); setError(null); }}>Cancel</button>
            <button className="button primary small" disabled={busy || !text.trim() || text.trim() === fact.text}>Save</button>
          </div>
        </form>
      )}
      {fact.state === "proposed" && open.length > 0 && (
        <div className="fact-highlights" aria-label="Values copied from the run">
          <p className="muted small-text">These values came from tool results. Keep or remove each before confirming.</p>
          <ul className="jobs">
            {open.map((item) => (
              <li key={item.id} className="highlight">
                <code className="highlight-value">{item.value}</code>
                <span className="muted small-text grow">from {item.source}</span>
                <div className="row">
                  <button className="button ghost small" disabled={busy || !!fact.blocked.highlight} title={fact.blocked.highlight ?? undefined}
                    onClick={() => act(() => studio.resolveFactHighlight(connection, fact.id, item.id, "remove"), "The value was not removed.")}>Remove</button>
                  <button className="button ghost small" disabled={busy || !!fact.blocked.highlight} title={fact.blocked.highlight ?? undefined}
                    onClick={() => act(() => studio.resolveFactHighlight(connection, fact.id, item.id, "keep"), "The value was not kept.")}>Keep</button>
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}
      {!editing && (
        <div className="row fact-actions">
          {fact.state === "proposed" && <>
            <button className="button primary small" disabled={busy || !!fact.blocked.confirm} title={fact.blocked.confirm ?? undefined}
              onClick={() => act(() => studio.decideFact(connection, fact.id, true), "The fact was not confirmed.")}><Icon name="check" />Confirm</button>
            <button className="button ghost small" disabled={busy || !!fact.blocked.reject} title={fact.blocked.reject ?? undefined}
              onClick={() => act(() => studio.decideFact(connection, fact.id, false), "The fact was not rejected.")}><Icon name="x" />Reject</button>
          </>}
          {live && <button className="button ghost small" disabled={busy || !!fact.blocked.edit} title={fact.blocked.edit ?? undefined}
            onClick={() => { setEditing(true); setText(fact.text); }}>Edit</button>}
          {live && <button className="button ghost small" disabled={busy || !!fact.blocked.remove} title={fact.blocked.remove ?? undefined}
            onClick={() => act(() => studio.removeFact(connection, fact.id), "The fact was not removed.")}>Remove</button>}
          <button className="button ghost small" aria-expanded={!!history} onClick={toggleHistory}>History</button>
        </div>
      )}
      {fact.state === "proposed" && fact.blocked.confirm && !busy && <p className="muted small-text blocked-reason">{fact.blocked.confirm}</p>}
      {history && (
        <ol className="fact-history" aria-label="Fact history">
          {history.map((event, index) => (
            <li key={index}><strong>{event.event}</strong> by {event.actor} {since(event.at)}{event.text && event.event === "edited" ? <>: <q>{event.text}</q></> : null}</li>
          ))}
        </ol>
      )}
      {error && <p className="field-error" role="alert">{error}</p>}
    </li>
  );
}

/** The Memory page: the actor's own facts, the workspace's, and for reviewers every other user's, with an add form. */
export function MemoryView({ connection, overview, onChanged }: { connection: Connection; overview: Overview | null; onChanged: () => Promise<void> }) {
  const [facts, setFacts] = useState<Fact[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [all, setAll] = useState(false);
  const load = useCallback(() => studio.facts(connection).then((data) => { setFacts(data.facts); setError(null); },
    (e) => setError(message(e, "Memory did not load."))), [connection]);
  // Reload when the overview refreshes, so the page follows changes made elsewhere (the inbox, the CLI).
  useEffect(() => { void load(); }, [load, overview]);
  const changed = async () => { await load(); await onChanged(); };
  if (!facts) return <div className="center muted">{error ?? "Loading…"}</div>;
  const reviewer = connection.role === "reviewer";
  const shown = facts.filter((fact) => all || fact.state === "proposed" || fact.state === "confirmed");
  const mine = shown.filter((fact) => fact.scope === "user" && fact.userId === connection.actor);
  const shared = shown.filter((fact) => fact.scope === "workspace");
  const others = new Map<string, Fact[]>();
  for (const fact of shown) if (fact.scope === "user" && fact.userId !== connection.actor) others.set(fact.userId!, [...others.get(fact.userId!) ?? [], fact]);
  const list = (items: Fact[], empty: string) => items.length
    ? <ul className="fact-list">{items.map((fact) => <FactItem key={fact.id + fact.updatedAt} connection={connection} fact={fact} onChanged={changed} />)}</ul>
    : <p className="muted">{empty}</p>;
  return (
    <div className="page memory">
      <p className="muted lede">Facts the agent remembers about you and this workspace. A run uses only confirmed facts, as context: they grant no
        permissions, and your app still decides every action.</p>
      <AddFact connection={connection} onAdded={changed} />
      <div className="row memory-filter">
        <button className="button ghost small" aria-pressed={all} onClick={() => setAll(!all)}>
          {all ? "Hide removed and rejected" : "Show removed and rejected"}</button>
      </div>
      <section className="block" aria-label="About you"><h2>About you</h2>{list(mine, "Nothing remembered about you yet.")}</section>
      <section className="block" aria-label="Workspace"><h2>Workspace</h2>{list(shared, "No workspace facts yet.")}</section>
      {reviewer && (
        <section className="block" aria-label="Other users">
          <h2>Other users</h2>
          {others.size ? [...others].map(([user, items]) => (
            <div key={user} className="memory-user"><h3 className="mono">{user}</h3>{list(items, "")}</div>
          )) : <p className="muted">No facts about other users.</p>}
        </section>
      )}
    </div>
  );
}

/** Adds a fact about yourself or the workspace; reviewers may name another user. The server decides whether it is confirmed or proposed. */
function AddFact({ connection, onAdded }: { connection: Connection; onAdded: () => Promise<void> }) {
  const [text, setText] = useState("");
  const [scope, setScope] = useState<FactScope>("user");
  const [user, setUser] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [added, setAdded] = useState<Fact | null>(null);
  const reviewer = connection.role === "reviewer";
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    setAdded(null);
    try {
      setAdded(await studio.addFact(connection, { scope, text: text.trim(), ...(scope === "user" && user.trim() ? { user: user.trim() } : {}) }));
      setText("");
      await onAdded();
    } catch (e) { setError(message(e, "The fact was not added.")); }
    finally { setBusy(false); }
  };
  return (
    <form className="fact-form add-fact" onSubmit={submit} aria-label="Add a fact">
      <div className="row segmented" role="group" aria-label="Who the fact is about">
        <button type="button" className="button ghost small" aria-pressed={scope === "user"} onClick={() => setScope("user")}>{reviewer ? "A user" : "About me"}</button>
        <button type="button" className="button ghost small" aria-pressed={scope === "workspace"} onClick={() => setScope("workspace")}>Workspace</button>
      </div>
      {scope === "user" && reviewer && (
        <label className="field"><span>User ID (empty for you)</span>
          <input value={user} onChange={(e) => setUser(e.target.value)} placeholder={connection.actor} disabled={busy} /></label>
      )}
      <label className="field"><span>Fact</span>
        <textarea value={text} onChange={(e) => setText(e.target.value)} maxLength={factLimit} rows={2} disabled={busy}
          aria-describedby="fact-help" /></label>
      <p className="muted small-text" id="fact-help">One line, up to {factLimit} characters. {text.length}/{factLimit}
        {scope === "workspace" && !reviewer ? " A workspace fact waits for a reviewer to confirm it." : ""}</p>
      {error && <p className="field-error" role="alert">{error}</p>}
      {added && <p className="muted small-text" role="status">{added.state === "confirmed" ? "Remembered." : "Proposed; it waits for confirmation."}</p>}
      <div className="row end"><button className="button primary small" disabled={busy || !text.trim()}><Icon name="plus" />Add fact</button></div>
    </form>
  );
}

/** Proposed facts the actor may decide: the inbox lists them next to pending actions. */
export function factsToDecide(overview: Overview | null) {
  return overview?.facts.filter((fact) => fact.state === "proposed" && !fact.blocked.reject) ?? [];
}

export function ProposedFacts({ connection, overview, onChanged }: { connection: Connection; overview: Overview; onChanged: () => Promise<void> }) {
  const facts = factsToDecide(overview);
  return (
    <section className="block" aria-label="Facts to confirm">
      <h2>Facts to confirm{facts.length ? <span className="count inline">{facts.length}</span> : null}</h2>
      {facts.length ? <ul className="fact-list">{facts.map((fact) => <FactItem key={fact.id + fact.updatedAt} connection={connection} fact={fact} onChanged={onChanged} />)}</ul>
        : <p className="muted">No facts waiting. When the agent or a teammate proposes one you decide on, it appears here.</p>}
    </section>
  );
}

const runFactNotes: Record<string, string> = { removed: "removed since", rejected: "rejected since", erased: "erased", unknown: "no longer stored" };

/** The remembered facts a run's prompt carried; facts removed or erased since are marked. */
export function RunFacts({ run }: { run: Trace }) {
  const memory = run.memory;
  if (!memory || (!memory.facts.length && !memory.leftOut.user && !memory.leftOut.workspace)) return null;
  const leftOut = memory.leftOut.user + memory.leftOut.workspace;
  return (
    <details className="run-facts">
      <summary><Icon name="shield" size={14} />{memory.facts.length} remembered {memory.facts.length === 1 ? "fact" : "facts"} used</summary>
      <ul>
        {memory.facts.map((fact, index) => (
          <li key={fact.id ?? index} className={fact.now === "confirmed" || fact.now === "proposed" ? "" : "gone"}>
            <span className="chip small">{fact.scope === "user" ? "user" : "workspace"}</span>
            {fact.text ? <span className="grow">{fact.text}</span> : <span className="grow muted">Text erased</span>}
            {runFactNotes[fact.now] && <span className="muted small-text">{runFactNotes[fact.now]}</span>}
          </li>
        ))}
      </ul>
      {leftOut > 0 && <p className="muted small-text">{leftOut} more confirmed {leftOut === 1 ? "fact was" : "facts were"} left out by the prompt limits.</p>}
    </details>
  );
}

/** The workspace's automatic drafting threshold: everyone sees it, reviewers change it (0 turns it off). */
export function DraftThreshold({ connection, threshold, onChanged }: { connection: Connection; threshold: number; onChanged: () => Promise<void> }) {
  const [value, setValue] = useState(String(threshold));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => setValue(String(threshold)), [threshold]);
  const reviewer = connection.role === "reviewer";
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try { await studio.setThreshold(connection, Number(value)); await onChanged(); }
    catch (e) { setError(message(e, "The threshold was not saved.")); }
    finally { setBusy(false); }
  };
  return (
    <form className="threshold" onSubmit={submit} aria-label="Automatic drafting">
      <p className="grow">{threshold ? <>Mivu drafts a revision on its own after <strong>{threshold}</strong> {threshold === 1 ? "correction" : "corrections"} on the
        same skill revision. A reviewer still approves and promotes it.</> : "Automatic drafting is off."}</p>
      {reviewer ? (
        <div className="row">
          <label className="field"><span>Corrections (0 = off)</span>
            <input type="number" min={0} max={20} inputMode="numeric" value={value} onChange={(e) => setValue(e.target.value)} disabled={busy} /></label>
          <button className="button ghost small" disabled={busy || value === String(threshold) || !/^\d+$/.test(value)}>Save</button>
        </div>
      ) : <p className="muted small-text">Only a workspace reviewer can change this.</p>}
      {error && <p className="field-error" role="alert">{error}</p>}
    </form>
  );
}

/** Recent automatic drafting jobs, with the proposal each produced. */
export function DraftingJobs({ jobs, onOpen }: { jobs: DraftingJob[]; onOpen: (id: string) => void }) {
  if (!jobs.length) return null;
  return (
    <section className="block" aria-label="Automatic drafts">
      <h2>Automatic drafts</h2>
      <ul className="table">
        {jobs.slice(0, 10).map((job) => (
          <li key={job.id}>
            {job.skillProposalId ? (
              <button className="table-row" onClick={() => onOpen(job.skillProposalId!)}>
                <span className="mono">{job.skill}</span><span className="grow muted">from {job.correctionIds.length} corrections</span>
                <span className="muted">{ago(job.createdAt)}</span><Pill value={job.state} />
              </button>
            ) : (
              <div className="table-row static">
                <span className="mono">{job.skill}</span>
                <span className="grow muted">from {job.correctionIds.length} corrections{job.message ? " · " + job.message : job.state === "no_pass" ? " · no draft passed its cases" : ""}</span>
                <span className="muted">{ago(job.createdAt)}</span><Pill value={job.state} label={job.state === "no_pass" ? "no pass" : undefined} />
              </div>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

/** The corrections a proposal was drafted from; each can be turned into a fact once. */
export function SourceCorrections({ connection, skill, onChanged }: { connection: Connection; skill: ProposalDetail; onChanged: () => Promise<void> }) {
  const corrections = skill.corrections ?? [];
  if (!corrections.length) return null;
  return (
    <section className="block" aria-label="Source corrections">
      <h3>{corrections.length === 1 ? "Drafted from this correction" : "Drafted from " + corrections.length + " corrections"}</h3>
      <ul className="fact-list">{corrections.map((item) => <CorrectionRow key={item.id} connection={connection} correction={item} onChanged={onChanged} />)}</ul>
    </section>
  );
}

function CorrectionRow({ connection, correction, onChanged }: { connection: Connection; correction: SourceCorrection; onChanged: () => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const [scope, setScope] = useState<FactScope>(correction.blocked.user ? "workspace" : "user");
  const [text, setText] = useState((correction.correction ?? "").replace(/\s+/g, " ").trim().slice(0, factLimit));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const blocked = correction.blocked.user && correction.blocked.workspace ? correction.blocked.user : null;
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try { await studio.correctionToFact(connection, correction.id, scope, text.trim()); setOpen(false); await onChanged(); }
    catch (e) { setError(message(e, "The fact was not made.")); }
    finally { setBusy(false); }
  };
  return (
    <li className="fact">
      <blockquote className="correction">{correction.correction ?? "Rejected without a reason."}</blockquote>
      <p className="muted small-text">{correction.author} · {correction.source === "rejection" ? "rejected an action" : "corrected run " + correction.runId.slice(0, 8)} · {ago(correction.createdAt)}
        {correction.factId ? " · turned into a fact" : ""}</p>
      {!open ? (
        <div className="row">
          <button className="button ghost small" disabled={!!blocked} title={blocked ?? undefined} onClick={() => setOpen(true)}>Make a fact</button>
          {blocked && <span className="muted small-text">{blocked}</span>}
        </div>
      ) : (
        <form className="fact-form" onSubmit={submit}>
          <div className="row segmented" role="group" aria-label="Who the fact is about">
            <button type="button" className="button ghost small" aria-pressed={scope === "user"} disabled={!!correction.blocked.user}
              title={correction.blocked.user ?? undefined} onClick={() => setScope("user")}>The requester</button>
            <button type="button" className="button ghost small" aria-pressed={scope === "workspace"} disabled={!!correction.blocked.workspace}
              title={correction.blocked.workspace ?? undefined} onClick={() => setScope("workspace")}>Workspace</button>
          </div>
          <label className="field"><span>Fact</span>
            <textarea value={text} onChange={(e) => setText(e.target.value)} maxLength={factLimit} rows={2} autoFocus disabled={busy} /></label>
          <p className="muted small-text">The fact is proposed; whoever may confirm it decides in their inbox.</p>
          {error && <p className="field-error" role="alert">{error}</p>}
          <div className="row end">
            <button type="button" className="button ghost small" disabled={busy} onClick={() => { setOpen(false); setError(null); }}>Cancel</button>
            <button className="button primary small" disabled={busy || !text.trim()}>Make a fact</button>
          </div>
        </form>
      )}
    </li>
  );
}
