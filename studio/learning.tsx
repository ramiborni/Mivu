// 0.3 controls: correcting runs, rejecting with a correction, the drafting report, highlighted values, skill health,
// automation allowlists and pause state, and webhook destinations. Every control calls Studio's /api, which uses the
// same core functions as the CLI, and shows a blocked control with the server's reason.
import { useState, type FormEvent } from "react";
import { studio, type CaseResult, type Connection, type Destination, type DraftRecord, type Drafted, type Highlight, type Job,
  type PendingAction, type ProposalDetail, type Round, type Schedule, type SkillHealth, type Trace } from "./api";
import { Icon, Pill, since } from "./ui";

const correctionLimit = 2_000;
const message = (error: unknown, fallback: string) => error instanceof Error ? error.message : fallback;

function Tick({ passed, label, inconclusive }: { passed: boolean | null; label: string; inconclusive?: boolean }) {
  if (inconclusive) return <span className="tick tone-none" role="img" aria-label={label + ": inconclusive"}>?</span>;
  if (passed === null) return <span className="tick tone-none" role="img" aria-label={label + ": not run"}>–</span>;
  return <span role="img" className={"tick tone-" + (passed ? "ok" : "bad")} aria-label={label + (passed ? ": passed" : ": failed")}>
    <Icon name={passed ? "check" : "x"} size={12} /></span>;
}

/** What drafting produced: a proposal to review, no passing draft, or the error that stopped it (the correction is kept). */
export function DraftOutcome({ result, onOpenSkill }: { result: Drafted; onOpenSkill: (id: string) => void }) {
  if (!result.draft) {
    return <div className="failure" role="alert"><Icon name="alert" /><div><strong>Correction saved; drafting stopped</strong>
      <p>{result.draftError.message}</p></div></div>;
  }
  const record = result.draft;
  const rounds = record.rounds.length + (record.rounds.length === 1 ? " round" : " rounds");
  return (
    <div className={"draft-outcome " + (record.status === "proposed" ? "tone-ok" : "tone-warn")} role="status">
      <Icon name={record.status === "proposed" ? "check" : "alert"} />
      <span className="grow">{record.status === "proposed"
        ? <>Drafted <span className="mono">{record.skill}</span> after {rounds}. It waits for a reviewer.</>
        : <>No passing draft after {rounds}{record.stopped ? " (" + record.stopped.message + ")" : ""}. The rounds are recorded.</>}</span>
      {record.proposalId && <button className="button ghost small" onClick={() => onOpenSkill(record.proposalId!)}>Review proposal<Icon name="chevron" size={13} /></button>}
    </div>
  );
}

/** "Correct this" on a finished run. Drafting starts at once; the text stays in the box if the request fails. */
export function CorrectRun({ connection, run, onOpenSkill, onDrafted }: { connection: Connection; run: Trace; onOpenSkill: (id: string) => void; onDrafted: () => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<Drafted | null>(null);
  const blocked = run.blocked?.correct ?? null;
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try { setResult(await studio.correctRun(connection, run.id, text.trim())); setText(""); setOpen(false); await onDrafted(); }
    catch (e) { setError(message(e, "The correction was not saved.")); }
    finally { setBusy(false); }
  };
  return (
    <section className="correct" aria-label="Correct this run">
      {result && <DraftOutcome result={result} onOpenSkill={onOpenSkill} />}
      {!open ? (
        <div className="row">
          <button className="button ghost small" disabled={!!blocked} title={blocked ?? undefined} onClick={() => { setOpen(true); setResult(null); }}>
            <Icon name="skills" />Correct this</button>
          {blocked && <span className="muted small-text">{blocked}</span>}
        </div>
      ) : (
        <form className="correct-form" onSubmit={submit}>
          <label className="field"><span>What was wrong, and what should the agent do instead?</span>
            <textarea value={text} onChange={(e) => setText(e.target.value)} maxLength={correctionLimit} rows={3} autoFocus
              aria-describedby="correct-help" disabled={busy} />
          </label>
          <p className="muted small-text" id="correct-help">Mivu drafts a skill from this and replays it, up to 3 rounds. {text.length}/{correctionLimit}</p>
          {error && <p className="field-error" role="alert">{error}</p>}
          {busy && <p className="thinking" role="status"><span className="pulse" aria-hidden="true" />Drafting a skill and replaying it…</p>}
          <div className="row end">
            <button type="button" className="button ghost small" disabled={busy} onClick={() => { setOpen(false); setError(null); }}>Cancel</button>
            <button className="button primary small" disabled={busy || !text.trim()}>{busy ? "Drafting…" : "Correct and draft"}</button>
          </div>
        </form>
      )}
    </section>
  );
}

