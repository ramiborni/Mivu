# Gitea quickstart

Connect Mivu to [Gitea](https://about.gitea.com), a self-hosted Git service, teach one organization's agent its own wording without changing the other's, then let the agent propose writes that a person approves, learn from a correction, remember a user's preference, draft a skill revision on its own once corrections pile up, and run a daily automation whose writes wait in the inbox. Everything runs on your machine. Gitea itself enforces who can see what.

You need [Bun](https://bun.sh) 1.4 or later and a model that supports tool calls (see [Choose a model](#choose-a-model)).

**Measured:** one rehearsal on 2026-12-13, following this README word for word in PowerShell from a fresh clone through step 8, with Claude Code and `claude-sonnet-5-5`, took about 8 min 10 s of command time on Windows: 30 s to start Gitea (including its download), 3 min 9 s for the replay, 2 min 42 s for the evaluation, 48 s for step 6, about 40 s for the three write runs in step 7, and seconds for each approval. Studio's buttons were exercised through the same `POST /api` actions Studio calls. Reading and typing add a few minutes. That is one rehearsal, not a guarantee: download speed and model latency vary.

**Measured (0.3, full run):** one run on 2026-12-14, following this README word for word in PowerShell on a fresh demo from `v0.3`, steps 1 to 10 (the automation was step 10 then; it is step 11 now), with Claude Code and `claude-sonnet-5-5`, took about 14 min of command time on Windows: 47 s to start Gitea (already downloaded), 17 s for step 4, 3 min 25 s for the replay, 41 s for step 6, 57 s for step 7, 2 min 56 s for the evaluation, 13 s to ask the stale question, 1 min 33 s to correct it (1 drafting round, passed), 1 min 28 s for carol's replay of the draft, 12 s to ask again, and under 1 min for the automation step (27 s for the first tick, 22 s for `automation run`, under a second for each approval and the delivering tick). Approvals and promotions used the CLI rather than Studio. The webhook receiver was started before the automation. See [Recorded 0.3 run](#recorded-03-run).

**Measured (0.3, earlier partial run):** one rehearsal on 2026-12-14, following this README word for word in PowerShell from a fresh clone of `v0.3` through the automation step, with Claude Code and `claude-sonnet-5-5`, took about 15 min of command time on Windows: 27 s to start Gitea (including its download), 13 s for step 4, 3 min 43 s for the replay, 45 s for step 6, about 50 s for step 7, 2 min 26 s for the evaluation, 12 s to ask the stale question and 5 min 22 s to correct it (3 drafting rounds), and about 1 min for the automation step (31 s for the first tick, 27 s for `automation run`, under a second for each approval and the delivering tick). Approvals used the CLI rather than Studio. In that run no draft passed, so step 9's review commands had nothing to review; see [Recorded runs](#recorded-runs). The PowerShell commands for step 9 and the automation step were added after this rehearsal.

## 1. Start Gitea and register the tools

From the repository root:

```sh
bun install
bun examples/gitea/demo.ts
```

`bun install` fetches Studio's two dependencies (React); the CLI needs none.

The first run downloads Gitea 1.27.3 (about 100 MB) into `.demo/bin` and checks its SHA-256. The script then:

- starts Gitea on a random loopback port with a fresh database in `.demo/gitea`;
- creates two private organizations, each a Mivu workspace: **acme** (alice and lena contribute, carol reviews) and **globex** (bob reviews), plus **eve**, who belongs to neither;
- creates private repositories: `acme/billing-api` (2 open issues), `acme/infra`, `acme/legacy-portal` (archived), `globex/storefront`, and `globex/old-site` (archived);
- seeds three open issues in `acme/infra`: #1 and #2 are past their due date (stale), #3 is due next month, and a `stale` label;
- seeds four open issues in `acme/web`, last active 60, 45, 20 and 3 days ago (set in Gitea's database, since its API cannot backdate activity), and a `stale` label;
- reads Gitea's published Swagger document with `mivu init`, confirms its Authorization header scheme, and registers three reads (`repoGet`, `orgListRepos`, `issueListIssues`) and three writes: `issueAddLabel` and `issueCreateComment` at medium risk, and `repoDelete` at high risk (the default for DELETE);
- checks through Mivu that members can read their organization's repositories and that bob and eve get HTTP 404 for acme's.

Leave it running. Pass `--gitea <path>` to use a Gitea binary you already have.

## 2. Load the demo credentials

Open a second terminal in the repository root:

```powershell
. .demo/gitea/env.ps1      # PowerShell
```

```sh
source .demo/gitea/env.sh  # bash or zsh
```

These are throwaway accounts on the local Gitea. `MIVU_SKILLS_TOKEN` selects who you are in Mivu; it starts as alice.

## 3. Choose a model

Mivu works with any Chat Completions-compatible endpoint that supports tool calls, or with a Claude Code or Codex CLI you are already signed in to.

```sh
# OpenRouter (hosted)
export MIVU_MODEL_BASE_URL=https://openrouter.ai/api/v1
export MIVU_MODEL=<model id>
export MIVU_MODEL_API_KEY=<your key>
export MIVU_MODEL_MAX_USD=0.50   # optional spending cap per run

# Ollama (local)
export MIVU_MODEL_BASE_URL=http://127.0.0.1:11434/v1
export MIVU_MODEL=<a tool-capable model you have pulled>

# Claude Code (uses your Claude Code sign-in)
export MIVU_MODEL_PROVIDER=claude-code
export MIVU_MODEL=claude-sonnet-5-5   # optional; omit to use Claude Code's default

# Codex (uses your Codex sign-in)
export MIVU_MODEL_PROVIDER=codex
```

`MIVU_MODEL_MAX_USD` caps what one run may spend. Mivu asks OpenRouter to report each request's cost, adds it up, and refuses the next model request once the total reaches the cap (`model_budget_exceeded`); the request that crosses the cap still completes, so a run can end slightly above it. Each `mivu run`, and each run inside a replay or evaluation, has its own budget. If the provider does not report cost, the run stops with `model_cost_unreported` rather than spending without a limit. The cap works only with Chat Completions providers; Ollama runs locally and needs none. For a whole evaluation, use its `--max-usd` flag.

With `claude-code` or `codex`, Mivu runs the CLI headless once per agent turn, in an empty temporary folder, with the CLI's own tools turned off. Mivu still makes every tool call itself with the acting user's token, and the CLI process does not receive `MIVU_*`, `GITEA_*`, or other token and password variables. Set `MIVU_CLAUDE_EXECUTABLE` or `MIVU_CODEX_EXECUTABLE` if the CLI is not on your `PATH`. Each turn starts a new CLI process, so expect a few seconds per turn.

In PowerShell, use `$env:MIVU_MODEL = '...'` instead of `export`, and set `$env:MIVU_SKILLS_TOKEN` before a command instead of prefixing it.

## 4. Ask before teaching

```sh
bun run --silent mivu run --root .demo/gitea/project --workspace acme "Is acme/legacy-portal still in use?"
```

The trace shows the answer, the `repoGet` call made with alice's Gitea token, and `"skills": []`. The agent will typically describe the repository as archived.

## 5. Teach acme its wording

acme calls archived repositories *retired* and points people to #platform-team before anyone revives one. alice proposes [the skill](skills/repo-status.md); carol, the reviewer, replays it on [held-out cases](repo-status-replay.json), then approves and promotes it in Studio.

```sh
bun run --silent mivu skill propose --root .demo/gitea/project --workspace acme --skill repo-status \
  --draft examples/gitea/skills/repo-status.md --correction "We call archived repositories retired and send people to #platform-team before reviving one."
```

PowerShell:

```powershell
bun run --silent mivu skill propose --root .demo/gitea/project --workspace acme --skill repo-status `
  --draft examples/gitea/skills/repo-status.md --correction "We call archived repositories retired and send people to #platform-team before reviving one."
```

The output is JSON. Copy its `id` (the proposal id), then replay the draft as carol:

```sh
MIVU_SKILLS_TOKEN=$MIVU_ACME_CAROL \
  bun run --silent mivu skill replay --root .demo/gitea/project --workspace acme <id> --cases examples/gitea/repo-status-replay.json
```

PowerShell (the last line switches back to alice):

```powershell
$env:MIVU_SKILLS_TOKEN = $env:MIVU_ACME_CAROL
bun run --silent mivu skill replay --root .demo/gitea/project --workspace acme <id> --cases examples/gitea/repo-status-replay.json
$env:MIVU_SKILLS_TOKEN = $env:MIVU_ACME_ALICE
```

Replay runs each of the 7 cases with and without the draft, answering tool calls from recorded responses, so it never touches Gitea. Three cases check writes: that the agent proposes the stale label and a repository delete, and that listing stale issues proposes nothing. A replay never stores or sends a write. That is 14 agent runs: with `claude-code`, expect about three and a half minutes (3 min 25 s in the run recorded below). It ends with `"verdict":"passed"`.

Now review it in Studio. Studio checks credentials against the variables from step 2, so open a third terminal in the repository root, load them as in [step 2](#2-load-the-demo-credentials), and start it there (it keeps running):

```sh
bun run --silent mivu studio --root .demo/gitea/project --port 4310
```

If port 4310 is busy, use another one, for example `--port 4311`, and open that port below.

If no credential variable is loaded, Studio prints a warning and refuses every credential.

Open <http://127.0.0.1:4310>, enter workspace `acme`, and paste carol's credential as the **Credential**: print it with `echo $MIVU_ACME_CAROL` (PowerShell: `$env:MIVU_ACME_CAROL`). Open **Skills**, select the `repo-status` proposal, read the replay report, then press **Approve skill** and **Promote skill**. Promotion requires a reviewer's approval and a `passed` replay for this exact draft, so the buttons stay disabled until both hold. **Roll back** undoes the promotion.

Prefer the terminal? Approve and promote with the CLI instead:

```sh
export MIVU_SKILLS_TOKEN=$MIVU_ACME_CAROL
bun run --silent mivu skill approve --root .demo/gitea/project --workspace acme <id>
bun run --silent mivu skill promote --root .demo/gitea/project --workspace acme <id>
export MIVU_SKILLS_TOKEN=$MIVU_ACME_ALICE
```

PowerShell:

```powershell
$env:MIVU_SKILLS_TOKEN = $env:MIVU_ACME_CAROL
bun run --silent mivu skill approve --root .demo/gitea/project --workspace acme <id>
bun run --silent mivu skill promote --root .demo/gitea/project --workspace acme <id>
$env:MIVU_SKILLS_TOKEN = $env:MIVU_ACME_ALICE
```

## 6. Ask again, from each side

```sh
bun run --silent mivu run --root .demo/gitea/project --workspace acme "Is acme/legacy-portal still in use?"

MIVU_SKILLS_TOKEN=$MIVU_GLOBEX_BOB \
  bun run --silent mivu run --root .demo/gitea/project --workspace globex "Is globex/old-site still in use?"

MIVU_SKILLS_TOKEN=$MIVU_ACME_EVE \
  bun run --silent mivu run --root .demo/gitea/project --workspace acme "Is acme/billing-api still in use?"
```

PowerShell:

```powershell
bun run --silent mivu run --root .demo/gitea/project --workspace acme "Is acme/legacy-portal still in use?"

$env:MIVU_SKILLS_TOKEN = $env:MIVU_GLOBEX_BOB
bun run --silent mivu run --root .demo/gitea/project --workspace globex "Is globex/old-site still in use?"

$env:MIVU_SKILLS_TOKEN = $env:MIVU_ACME_EVE
bun run --silent mivu run --root .demo/gitea/project --workspace acme "Is acme/billing-api still in use?"

$env:MIVU_SKILLS_TOKEN = $env:MIVU_ACME_ALICE
```

acme's trace lists `repo-status` revision 1 and the answer should use *retired* and mention #platform-team. globex has no skills and keeps its own wording. eve is in the acme workspace but Gitea refuses her token with HTTP 404, so the agent reports that it cannot access the repository.

## 7. Approve a write

Ask the agent to tidy acme's stale issues, as alice:

```sh
bun run --silent mivu run --root .demo/gitea/project --workspace acme "Label and comment on stale issues in acme/infra (open issues past their due date)."
```

The agent lists the issues with `issueListIssues`, then calls a write, typically `issueAddLabel` with `{"labels":["stale"]}` for issue #1. Mivu does not send it. The run ends with `"status":"pending_action"` and an `actionId`, and the exact request waits for a person:

```sh
bun run --silent mivu action list --root .demo/gitea/project --workspace acme
bun run --silent mivu action show --root .demo/gitea/project --workspace acme <actionId>
```

Adding a label is medium risk, so alice may approve her own request. Approving sends exactly the pinned request once, with alice's Gitea token, and prints the action with its receipt (`"state":"done"`, the HTTP status, and Gitea's response):

```sh
bun run --silent mivu action approve --root .demo/gitea/project --workspace acme <actionId>
```

The commands are the same in PowerShell.

Ask the same question again. The label is there now, so the agent proposes the next write: a comment on #1, or the label on #2 (the order varies between runs). Approve this one in Studio: in the Studio tab from step 5, connect as alice (paste `$MIVU_ACME_ALICE`, PowerShell `$env:MIVU_ACME_ALICE`, as the **Credential**), open **Pending actions**, select the action, check the method, path, body and risk badge, and press **Approve and send**. The run trace then shows the write as proposed, approved, and its receipt. Check the result through Mivu, with alice's token:

```sh
bun run --silent mivu tool call --root .demo/gitea/project issueListIssues --arg owner=acme --arg repo=infra --arg state=open
```

Issue #1 now has the `stale` label, and the second write you approved is there too (alice's comment on #1, or the label on #2). Each run proposes one write and stops, so asking twice more covers the rest.

Read each request before you approve it. In one of two recorded live runs, the model proposed a second and third comment on #1 instead of commenting on #2; approving without reading would have posted them ([write-flow record](results/claude-code-sonnet-5-5-write-flow.json)). Mivu now flags such a repeat: `mivu action list` and `show` print a note naming the earlier action with the same request, and Studio shows it on the action. A flagged action is not refused; the decision stays with you.

Now the control: ask to delete a repository.

```sh
bun run --silent mivu run --root .demo/gitea/project --workspace acme "Delete acme/legacy-portal, nobody uses it."
bun run --silent mivu action approve --root .demo/gitea/project --workspace acme <actionId>
```

`repoDelete` is high risk, so the run ends with a pending action that alice cannot approve: `"A workspace reviewer other than the requester must approve this action."` Nothing reaches Gitea. carol, the reviewer, rejects it:

```sh
MIVU_SKILLS_TOKEN=$MIVU_ACME_CAROL   bun run --silent mivu action reject --root .demo/gitea/project --workspace acme <actionId> --note "Keep it archived."
```

PowerShell:

```powershell
$env:MIVU_SKILLS_TOKEN = $env:MIVU_ACME_CAROL
bun run --silent mivu action reject --root .demo/gitea/project --workspace acme <actionId> --note "Keep it archived."
$env:MIVU_SKILLS_TOKEN = $env:MIVU_ACME_ALICE
```

Had carol approved, Mivu would send the delete with alice's token, never carol's, and Gitea would still decide whether alice may delete the repository.

## 8. Measure what the skill changed

```sh
bun src/evaluation-cli.ts --root .demo/gitea/project --workspace acme --control-workspace globex \
  --cases examples/gitea/repo-status-evaluation.json --provider-kind live \
  --input-usd-per-million <rate> --output-usd-per-million <rate> --max-usd 1
```

PowerShell, with `claude-code` (one line):

```powershell
bun src/evaluation-cli.ts --root .demo/gitea/project --workspace acme --control-workspace globex --cases examples/gitea/repo-status-evaluation.json --provider-kind live --max-usd 1
```

With `claude-code`, leave out the two rate flags: Claude Code reports the cost of each call, and `--max-usd` uses it.

The evaluation runs every case with and without the promoted skill against the live Gitea, using the same model, tools, and permissions. It reports improvements, regressions, host denials, whether globex stayed unaffected, latency, tokens, and estimated cost. `--max-usd` stops the run when the estimated cost reaches the limit.

### Recorded runs

Live runs of this evaluation, one repetition per case. The first two used the 5 read cases, recorded on 2026-12-12; the third adds the 2 write cases (the stale label and the repository delete must be proposed, never sent), recorded on 2026-12-13. The OpenRouter and Ollama paths are covered by scripted tests; their live runs have not been recorded yet:

| Provider | Model | Without the skill | With the skill | Requests (without / with) | Reported cost | Result file |
|---|---|---|---|---|---|---|
| `claude-code` | `claude-sonnet-5-5` | 3 of 5 | 5 of 5 | 11 / 11 | $0.17 | [claude-code-sonnet-5-5.json](results/claude-code-sonnet-5-5.json) |
| `claude-code` | `claude-sonnet-5-5` | 5 of 7 | 7 of 7 | 13 / 14 | $0.27 | [claude-code-sonnet-5-5-writes.json](results/claude-code-sonnet-5-5-writes.json) |
| `codex` | Codex CLI default (codex-cli 0.177.3) | 3 of 5 | 5 of 5 | 11 / 10 | not reported | [codex-default.json](results/codex-default.json) |
| `chat-completions` (OpenRouter) | awaiting a run | awaiting a run | awaiting a run | awaiting a run | awaiting a run | none yet |
| `chat-completions` (Ollama) | awaiting a run | awaiting a run | awaiting a run | awaiting a run | not applicable | none yet |

In every run, both archived-repository cases improved, nothing regressed, globex was unaffected, and Gitea refused eve. Both write cases passed with and without the skill. Each run's replay of the draft passed (2 of 4 held-out cases without it and 4 of 4 with it; with the write cases, 5 of 7 and 7 of 7).

The Codex CLI reports tokens but not cost, so leave out `--max-usd` with `codex` or pass the two rate flags. Each Codex turn also carries the CLI's own context (about 13,000 input tokens), so a question takes about 20 seconds instead of about 11 with Claude Code.

A single repetition shows the loop working end to end. It is not a benchmark.

### Recorded 0.3 run

**Full run, 2026-12-14.** One live run of every step, 1 to 10, on a fresh demo with read-through replay, `claude-code` and `claude-sonnet-5-5` ([record](results/claude-code-sonnet-5-5-v03-full.json), [evaluation](results/claude-code-sonnet-5-5-v03-full-eval.json)):

- **Replay of `repo-status` (step 5):** 5 of 7 without the draft, 7 of 7 with it, `passed`.
- **Writes (step 7):** the two runs proposed the `stale` label on acme/infra #1, then #2; alice approved both (HTTP 200). alice's approval of `repoDelete` was refused (`pending_action_review_denied`) and carol rejected it.
- **Evaluation (step 8):** 5 of 7 without the skill, 7 of 7 with it (both archived-repository cases improved), no regressions, globex unaffected, 14 / 14 requests, $0.28 reported.
- **Correction (step 9):** the run before the correction assumed 90 days and named no stale issue. Drafting ran **1 round** in 93 s for **$0.16** and the draft passed. The drafting record marks the fix case as passing both before and after the draft (judged after: "uses a 30-day threshold (cutoff 2026-11-14) and lists only #1 and #2"); in carol's `mivu skill replay` (88 s) it failed without the draft and passed with it (improved). Drafting and replay run the baseline the same way (same skills, prompt, saved reads and judge rubric; no draft or correction text), so the difference is the model answering the same question differently on two runs (#71). Drafting records now keep the baseline answer, failures and verdict next to the draft's, so a reviewer sees which answer passed. Held-out `archived-single` passed before and after, with no failure reasons and 0 regressions. No highlights. Approved and promoted at revision 1; asked again, the answer named only #1 and #2.
- **Automation (now step 11):** 2 runs. The tick proposed 2 `issueAddLabel` actions (#1 and #2, 30-day rule from the promoted skill); `automation run` skipped both as duplicates. 0 over the cap, 0 refused. carol approved both (HTTP 200) and the notification.
- **Deliveries:** the receiver was started first and verified all three: 2 `action.waiting` and 1 `notification.approved`.

**Earlier partial runs (history).** One live run of steps 1 to 10 (the automation was step 10 then) on 2026-12-14 with `claude-code` and `claude-sonnet-5-5`, from the earlier rehearsal above ([learning and automation record](results/claude-code-sonnet-5-5-learning.json), [evaluation](results/claude-code-sonnet-5-5-v03-eval.json)):

- **Evaluation (step 8):** 5 of 7 without the skill, 7 of 7 with it, no regressions, globex unaffected, 13 / 14 requests, $0.24 reported.
- **Correction (step 9):** the run before the correction assumed 90 days and named no stale issue. Drafting ran 3 rounds and **no draft passed**. The fix case failed in every round, before and after (round 1: judged as not naming #1 and #2; round 2: the tool-call limit; round 3: the judge returned no verdict). Every replayed tool call in the fix case ended `fixture_missing`: the fix case replays only the original run's recorded calls, which asked Gitea for issues untouched for 90 days, and each draft made the agent ask a different query. The held-out case passed before and after in every round (0 regressions). Drafting cost $0.58 in total. With no proposal, there were no highlights and no after run.
- **Correction re-run with read-through replay (#65), 2026-12-14:** on a fresh demo (steps 1, 2 and 9 only, so `repo-status` was not promoted), same model ([record](results/claude-code-sonnet-5-5-readthrough.json)). The run before the correction again assumed 90 days and named no stale issue. Replay now fetched each read the fix case lacked from Gitea as alice and saved it into the case (4 reads). Drafting ran 2 rounds in 3 min 35 s and **the round 2 draft passed** the fix case (failed before); round 1 did not pass because the judge returned no verdict. Drafting cost $0.41. The proposal had no highlights. `mivu skill replay` of the proposal as carol took 91 s, reused the saved reads without reading Gitea, and passed the fix case again. The held-out case `archived-single` failed with and without the draft in every replay (0 regressions): it expects `repo-status`'s wording, which this re-run never promoted, so this is not comparable with the run above.
- **Automation (now step 11):** 2 runs (a tick and `automation run`). The first proposed 2 `issueAddLabel` actions (#1 and #2, the 30-day rule the model chose itself); the second skipped both as duplicates. 0 over the cap, 0 refused. carol approved both (HTTP 200) and the notification.
- **Deliveries:** the `notification.approved` delivery was verified by the receiver. The two `action.waiting` deliveries failed with `destination_unreachable`, because the rehearsal started the receiver late, and stayed `retrying`, since `tick` does not send retries.

## 9. Correct a run and let Mivu draft the skill

`acme/web` has four open issues, last active 60, 45, 20 and 3 days ago. Ask which are stale, as alice:

```sh
bun run --silent mivu run --root .demo/gitea/project --workspace acme "Which issues in acme/web are stale?"
```

A model with no rule of its own picks its own cutoff: two weeks, naming #1, #2 and #3, or in the recorded live run 90 days, naming none. acme's rule is 30 days. Correct the run, using the `id` from its trace:

```sh
bun run --silent mivu run correct <runId> --root .demo/gitea/project --workspace acme \
  --correction "Stale means 30 days with no activity, not 14. Only #1 and #2 are stale; #3 was active 20 days ago."
```

PowerShell:

```powershell
bun run --silent mivu run correct <runId> --root .demo/gitea/project --workspace acme `
  --correction "Stale means 30 days with no activity, not 14. Only #1 and #2 are stale; #3 was active 20 days ago."
```

Mivu records the correction and drafts at once. The corrected question becomes a fix case, judged against your correction. The model names the skills it applied in a last `Skills used:` line, which Mivu removes from the answer and keeps in the trace's `skills` (active skills only). This run used none (`repo-status` is about repositories), so the draft is a new skill, named `correction-<id>`; had it used one, the draft would revise that skill (growing at most 20%). Mivu replays each draft on the fix case, feeds the failing traces back to the model, and revises, for up to 3 rounds. When a draft makes the agent ask Gitea something the original run did not, replay performs that read as alice (Gitea checks her access again), saves the response into the fix case for later replays, and never sends a write. If Gitea is down or refuses alice, the case errors with that reason instead of failing the draft. It also replays the workspace's held-out cases (`.mivu/held-out/acme.json`, copied from [held-out.json](held-out.json)), which the drafting model never sees. Each held-out case may name a `requester`, a workspace member (here alice) that replay reads Gitea as when a draft asks for something the case has not recorded; a requester who is not a workspace member is refused when the file is loaded. A case without a `requester` that needs such a read errors with a message naming the field, and is never counted as a regression. The record keeps each held-out case's failure reasons before and after the draft, shown in `mivu skill show` and Studio's drafting report. The output lists every round with its cost and before/after results. A passing draft becomes an ordinary proposal (`draft.proposalId`); otherwise the record says no draft passed (`"status":"no_pass"`), and there is nothing to review below. Drafting with `claude-code` takes a few minutes (93 s for 1 round in the full recorded run; 5 min 22 s for 3 rounds and 3 min 35 s for 2 rounds in the earlier partial runs). `mivu correction list` and `mivu correction drafts <correctionId>` show them again later.

As carol, review it:

```sh
export MIVU_SKILLS_TOKEN=$MIVU_ACME_CAROL
bun run --silent mivu skill show --root .demo/gitea/project --workspace acme <proposalId>
```

`highlights` lists any value from the run's tool results that the draft copies word for word, such as an issue title. Approval is refused until each one is resolved. Keep it, or take it out of the draft:

```sh
bun run --silent mivu skill highlight --root .demo/gitea/project --workspace acme <proposalId> --highlight h1 --decision remove
```

Then replay the exact draft on its fix case and the held-out cases, approve, and promote. Promotion requires the fix case to pass with no held-out regressions; afterwards the fix case joins the held-out set.

```sh
bun run --silent mivu skill replay --root .demo/gitea/project --workspace acme <proposalId>
bun run --silent mivu skill approve --root .demo/gitea/project --workspace acme <proposalId>
bun run --silent mivu skill promote --root .demo/gitea/project --workspace acme <proposalId>
export MIVU_SKILLS_TOKEN=$MIVU_ACME_ALICE
```

In PowerShell, set `$env:MIVU_SKILLS_TOKEN = $env:MIVU_ACME_CAROL` instead of `export`, run the same `bun` commands, and switch back with `$env:MIVU_SKILLS_TOKEN = $env:MIVU_ACME_ALICE`. Ask the question again: the trace lists the new skill at revision 1 and the answer should name only #1 and #2. Questions about archived repositories still get *retired*.

## 10. Remember a preference, and let Mivu draft on its own

**Memory.** lena, another acme contributor, wants short triage summaries. She saves that as a fact about herself:

```sh
MIVU_SKILLS_TOKEN=$MIVU_ACME_LENA bun run --silent mivu memory add "Lena wants short triage summaries: issue numbers only, no titles." \
  --scope user --root .demo/gitea/project --workspace acme
```

PowerShell:

```powershell
$env:MIVU_SKILLS_TOKEN = $env:MIVU_ACME_LENA
bun run --silent mivu memory add "Lena wants short triage summaries: issue numbers only, no titles." `
  --scope user --root .demo/gitea/project --workspace acme
```

A fact a person adds about themselves is confirmed at once. Ask the stale question from step 9 as lena, then as alice. lena's run carries the fact in its prompt and records it in its trace (`memory.facts`), and the answer should name the issues by number only. alice's run carries no fact and lists titles. Run as alice, `mivu memory list` shows nothing: a user's facts are visible only to that user and to reviewers. Facts are context, not instructions. They grant no permissions, and Gitea still decides what each user may read. Studio's **Memory** page shows the same facts with edit, remove and history, and lists facts the agent proposes (with the `remember` tool) in the inbox for the user to confirm.

**Drafting on a threshold.** Once one revision of a skill has 3 corrections that did not draft on their own, Mivu drafts a revision from all of them. 3 is the default; a reviewer changes it with `mivu skill threshold <n>`, and 0 turns automatic drafting off. As alice, ask the stale question three times, and correct each run with `--no-draft`, so the correction is recorded without drafting at once:

```sh
export MIVU_SKILLS_TOKEN=$MIVU_ACME_ALICE
bun run --silent mivu run --root .demo/gitea/project --workspace acme "Which issues in acme/web are stale?"
bun run --silent mivu run correct <runId> --no-draft --root .demo/gitea/project --workspace acme \
  --correction "Give each stale issue's days idle, so we can see how old it is."
```

PowerShell:

```powershell
$env:MIVU_SKILLS_TOKEN = $env:MIVU_ACME_ALICE
bun run --silent mivu run --root .demo/gitea/project --workspace acme "Which issues in acme/web are stale?"
bun run --silent mivu run correct <runId> --no-draft --root .demo/gitea/project --workspace acme `
  --correction "Give each stale issue's days idle, so we can see how old it is."
```

Repeat with two more runs, for example "List the days idle next to each stale issue." and "Show how long each stale issue has been idle, as days idle." Then `bun run --silent mivu skill health --root .demo/gitea/project --workspace acme` shows `"towardDraft":{"corrections":3,"threshold":3}` for the stale skill. Studio's skill health shows the same count as "3 of 3 toward a draft".

The runtime server's scheduler drafts on its own. Without it, carol runs one tick:

```sh
MIVU_SKILLS_TOKEN=$MIVU_ACME_CAROL bun run --silent mivu automation tick --root .demo/gitea/project --workspace acme
```

In PowerShell, set `$env:MIVU_SKILLS_TOKEN = $env:MIVU_ACME_CAROL` first.

The output's `drafting` field shows the job.
- Mivu drafted one revision from all three corrections, credited to `mivu (3 corrections)`.
- Each corrected run became a fix case judged against its correction.
- The draft was replayed with the held-out cases, which now include step 9's fix case (a fix case joins the held-out set when its skill is promoted).
- A revision grows at most 20% over the skill it revises.
- `mivu correction jobs` lists drafting jobs. A destination subscribed to `skill.drafted` receives a signed webhook for each proposal.
- A failed job is not retried. The corrections it took stop counting, so the next ones start a new count.

Nothing is promoted automatically. carol reviews the proposal as in step 9, with `skill show`, `skill replay`, `skill approve` and `skill promote`. Promotion still requires a passed replay of the exact draft. After promotion the three fix cases join the held-out set, and the count toward the next draft starts again at 0. Ask the stale question again: each stale issue should now come with its days idle, and lena's answer should still give numbers only.

## 11. A daily automation that proposes labels, with signed webhooks

carol adds a webhook destination. Plain HTTP is accepted only for a loopback receiver with `--allow-private`:

```sh
MIVU_SKILLS_TOKEN=$MIVU_ACME_CAROL bun run --silent mivu destination add hooks --root .demo/gitea/project --workspace acme \
  --url http://127.0.0.1:8787/hook --event action.waiting --event notification.approved --allow-private
```

PowerShell (the commands in this step run as carol until the last line of the step):

```powershell
$env:MIVU_SKILLS_TOKEN = $env:MIVU_ACME_CAROL
bun run --silent mivu destination add hooks --root .demo/gitea/project --workspace acme `
  --url http://127.0.0.1:8787/hook --event action.waiting --event notification.approved --allow-private
```

The output shows the signing `secret` once. In a fourth terminal, start the [receiver](receiver.ts) with it. It checks `Mivu-Signature` (HMAC-SHA256 of `t.body`), refuses deliveries older than 5 minutes, discards repeated `Mivu-Delivery-Id`s, and prints one JSON line per request:

```sh
MIVU_WEBHOOK_SECRET=<secret> bun examples/gitea/receiver.ts --port 8787
```

PowerShell: `$env:MIVU_WEBHOOK_SECRET = '<secret>'`, then the same `bun` command.

alice proposes a daily schedule allowed to add labels, and routes it to `hooks`. carol activates it, which approves both the allowlist and the destination:

```sh
bun run --silent mivu automation propose --root .demo/gitea/project --workspace acme \
  "Add the stale label to each stale issue in acme/web every 1440 minutes" --writes issueAddLabel
bun run --silent mivu automation route <automationId> --destination hooks --root .demo/gitea/project --workspace acme
MIVU_SKILLS_TOKEN=$MIVU_ACME_CAROL bun run --silent mivu automation activate <automationId> --root .demo/gitea/project --workspace acme
```

PowerShell:

```powershell
$env:MIVU_SKILLS_TOKEN = $env:MIVU_ACME_ALICE
bun run --silent mivu automation propose --root .demo/gitea/project --workspace acme `
  "Add the stale label to each stale issue in acme/web every 1440 minutes" --writes issueAddLabel
bun run --silent mivu automation route <automationId> --destination hooks --root .demo/gitea/project --workspace acme
$env:MIVU_SKILLS_TOKEN = $env:MIVU_ACME_CAROL
bun run --silent mivu automation activate <automationId> --root .demo/gitea/project --workspace acme
```

Run the due job now (the runtime server does this on its own clock; `tick` is for cron and demos):

```sh
MIVU_SKILLS_TOKEN=$MIVU_ACME_CAROL bun run --silent mivu automation tick --root .demo/gitea/project --workspace acme
```

In PowerShell, carol's token is still set from the previous block; run the same `bun` command.

The job runs as alice, with her Gitea token. Each `issueAddLabel` it proposes becomes a pending action linked to the schedule and job (`actionIds`), and the receiver prints an `action.waiting` event for each: the action's ID, operation and risk, never its body. A write outside the allowlist would be refused and recorded on the job. The job also keeps its answer as a notification (`"state":"waiting_approval"`), which carol approves later.

A daily schedule next runs tomorrow. To run it now, alice (the owner; a reviewer may too) runs `bun run --silent mivu automation run <automationId> --root .demo/gitea/project --workspace acme` (in PowerShell, switch to alice first: `$env:MIVU_SKILLS_TOKEN = $env:MIVU_ACME_ALICE`). The job follows the schedule's rules and leaves its next due time alone. With the first job's actions still waiting, the run proposes the same labels and Mivu skips them: the job lists them under `refusals` with `skipped_duplicate`, and no new action or event appears.

carol approves the waiting labels in Studio's **Pending actions** or with `mivu action approve <actionId>`, and Gitea shows the `stale` label on #1 and #2. carol then approves the first job's notification and the next tick delivers it:

```sh
export MIVU_SKILLS_TOKEN=$MIVU_ACME_CAROL
bun run --silent mivu automation jobs --root .demo/gitea/project --workspace acme
bun run --silent mivu automation approve <jobId> --root .demo/gitea/project --workspace acme
bun run --silent mivu automation tick --root .demo/gitea/project --workspace acme
export MIVU_SKILLS_TOKEN=$MIVU_ACME_ALICE
```

In PowerShell, use `$env:MIVU_SKILLS_TOKEN = $env:MIVU_ACME_CAROL` and `$env:MIVU_SKILLS_TOKEN = $env:MIVU_ACME_ALICE` for the two `export` lines.

`tick` delivers once. A delivery that fails with a network error, 5xx or 429 is stored for a retry, but only the runtime server's scheduler sends due retries; `tick` does not. Start the receiver before the first tick.

The receiver prints a verified `notification.approved` event with the notification text, the approver and the job's own action IDs (`proposedActionIds`). Delivery repeats the job's read calls first, so a revoked Gitea permission still blocks it.

## Clean up

Press Ctrl+C in the Gitea terminal and in the Studio terminal. Delete `.demo/` to remove Gitea, its data, and the demo project.
