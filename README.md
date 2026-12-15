<h1 align="center">
  <img src="docs/media/mivu.svg" alt="Mivu" width="100%">
</h1>

<p align="center">
  <strong>Give your app an agent that works with each user’s permissions.</strong><br>
  Connect your OpenAPI document, choose the tools, and review every write before it runs.
</p>

<p align="center">
  <a href="examples/gitea/README.md"><strong>Try the Gitea demo</strong></a> &nbsp; · &nbsp;
  <a href="#mivu-studio">Explore Studio</a> &nbsp; · &nbsp;
  <a href="#connect-your-own-app">Connect your app</a> &nbsp; · &nbsp;
  <a href="sdk/README.md">SDKs</a> &nbsp; · &nbsp;
  <a href="docs/ROADMAP.md">Roadmap</a>
</p>

![Mivu Studio shows the agent listing Gitea issues and proposing a stale label for issue 1. The request is waiting for approval.](docs/media/studio-run.png)

> **Early development** · 0.4 is on `main`: memory of per-user and per-workspace facts and drafting on a threshold, on top of writes with approval, learning from corrections, and scheduled automations with signed webhooks. Experimental interfaces may change. There is no tagged release yet. See the [roadmap](docs/ROADMAP.md).

## What it does

- **Connects to the app you already have.** `mivu init` reads an OpenAPI 3 or Swagger 2 document and proposes tools with typed inputs. Nothing is registered until you approve it, and `--sync` shows what changes when the app's API does.
- **Leaves access control to the app.** Every tool call goes to your app with the acting user's credential, so your app decides what they can see. Credentials never reach the model.
- **Learns per workspace, with review.** A workspace member proposes a skill, such as house terminology or a procedure. A reviewer replays it against held-out cases, approves it, and promotes it. Other workspaces are unaffected, and every revision can be rolled back.
- **Writes only with approval.** The agent can propose a POST, PUT, PATCH or DELETE. A person approves it before anything is sent, and every outcome is recorded. See [Writes with approval](#writes-with-approval).
- **Learns from corrections.** Say what a run got wrong, or give a reason when you reject an action, and Mivu drafts the skill itself, replays it, and revises it for up to 3 rounds. Once a skill gathers enough corrections, Mivu drafts a revision from them on its own. A person still approves and promotes it. See [Learning from corrections](#learning-from-corrections) and [Drafting on a threshold](#drafting-on-a-threshold).
- **Remembers, without granting access.** Facts about a user or a workspace, kept apart from skills, give each run context. A fact never grants a permission: the host still decides every call. See [Memory](#memory).
- **Runs on a schedule.** An automation can propose writes from a reviewed allowlist, and Mivu tells your systems through signed webhooks. See [Automations and webhooks](#automations-and-webhooks).
- **Shows its evidence.** Every run records the question, the skills applied, each tool call, and the answer. An evaluation compares the same agent with and without a learned skill and reports improvements, regressions, access denials, and cost.

## Try it with Gitea

Start with [Bun](https://bun.sh) 1.4 or later. From the repository root, run these commands and leave the demo running in this terminal.

```sh
bun install
bun examples/gitea/demo.ts
```

The demo starts Gitea locally, creates two private organizations and registers three read tools and three write operations. In a second terminal, [load the demo credentials](examples/gitea/README.md#2-load-the-demo-credentials) and [choose a model](examples/gitea/README.md#3-choose-a-model). Then start Studio.

```sh
bun run --silent mivu studio --root .demo/gitea/project --port 4310
```

Open [Studio on port 4310](http://127.0.0.1:4310), connect to `acme` with the demo credential for Alice, and ask **“Is acme/legacy-portal still in use?”** You can also ask from the terminal.

```sh
bun run --silent mivu run --root .demo/gitea/project --workspace acme "Is acme/legacy-portal still in use?"
```

Follow the [full quickstart](examples/gitea/README.md) to teach acme its terminology and [review a write](examples/gitea/README.md#7-approve-a-write). The [recorded runs](examples/gitea/README.md#recorded-runs) include one Claude Code evaluation that improved from 5 of 7 cases to 7 of 7 with the skill, with no regressions, for $0.27. This was a single run.

The [0.3 live run](examples/gitea/README.md#recorded-03-run) of the whole quickstart (steps 1 to 10, 2026-12-14), also with `claude-sonnet-5-5`: the evaluation went from 5 of 7 to 7 of 7 with no regressions for $0.28. The correction drafted a passing skill in 1 round for $0.16 with no held-out regressions and no highlights; carol's replay passed (fix case improved) and the promoted skill named only #1 and #2. The daily automation proposed 2 labels, skipped 2 duplicates on its second run, and all three webhooks (2 `action.waiting`, 1 `notification.approved`) were verified by the receiver. An earlier partial 0.3 run, before read-through replay, found no passing draft; it is kept in the same section as history.

## Mivu Studio

Studio is the local review interface. In the example above, the agent found overdue issues in `acme/infra` and proposed adding the `stale` label to issue #1. Open the pending action to see exactly what Gitea would receive.

<details>
<summary><strong>Open a workspace</strong> · Connect, search runs and pick up a draft</summary>

![Connect to a workspace with a member credential.](docs/media/studio-connect.png)

Search recent runs or filter for requests that need review. The composer keeps your draft while you check a skill or an action in the same workspace.

![The acme workspace shows the latest run, pending writes, skill review and scheduled jobs.](docs/media/studio-workspace.png)

</details>

<details>
<summary><strong>Review a write</strong> · Request body, risk and approval</summary>

Check the requester, source run and expiry time. Studio flags repeated requests and explains why an approval is blocked. Open **Details** to follow the action from proposal to receipt.

![The pending actions inbox shows a proposed POST, its JSON body, the time left to approve and the approval controls.](docs/media/studio-inbox.png)

</details>

<details>
<summary><strong>Teach a workspace</strong> · Skill changes and before-and-after replays</summary>

The acme team calls archived repositories *retired*. Compare the proposed wording with the answers on each held-out case before promoting it. Other workspaces keep their own terminology.

![The repo-status draft and replay report show which cases improved and the answers with and without the draft.](docs/media/studio-replay.png)

</details>

<details>
<summary><strong>Review a scheduled job</strong> · Schedules, results and delivery</summary>

Open the source run to check how the agent found overdue issues. A reviewer decides whether to deliver the result.

![A scheduled Gitea check lists two overdue issues and waits for a reviewer to approve delivery.](docs/media/studio-jobs.png)

</details>

<details>
<summary><strong>Use Studio on a phone</strong> · Find a run, inspect a proposal and review the request</summary>

<p align="center">
  <img src="docs/media/studio-mobile-nav.png" width="31%" alt="Run history and workspace navigation">
  <img src="docs/media/studio-mobile-run.png" width="31%" alt="Proposed label in the conversation">
  <img src="docs/media/studio-mobile-action.png" width="31%" alt="Request details and action timeline">
</p>

</details>

The screenshots use a local Gitea workspace and a scripted model. [Watch a recorded skill review with Claude Code](docs/media/studio-demo.gif) in the earlier Studio interface, or [record your own](docs/media/README.md).

## Writes with approval

The agent never sends a write by itself. These are the parts:

- **Pending action.** When the agent wants to write, the run stops and records the exact method, path and JSON body. The body is checked against the operation's schema first. Approving sends exactly that request; no model is involved after approval. A pending action expires after 24 hours.
- **Risk level.** Each write operation is low, medium or high risk. DELETE defaults to high; POST, PUT and PATCH to medium. An `x-mivu-risk` extension in the OpenAPI file can suggest a level, and the reviewer can change it when registering the operation (`mivu init --apply ... --risk <level> --by <reviewer>`). The change is recorded.
- **Approval rules.** The requester may approve their own low or medium risk action. A high-risk action needs a workspace reviewer who is not the requester. An operation can also be marked reviewer required (`--reviewer-required`), whatever its risk.
- **Whose credentials.** The approved request runs with the requester's credentials, never the reviewer's, so the host still decides what the requester may do. At approval, Mivu re-checks the action against the current contract and policy and refuses it if anything changed.
- **Receipt.** Mivu writes a ledger entry before sending, sends an `Idempotency-Key` header when the operation supports one, and records the response as the action's receipt: status, response, approver and time.
- **Uncertain and reconcile.** If the request times out or the connection drops, Mivu cannot know whether the host applied it. The action is marked `uncertain`, and Mivu never retries it. A reviewer reconciles it as done or not done (`mivu action reconcile <id> --done|--not-done`), optionally after checking with a read operation (`--check <operation>`).
- **Duplicates.** If an action repeats a request that is pending or was done in the last 24 hours, it is flagged as a duplicate. It is not refused, so read each request before you approve it.

Replays and evaluations never send writes. Their cases assert what the agent proposed instead. Studio has a Pending actions inbox and a view for uncertain actions; `mivu action` and the runtime API do the same from a terminal or your app.

## Learning from corrections

A correction is the whole request. These are the parts:

- **Correcting a run.** The requester or a workspace reviewer runs `mivu run correct <runId> --correction "..."`, or presses **Correct this** in Studio. Mivu records the correction and drafts a skill from it; `--no-draft` only records it. Every correction is kept as a possible case either way.
- **Correcting through a rejection.** A reviewer rejecting a pending action can give a reason (`--note`), the body it should have had (`--suggested-body`), and ask for a draft (`--draft`, off by default). With `--judge`, the reason becomes the fix case's rubric.
- **The improve loop.** The workspace model writes a draft, or a revision of the active skill the run used. The model reports the skills it applied in a final `Skills used:` line, and Mivu keeps only the names of active skills, so the drafting model never chooses which skill to revise. The corrected question becomes a fix case, with up to 2 suggested variations. Mivu replays each draft on them, feeds the failing traces back, and revises: one draft per round, at most 3 rounds.
- **Held-out cases stay hidden.** The drafting model never sees the workspace's held-out cases or their results. They are replayed for the final gate and the reviewer's report only.
- **Limits.** In every round, a draft must stay within 16,000 characters and grow at most 20% over the skill it revises. Drafting and its replays count toward the model spending cap.
- **Highlighted values.** Any value from the run's tool results that the draft copies word for word is highlighted, and approval is refused until a reviewer keeps or removes each one. Remove asks the model to rewrite the affected sentences, checks that the value is gone, and requires a new replay of the fix case.
- **Promotion gate.** The fix case must pass with zero held-out regressions; the fix case then joins the held-out set. Nothing is promoted automatically, a promoted skill applies to new runs only, and it rolls back like any other.
- **Judged expectations.** A case can expect `judge: <rubric>`, scored pass or fail by the workspace model with its reason and labelled "judged" in replay and evaluation output. A write expectation is never decided by a judge alone.

`mivu skill health` shows how many runs used each active skill, how many corrections it received, and how many count toward an automatic draft.

## Drafting on a threshold

- **The count.** A correction made against a revision of a skill counts toward a draft until a draft takes it. Run corrections recorded with `--no-draft` count; a correction that already drafted on its own does not, and neither does a rejection without `--draft`. A correction turned into a fact stops counting. Promoting a new revision starts the count again.
- **The threshold.** 3 by default. A reviewer changes it with `mivu skill threshold <n>` (0 to 20; 0 turns automatic drafting off), and anyone in the workspace can read it.
- **The draft.** When a revision reaches the threshold, the runtime scheduler (or `mivu automation tick`) runs one drafting job. The job drafts a revision from up to 10 of the corrections, oldest first, and each one becomes a fix case. Drafting follows the improve loop's rules: held-out cases stay hidden, a revision grows at most 20%, and drafting counts toward the spending cap. The proposal is credited to `mivu (N corrections)`.
- **No loops.** A skill with an open proposal is skipped. A job that fails is recorded with its reason and not retried, and the corrections it took stop counting.
- **Review is unchanged.** Nothing is promoted automatically. A reviewer replays, approves and promotes the proposal like any other, and its fix cases then join the held-out set. `mivu correction jobs` lists the jobs. Destinations can subscribe to `skill.drafted`, which carries the proposal, the correction IDs and each round's results, never the trace or tool results.

## Memory

Facts about one user ("Lena wants short triage summaries") or about the workspace ("Releases ship on Tuesdays"). Facts are stored apart from skills.

- **Context, never access.** Each run's prompt carries the requesting user's confirmed facts and the workspace's, under a heading that says they are context, not instructions. A fact grants no permission and changes no policy: the host still decides every call with the user's own credential.
- **Who decides.** A user's own fact is confirmed by that user, and a workspace fact by a reviewer. A fact a person adds is confirmed at once when they may confirm it. Facts the agent proposes (the `remember` tool, at most 3 per run) and facts made from a correction (`mivu correction fact`) wait as proposals. A proposed fact that copies a value from the run's tool results is highlighted; the value must be kept or removed before the fact is confirmed.
- **Who sees what.** Members see their own facts and the workspace's. Reviewers see everyone's. The user and reviewers can edit or remove a fact, and every change is kept in its history.
- **Limits, set by the developer.** One line of 1 to 280 characters per fact, and duplicates are refused. The defaults are 100 facts per user, 300 per workspace and 50 waiting proposals (`MIVU_MEMORY_MAX_USER_FACTS`, `MIVU_MEMORY_MAX_WORKSPACE_FACTS`, `MIVU_MEMORY_MAX_PROPOSED`). A prompt carries at most 25 facts and 2,000 characters per scope, newest first (`MIVU_MEMORY_PROMPT_FACTS`, `MIVU_MEMORY_PROMPT_CHARS`). The trace records which facts a run used and how many were left out.
- **Replays use the recorded facts.** Fix cases and held-out cases keep the facts their run used, so replays never read live memory.
- **Erasure.** `mivu memory remove --user <id> --all` erases every fact about a user, history included. It also replaces the fact text kept in run traces, drafts and held-out cases with a removed marker.

`mivu memory add|list|confirm|reject|edit|remove|history|highlight`, the runtime API and all nine SDKs manage facts. Studio has a Memory page, proposed facts in the inbox, and the facts each run used.

## Automations and webhooks

- **Write allowlist.** A schedule can list the write operations it may propose (`mivu automation propose ... --writes issueAddLabel`). A reviewer approves the list when activating the schedule. A write outside it is refused and recorded on the job; an empty list keeps the schedule read-only.
- **The owner's credentials and the 0.2 rules.** The job runs as the schedule's owner. Each write it proposes becomes a pending action linked to the schedule, job and run, and is approved under the [0.2 rules](#writes-with-approval). A job that proposed actions still ends with a notification to approve, carrying their IDs.
- **Duplicates, caps and pausing.** An action identical to one pending or done in the last 24 hours is skipped and recorded as `skipped_duplicate`. A run proposes at most 5 actions. A schedule pauses itself, with a reason, when 20 of its actions are waiting; its owner or a reviewer resumes it.
- **Scheduling.** The runtime server runs due schedules on its own clock, and job leases keep two servers from running the same job. `mivu automation tick` still works for cron, and `mivu automation run <id>` runs a schedule once now (its owner or a reviewer).
- **Destinations.** A reviewer adds named HTTPS destinations (`mivu destination add|list|remove|rotate`) subscribed to `notification.approved`, `action.waiting` or both. Choosing or changing a schedule's destination needs approval. Addresses that resolve to private, loopback or link-local networks are refused unless the destination allows them (`--allow-private`). The secret is shown once, stays on the server and never reaches the model. After a rotation the old secret stays valid for 24 hours.
- **Payloads.** Every delivery carries its ID, event, workspace and time. `notification.approved` adds the automation, job, approved text, approver and proposed action IDs; the job's read calls are repeated first, so a revoked permission still blocks it. `action.waiting` carries the action's ID, operation and risk, never its body. Neither carries the trace or tool results.

**Delivery is the only place Mivu retries on its own.** (A read waits and tries again only when the host asks with `Retry-After`.) A webhook is a notice, so sending it twice is harmless: every delivery carries a `Mivu-Delivery-Id` that receivers use to discard repeats. Network errors, 5xx and 429 are retried, 5 attempts over about an hour (after 1, 5, 15 and 40 minutes); other 4xx fail at once. A delivery whose attempts run out is marked `uncertain` and settled by the reconcile step. Host writes are different: sending one twice can change data twice, so Mivu never retries them, and a reviewer reconciles an uncertain write instead.

### Verify a delivery

Each delivery has a `Mivu-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "t.body">` header, with one `v1` for each secret still valid. Verify the raw request body before parsing it, and reject anything older than 5 minutes. During the 24 hours after a rotation, pass both secrets.

TypeScript (Node or Bun):

```ts
import { createHmac, timingSafeEqual } from "node:crypto";

/** True when the Mivu-Signature header signs this raw body with one of the secrets, at most 5 minutes ago. */
export function verifyMivuSignature(header: string, body: string, secrets: string[], nowSeconds = Date.now() / 1000) {
  const parts = header.split(",").map((part) => part.trim().split("="));
  const t = Number(parts.find(([key]) => key === "t")?.[1]);
  if (!Number.isInteger(t) || Math.abs(nowSeconds - t) > 300) return false;
  const given = parts.filter(([key]) => key === "v1").map(([, value]) => Buffer.from(value ?? ""));
  return secrets.some((secret) => {
    const expected = Buffer.from(createHmac("sha256", secret).update(t + "." + body).digest("hex"));
    return given.some((value) => value.length === expected.length && timingSafeEqual(value, expected));
  });
}
```

Python 3.10+:

```python
import hashlib
import hmac
import time


def verify_mivu_signature(header: str, body: bytes, secrets: list[str], now: float | None = None) -> bool:
    """True when the Mivu-Signature header signs this raw body with one of the secrets, at most 5 minutes ago."""
    pairs = [part.strip().partition("=") for part in header.split(",")]
    t = next((value for key, _, value in pairs if key == "t"), "")
    if not t.isdigit() or abs((time.time() if now is None else now) - int(t)) > 300:
        return False
    signed = t.encode() + b"." + body
    given = [value for key, _, value in pairs if key == "v1"]
    return any(
        hmac.compare_digest(hmac.new(secret.encode(), signed, hashlib.sha256).hexdigest(), value)
        for secret in secrets
        for value in given
    )
```

Then discard any `Mivu-Delivery-Id` you have already handled. Both snippets are tested against Mivu's signing code (`tests/webhook-snippets.test.ts`), and the Gitea demo's [receiver](examples/gitea/receiver.ts) is a complete example.

## Demos

| Demo | What it shows | Runs on |
|---|---|---|
| [Gitea](examples/gitea/README.md) | The quickstart: learning a workspace skill, then labelling and commenting on stale issues with approval. A repository delete comes back high risk and blocked for a contributor. | Windows, Linux, macOS (single binary) |
| [Vikunja](examples/vikunja/README.md) | The host refusing a user: a read-only member's approved task update is refused by Vikunja (HTTP 403) and recorded as a failed receipt. | Windows, Linux, macOS (single binary) |
| [Chatwoot](examples/chatwoot/README.md) | Customer-facing writes: replying to and resolving conversations, and Chatwoot refusing an agent outside the inbox. | Linux with Docker Compose |
| [Medusa](examples/medusa/README.md) | High-risk writes: a reviewer other than the requester approves order cancellations and refunds. | Linux with Docker Compose |

Chatwoot and Medusa run as Linux containers. CI runs them on Ubuntu. The [orders example](examples/orders/README.md) is a small test host that walks through every command.

## Models

| Provider | How to select it | Live runs |
|---|---|---|
| Claude Code CLI | `MIVU_MODEL_PROVIDER=claude-code`, optional `MIVU_MODEL` | [recorded](examples/gitea/README.md#recorded-runs) |
| Codex CLI | `MIVU_MODEL_PROVIDER=codex` | [recorded](examples/gitea/README.md#recorded-runs) (read cases only) |
| OpenRouter (hosted) | `MIVU_MODEL_BASE_URL`, `MIVU_MODEL`, `MIVU_MODEL_API_KEY`, optional cap `MIVU_MODEL_MAX_USD` | awaiting a run |
| Ollama (local) | `MIVU_MODEL_BASE_URL=http://127.0.0.1:11434/v1`, `MIVU_MODEL` | awaiting a run |

Any other Chat Completions-compatible provider with tool calls works the same way as OpenRouter. OpenRouter and Ollama are covered by scripted tests; their live numbers will be published when a run is recorded.

## Connect your own app

```sh
# 1. Propose tools from your API document (it must be inside the project folder).
bun run --silent mivu init --root ./my-app --openapi ./my-app/openapi.json --json > proposal.json

# 2. Review the proposal, then approve the operations the agent may call.
bun run --silent mivu init --root ./my-app --apply proposal.json --allow getInvoice --allow listInvoices

# 3. Configure where your app is and whose credential to use, then ask.
export MIVU_HOST_URL=https://my-app.example.com MIVU_HOST_TOKEN=<a user's API token>
export MIVU_MODEL_BASE_URL=<provider base URL> MIVU_MODEL=<model> MIVU_MODEL_API_KEY=<key>
bun run --silent mivu run --root ./my-app "Which invoices are overdue?"
```

To let the agent propose writes, `--allow` a POST, PUT, PATCH or DELETE operation. To change its risk level, apply it on its own (one `--allow`) with `--risk <low|medium|high> --by <reviewer>`; `--risk` is refused without `--by`. `--reviewer-required` marks it reviewer required. When a document offers several security schemes, or for Swagger 2.0 documents, confirm which scheme carries the bearer token with `--map-bearer <operationId>=<scheme>`. For workspaces, skills, and reviewer roles, see `.mivu/skill-policy.json` in the [orders example](examples/orders/README.md).

## Commands

| Command | Purpose |
| --- | --- |
| `mivu init --openapi` / `--apply` | Propose tools from an API document; register the approved ones |
| `mivu init --sync` / `--apply-sync` | Preview and apply changes after the API document changes |
| `mivu tool call` | Call one registered tool directly |
| `mivu run [--workspace]` | Ask the agent; with a workspace, use its actor and promoted skills |
| `mivu action list\|show\|approve\|reject\|reconcile` | Review pending actions, send approved writes, reconcile uncertain ones |
| `mivu run correct <runId>` | Correct a run; Mivu drafts a skill from it (`--no-draft` only records it) |
| `mivu correction list\|show\|draft\|drafts\|fact\|jobs` | Show corrections and their drafting rounds, draft from several, turn one into a fact, list automatic drafting jobs |
| `mivu memory add\|list\|confirm\|reject\|edit\|remove\|history\|highlight` | Facts about users and the workspace |
| `mivu skill propose\|replay\|highlight\|approve\|reject\|promote\|rollback\|show\|list\|active\|health\|threshold` | Review and deploy workspace skills; set the automatic drafting threshold |
| `mivu automation …` | Schedule a question, let it propose allowed writes, approve each result before delivery *(experimental)* |
| `mivu destination add\|list\|remove\|rotate` | Signed webhook destinations *(experimental)* |
| `mivu studio` | Local page to try the agent and review proposals and actions |
| `bun src/server-cli.ts` | HTTP runtime API with [clients](sdk/README.md) for TypeScript, Python, Go, Rust, C#, Java, PHP, Ruby and C++ *(experimental)* |
| `bun src/evaluation-cli.ts` | Compare the agent with and without its skills on held-out cases |

The [orders walkthrough](examples/orders/README.md) covers every command in detail.

## Development

```sh
bun install && bun run typecheck && bun test
```

See [CONTRIBUTING.md](CONTRIBUTING.md). The most useful contribution right now is a report of connecting Mivu to a real application.

## License

[Apache License 2.0](LICENSE)