/** Rejecting with an optional reason, a corrected body and "Draft a skill from this" (off by default; it needs a reason). */
export function RejectForm({ connection, action, onDone, onCancel, onOpenSkill }: {
  connection: Connection; action: PendingAction; onDone: () => Promise<void>; onCancel: () => void; onOpenSkill: (id: string) => void;
}) {
  const [note, setNote] = useState("");
  const [body, setBody] = useState("");
  const [draft, setDraft] = useState(false);
  const [judge, setJudge] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<Drafted | null>(null);
  const takesBody = action.body !== null && action.body !== undefined;
  const id = "reject-" + action.id;
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    let suggestedBody: unknown;
    if (body.trim()) {
      try { suggestedBody = JSON.parse(body); } catch { setError("The suggested body is not valid JSON."); return; }
    }
    setBusy(true);
    setError(null);
    try {
      const rejected = await studio.rejectAction(connection, action.id, { ...(note.trim() ? { note: note.trim() } : {}),
        ...(suggestedBody !== undefined ? { suggestedBody } : {}), ...(draft ? { draft } : {}), ...(judge && draft ? { judge } : {}) });
      if (rejected.draft !== undefined) setResult(rejected as Drafted);
      else await onDone();
    } catch (e) { setError(message(e, "The rejection failed.")); }
    finally { setBusy(false); }
  };
  if (result) {
    return <div className="reject-form"><DraftOutcome result={result} onOpenSkill={onOpenSkill} />
      <div className="row end"><button className="button ghost small" onClick={() => void onDone()}>Done</button></div></div>;
  }
  return (
    <form className="reject-form" onSubmit={submit} aria-label="Reject this action">
      <label className="field"><span>Reason <span className="muted">(optional)</span></span>
        <textarea value={note} onChange={(e) => setNote(e.target.value)} maxLength={4_000} rows={2} autoFocus disabled={busy} />
      </label>
      {takesBody && <label className="field"><span>Body it should have had <span className="muted">(optional JSON)</span></span>
        <textarea className="mono" value={body} onChange={(e) => setBody(e.target.value)} rows={3} spellCheck={false} disabled={busy}
          placeholder={JSON.stringify(action.body)} />
      </label>}
      <label className="check">
        <input type="checkbox" checked={draft} onChange={(e) => setDraft(e.target.checked)} disabled={busy || !note.trim()} aria-describedby={id + "-draft"} />
        <span>Draft a skill from this</span>
      </label>
      {draft && <label className="check">
        <input type="checkbox" checked={judge} onChange={(e) => setJudge(e.target.checked)} disabled={busy || !!body.trim()} aria-describedby={id + "-judge"} />
        <span>The write was right; judge its content by the reason</span>
      </label>}
      {draft && <p className="muted small-text" id={id + "-judge"}>{body.trim() ? "A suggested body is checked exactly, so it takes no judge." : "The reason becomes the fix case's rubric."}</p>}
      <p className="muted small-text" id={id + "-draft"}>{note.trim() ? "Uses the workspace model and counts toward its spending cap." : "Give a reason to draft a skill from it."}</p>
      {error && <p className="field-error" role="alert">{error}</p>}
      {busy && draft && <p className="thinking" role="status"><span className="pulse" aria-hidden="true" />Rejecting, then drafting a skill…</p>}
      <div className="row end">
        <button type="button" className="button ghost small" disabled={busy} onClick={onCancel}>Cancel</button>
        <button className="button danger small" disabled={busy}><Icon name="x" />{busy ? "Rejecting…" : "Reject action"}</button>
      </div>
    </form>
  );
}

