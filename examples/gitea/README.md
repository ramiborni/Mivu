# Gitea quickstart

Connect Mivu to [Gitea](https://about.gitea.com), a self-hosted Git service, teach one organization's agent its own wording without changing the other's, then let the agent propose writes that a person approves. Everything runs on your machine. Gitea itself enforces who can see what.

You need [Bun](https://bun.sh) 1.4 or later and a model that supports tool calls (see [Choose a model](#choose-a-model)).

**Measured:** one scripted rehearsal on 2026-12-12, from a fresh clone through step 7 with Claude Code and `claude-sonnet-5-5`, took 4 min 55 s on Windows: about 30 s to start Gitea (including its download), 1 min 36 s for the replay, 2 min for the evaluation, and under 20 s for each other step. Studio's approve and promote took seconds. That is one rehearsal, not a guarantee: download speed and model latency vary.

The write cases added on 2026-12-13 lengthen it. Measured with the same model, not as a full rehearsal: the 7-case replay took 3 min 25 s (was 1 min 36 s), the 7-case evaluation 2 min 53 s (was 2 min), and each write run 12 to 24 s. Step 7 adds three runs, two approvals and one rejection, so expect roughly 3 more minutes than before.

## 1. Start Gitea and register the tools

From the repository root:

```sh
bun install
bun examples/gitea/demo.ts
```

`bun install` fetches Studio's two dependencies (React); the CLI needs none.

The first run downloads Gitea 1.27.3 (about 100 MB) into `.demo/bin` and checks its SHA-256. The script then:

- starts Gitea on a random loopback port with a fresh database in `.demo/gitea`;
- creates two private organizations, each a Mivu workspace: **acme** (alice contributes, carol reviews) and **globex** (bob reviews), plus **eve**, who belongs to neither;
- creates private repositories: `acme/billing-api` (2 open issues), `acme/infra`, `acme/legacy-portal` (archived), `globex/storefront`, and `globex/old-site` (archived);
- seeds three open issues in `acme/infra`: #1 and #2 are past their due date (stale), #3 is due next month, and a `stale` label;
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

Ask the same question again. The label is there now, so the agent proposes the next write, typically a comment on #1. Approve this one in Studio: in the Studio tab from step 5, connect as alice (paste `$MIVU_ACME_ALICE`, PowerShell `$env:MIVU_ACME_ALICE`, as the **Credential**), open **Pending actions**, select the action, check the method, path, body and risk badge, and press **Approve and send**. The run trace then shows the write as proposed, approved, and its receipt. Check the result through Mivu, with alice's token:

```sh
bun run --silent mivu tool call --root .demo/gitea/project issueListIssues --arg owner=acme --arg repo=infra --arg state=open
```

Issue #1 now has the `stale` label and alice's comment. Asking twice more covers #2; each run proposes one write and stops.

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

## Clean up

Press Ctrl+C in the Gitea terminal and in the Studio terminal. Delete `.demo/` to remove Gitea, its data, and the demo project.