/** A case's result before and after the draft, in the columns the report's header labels. */
function TickPair({ before, after, inconclusive }: { before: boolean | null; after: boolean | null; inconclusive?: boolean }) {
  return <><span className="tick-col"><Tick passed={before} label="before" /></span><span className="tick-col"><Tick passed={after} label="after" inconclusive={inconclusive} /></span></>;
}

function CaseRow({ kind, row }: { kind: string; row: CaseResult }) {
  return (
    <li className="round-case">
      <TickPair before={row.baselinePassed} after={row.candidatePassed} inconclusive={row.inconclusive} />
      <span className="case-kind">{kind}</span>
      <span className="grow round-q" title={row.question}>{row.question}</span>
      {row.judged !== undefined && <span className="chip small">{row.inconclusive ? "inconclusive" : "judged"}</span>}
      {row.failures.length > 0 && <span className="round-failures">{row.failures.join("; ")}</span>}
    </li>
  );
}

function cost(round: Round) {
  const c = round.cost;
  return (c.usd !== null ? "$" + c.usd.toFixed(4) + " · " : "") + c.inputTokens.toLocaleString() + " in / " + c.outputTokens.toLocaleString() + " out tokens";
}

function sizeChange(round: Round) {
  const { before, after, change, growth } = round.size;
  return (before ? before.toLocaleString() + " → " : "") + after.toLocaleString() + " characters"
    + (before ? " (" + (change >= 0 ? "+" : "") + change.toLocaleString() + (growth !== null ? ", " + (growth >= 0 ? "+" : "") + Math.round(growth * 100) + "%" : "") + ")" : "");
}

/** Each round of the improve loop: pass or not, cost, size change, and per-case before/after. */
export function DraftingReport({ record }: { record: DraftRecord }) {
  return (
    <section className="block drafting" aria-label="Drafting report">
      <h3>Drafting report</h3>
      <p className="muted small-text">{record.revises ? <>Revises <span className="mono">{record.revises.skill}</span> r{record.revises.revision}</> : "A new skill"}
        {" "}· drafted by {record.model} {since(record.createdAt)} · {record.status === "proposed" ? "best passing draft proposed" : "no passing draft"}</p>
      {record.stopped && <p className="field-error">{record.stopped.message}</p>}
      <ol className="rounds">
        {record.rounds.map((round, index) => (
          <li key={index} className="round">
            <div className="round-head">
              <strong>Round {index + 1}</strong><Pill value={round.passed ? "passed" : "failed"} label={round.passed ? "passes" : "does not pass"} />
              <span className="muted small-text">{cost(round)}</span>
              <span className="muted small-text">{sizeChange(round)}</span>
            </div>
            {round.violations.map((v) => <p key={v} className="arm-failure"><Icon name="x" size={12} />{v}</p>)}
            <ul className="round-cases" aria-label={"Round " + (index + 1) + " cases, before and after"}>
              <li className="round-case round-cols" aria-hidden="true"><span className="tick-col">before</span><span className="tick-col">after</span></li>
              {round.cases.fix && <CaseRow kind="fix" row={round.cases.fix} />}
              {round.cases.variations.map((row) => <CaseRow key={row.id} kind="variation" row={row} />)}
              {round.cases.heldOut.map((row) => (
                <li key={row.id} className="round-case">
                  <TickPair before={row.baselinePassed} after={row.candidatePassed} />
                  <span className="case-kind">held-out</span><span className="grow mono">{row.id}</span>
                  {row.regressed && <Pill value="regressed" />}
                  {(row.failures?.before.length || row.failures?.after.length) ? (
                    <span className="round-failures">{[
                      ...(row.failures.before.length ? ["before: " + row.failures.before.join("; ")] : []),
                      ...(row.failures.after.length ? ["after: " + row.failures.after.join("; ")] : []),
                    ].join(" · ")}</span>
                  ) : null}
                  {row.error && <span className="round-failures">{row.error.message}</span>}
                </li>
              ))}
            </ul>
          </li>
        ))}
      </ol>
    </section>
  );
}

/** Values copied verbatim from the run's tool results. Approval stays blocked until each is kept or removed. */
export function Highlights({ connection, skill, onChanged }: { connection: Connection; skill: ProposalDetail; onChanged: () => Promise<void> }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const items = skill.learning?.highlights ?? [];
  if (!items.length) return null;
  const blocked = skill.blocked.highlight;
  const resolve = async (item: Highlight, decision: "keep" | "remove") => {
    setBusy(item.id);
    setError(null);
    try { await studio.resolveHighlight(connection, skill.id, item.id, decision); await onChanged(); }
    catch (e) { setError(message(e, "The value was not resolved.")); }
    finally { setBusy(null); }
  };
  return (
    <section className="block highlights" aria-label="Highlighted values">
      <h3>Values copied from the run <span className="count inline">{items.filter((i) => !i.decision).length} open</span></h3>
      <p className="muted small-text">These appear verbatim in the draft and came from tool results. Keep or remove each before approval. Remove asks the workspace model to rewrite the sentences that use the value; replay the edited draft before approval.</p>
      <ul className="jobs">
        {items.map((item) => (
          <li key={item.id} className="highlight">
            <code className="highlight-value">{item.value}</code>
            <span className="muted small-text grow">from {item.source}</span>
            {item.decision ? <Pill value={item.decision === "keep" ? "approved" : "rejected"} label={(item.decision === "keep" ? "kept" : "removed") + (item.decidedBy ? " by " + item.decidedBy : "")} />
              : <div className="row">
                  <button className="button ghost small" disabled={!!blocked || busy === item.id} title={blocked ?? undefined} onClick={() => resolve(item, "remove")}>Remove</button>
                  <button className="button ghost small" disabled={!!blocked || busy === item.id} title={blocked ?? undefined} onClick={() => resolve(item, "keep")}>Keep</button>
                </div>}
          </li>
        ))}
      </ul>
      {blocked && <p className="muted small-text">{blocked}</p>}
      {error && <p className="field-error" role="alert">{error}</p>}
    </section>
  );
}

export function HealthLine({ health }: { health?: SkillHealth }) {
  if (!health) return null;
  const toward = health.towardDraft;
  return <span className="health small-text">{health.runs} {health.runs === 1 ? "run" : "runs"} · <span className={health.corrections ? "warn" : ""}>
    {health.corrections} {health.corrections === 1 ? "correction" : "corrections"}</span>
    {toward && (toward.threshold ? <> · <span className="toward-draft">{toward.corrections} of {toward.threshold} toward a draft</span></>
      : <> · automatic drafting off</>)}</span>;
}

/** A schedule with its allowlist, next run, destination, pause state with Resume, and Run now. */
export function ScheduleCard({ connection, schedule, onChanged }: { connection: Connection; schedule: Schedule; onChanged: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const resume = async () => {
    setBusy(true);
    setError(null);
    try { await studio.resumeSchedule(connection, schedule.id); await onChanged(); }
    catch (e) { setError(message(e, "The schedule did not resume.")); }
    finally { setBusy(false); }
  };
  const runNow = async () => {
    setBusy(true);
    setError(null);
    try { await studio.runSchedule(connection, schedule.id); await onChanged(); }
    catch (e) { setError(message(e, "The schedule did not run.")); }
    finally { setBusy(false); }
  };
  return (
    <li className="job schedule">
      <div className="job-head">
        <Icon name="clock" /><span className="grow">{schedule.question}</span><Pill value={schedule.status} />
      </div>
      <dl className="facts">
        <div><dt>Runs</dt><dd>every {schedule.everyMinutes} min as {schedule.owner}</dd></div>
        <div><dt>Next run</dt><dd>{schedule.nextRunAt ? <time dateTime={schedule.nextRunAt}>{new Date(schedule.nextRunAt).toLocaleString()}</time> : "not scheduled"}</dd></div>
        <div><dt>May propose</dt><dd>{schedule.writes.length ? <span className="chips">{schedule.writes.map((w) => <code key={w}>{w}</code>)}</span> : "nothing (read-only)"}
          {schedule.writes.length > 0 && <span className="muted small-text"> · {schedule.writesApprovedBy ? "approved by " + schedule.writesApprovedBy : "awaiting review"}</span>}</dd></div>
        <div><dt>Destination</dt><dd>{schedule.destination ?? "local fixture"}{schedule.proposedDestination && <span className="muted small-text"> · change to {schedule.proposedDestination} awaits review</span>}</dd></div>
      </dl>
      {schedule.status === "paused" && (
        <div className="paused" role="note">
          <Icon name="alert" size={14} /><span className="grow">Paused{schedule.pausedAt ? " " + since(schedule.pausedAt) : ""}: {schedule.pausedReason}</span>
          <div className="action-buttons">
            <button className="button primary small" disabled={busy || !!schedule.blocked.resume} title={schedule.blocked.resume ?? undefined} onClick={resume}>Resume</button>
            {schedule.blocked.resume && <p className="muted small-text blocked-reason">{schedule.blocked.resume}</p>}
          </div>
        </div>
      )}
      <div className="action-buttons run-now">
        <button className="button ghost small" disabled={busy || !!schedule.blocked.run} title={schedule.blocked.run ?? undefined} onClick={runNow}>
          <Icon name="play" />{busy ? "Running…" : "Run now"}</button>
        {schedule.blocked.run && <p className="muted small-text blocked-reason">{schedule.blocked.run}</p>}
      </div>
      {error && <p className="field-error" role="alert">{error}</p>}
    </li>
  );
}

const refusalLabels: Record<string, string> = {
  write_not_allowed: "refused: not on the allowlist", over_cap: "over the per-run cap", skipped_duplicate: "skipped duplicate", schedule_paused: "skipped: schedule paused",
};

/** What an automation run proposed, skipped or was refused. */
export function JobWrites({ job }: { job: Job }) {
  if (!job.actionIds?.length && !job.refusals?.length) return null;
  return (
    <div className="job-writes">
      {job.actionIds.length > 0 && <p className="muted small-text">{job.actionIds.length} {job.actionIds.length === 1 ? "action" : "actions"} proposed to the inbox.</p>}
      {job.refusals.length > 0 && <ul className="refusals" aria-label="Writes not proposed">
        {job.refusals.map((r, i) => <li key={i}><code>{r.operation}</code><span className={r.reason === "write_not_allowed" ? "bad" : "warn"}>{refusalLabels[r.reason] ?? r.reason.replace(/_/g, " ")}</span></li>)}
      </ul>}
    </div>
  );
}

/** Webhook destinations: reviewers list, add, rotate and remove them. A new secret is shown once. */
export function Destinations({ connection, destinations, blocked, onChanged }: { connection: Connection; destinations: Destination[]; blocked: string | null; onChanged: () => Promise<void> }) {
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [events, setEvents] = useState<string[]>(["notification.approved"]);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [secret, setSecret] = useState<{ name: string; secret: string } | null>(null);
  const [confirm, setConfirm] = useState<string | null>(null);
  const work = async (key: string, task: () => Promise<void>) => {
    setBusy(key);
    setError(null);
    try { await task(); await onChanged(); }
    catch (e) { setError(message(e, "The destination change failed.")); }
    finally { setBusy(null); }
  };
  const add = (event: FormEvent) => {
    event.preventDefault();
    void work("add", async () => {
      const added = await studio.addDestination(connection, { name: name.trim(), url: url.trim(), events });
      setSecret({ name: added.name, secret: added.secret });
      setName(""); setUrl("");
    });
  };
  const toggle = (event: string) => setEvents((list) => list.includes(event) ? list.filter((e) => e !== event) : [...list, event]);
  return (
    <section className="block destinations" aria-label="Destinations">
      <h2>Destinations</h2>
      {blocked ? <p className="muted">{blocked} Destinations are managed by workspace reviewers.</p> : (
        <>
          {secret && (
            <div className="secret" role="status">
              <Icon name="shield" size={14} />
              <div className="grow"><strong>Signing secret for {secret.name}</strong>
                <p className="muted small-text">Shown once. Store it with the receiver now.</p>
                <code className="secret-value">{secret.secret}</code></div>
              <div className="row">
                <button className="button ghost small" onClick={() => void navigator.clipboard?.writeText(secret.secret)}><Icon name="copy" />Copy</button>
                <button className="button ghost small" onClick={() => setSecret(null)}>Done</button>
              </div>
            </div>
          )}
          {destinations.length ? (
            <ul className="jobs">
              {destinations.map((d) => (
                <li key={d.name} className="job destination">
                  <div className="job-head"><Icon name="plug" /><strong className="mono">{d.name}</strong><span className="grow muted mono dest-url">{d.url}</span></div>
                  <p className="muted small-text">{d.events.join(", ")}{d.allowPrivate ? " · private addresses allowed" : ""} · added by {d.createdBy} {since(d.createdAt)}
                    {d.previousSecretExpiresAt && <> · old secret valid until {new Date(d.previousSecretExpiresAt).toLocaleString()}</>}</p>
                  <div className="row">
                    <button className="button ghost small" disabled={!!busy} onClick={() => void work("rotate-" + d.name, async () => {
                      const rotated = await studio.rotateDestination(connection, d.name);
                      setSecret({ name: rotated.name, secret: rotated.secret });
                    })}>Rotate secret</button>
                    {confirm === d.name ? <>
                      <button className="button ghost small" onClick={() => setConfirm(null)}>Keep</button>
                      <button className="button danger small" disabled={!!busy} onClick={() => void work("remove-" + d.name, async () => {
                        await studio.removeDestination(connection, d.name); setConfirm(null);
                      })}>Remove {d.name}</button>
                    </> : <button className="button ghost small" disabled={!!busy} onClick={() => setConfirm(d.name)}>Remove</button>}
                  </div>
                </li>
              ))}
            </ul>
          ) : <p className="muted">No destinations. Approved notifications go to the local fixture.</p>}
          <form className="dest-form" onSubmit={add} aria-label="Add a destination">
            <label className="field"><span>Name</span>
              <input value={name} onChange={(e) => setName(e.target.value)} placeholder="ops-alerts" autoComplete="off" spellCheck={false} required /></label>
            <label className="field grow"><span>HTTPS URL</span>
              <input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://hooks.example.com/mivu" type="url" autoComplete="off" spellCheck={false} required /></label>
            <fieldset className="events"><legend>Events</legend>
              {["notification.approved", "action.waiting", "skill.drafted"].map((event) => (
                <label key={event} className="check"><input type="checkbox" checked={events.includes(event)} onChange={() => toggle(event)} /><span className="mono">{event}</span></label>
              ))}
            </fieldset>
            <button className="button primary small" disabled={busy === "add" || !name.trim() || !url.trim() || !events.length}><Icon name="plus" />Add destination</button>
          </form>
        </>
      )}
      {error && <p className="field-error" role="alert">{error}</p>}
    </section>
  );
}
