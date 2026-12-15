# Roadmap

Mivu gives an existing application agents that act with each user's own permissions and learn per workspace, under human review. This roadmap is a direction, not a schedule. What comes next depends on what people integrating Mivu run into.

## 0.1 — the first public version

**Stable**

- `mivu init` from OpenAPI 3.0/3.1 or Swagger 2.0: reviewable proposals, explicit approval, typed path and query inputs, and contract sync when the host's API changes.
- `mivu tool call` and `mivu run`: an agent loop over approved read-only tools, with every step traced and the host deciding access on each call.
- Workspace skills: propose, review, replay on held-out cases, promote, and roll back, with each workspace's skills isolated from the others.
- Studio: a local app to run the agent with each tool call streamed as it happens, review skill proposals beside their replays, promote or roll back skills, and approve pending actions.
- A Gitea quickstart and a comparison of the same agent with and without a learned skill.

**Experimental** (interfaces may change)

- The HTTP runtime server with workflow, native, and external-agent modes, and its clients for TypeScript, Python, Go, Rust, C#, Java, PHP, Ruby and C++.
- Scheduled questions with an approval step and recoverable delivery.
- Source inspection with Codex during `mivu init`.
- Claude Code and Codex CLIs as model providers (`MIVU_MODEL_PROVIDER`).

0.1 registers read-only (GET) operations only.

## 0.2 — writes with approval

- **Writes.** `mivu init` registers POST, PUT, PATCH and DELETE operations with a risk level (DELETE high, the others medium, or `x-mivu-risk`), an optional reviewer-required flag, and a JSON request body built from the operation's schema. A reviewer's risk change is recorded with who made it.
- **Pending actions.** A write ends the run with the exact request, checked against the body schema. Approval follows the risk rules, re-checks the contract and policy, and expires after 24 hours. Repeated requests are flagged as duplicates.
- **Exactly once.** A ledger entry before sending, an `Idempotency-Key` when the operation supports one, and a receipt for every response. A timeout or dropped connection makes an action `uncertain`; Mivu never retries a write, and a reviewer reconciles it.
- **Replay and evaluation** assert what the agent proposed and never send writes.
- **Studio:** a Pending actions inbox, write steps in run traces, and a view for uncertain actions.
- **Runtime API and all nine SDK clients:** list, show, approve, reject and reconcile actions.
- **The HTTP tool** follows pagination, retries reads after `Retry-After`, and reports host errors with the host's message.
- **Real-world OpenAPI files:** Chatwoot's and Vikunja's upstream files are read unchanged.
- **Source adapter seam.** OpenAPI is one adapter behind an internal interface, with a hand-written YAML description as the fallback.
- **Demos:** Gitea (write case and a high-risk control), Vikunja (the host refusing a user), Chatwoot (customer-facing writes) and Medusa (high-risk approvals).
- **Models:** OpenRouter, with a spending cap per run, and Ollama, alongside the Claude Code and Codex CLIs. Their live runs are still to be recorded.

0.2 does not include multi-step write plans, OAuth or SSO-issued tokens, or a tagged release.

## 0.3 — learning from corrections, automations that write

- **Corrections.** `mivu run correct` (or **Correct this** in Studio) and a rejection's reason, suggested body and draft flag record a correction; every correction is kept as a possible case.
- **The improve loop.** The workspace model drafts a new skill, or a revision of the active skill the run used, from the correction and the run's trace. Mivu replays it on a fix case and up to 2 variations, feeds failing traces back, and revises for at most 3 rounds. Held-out cases never reach the drafting model. Drafts stay under 16,000 characters and grow at most 20% per revision, and drafting counts toward the spending cap.
- **Review.** Each round's cost and per-case before/after results, a diff for revisions, and highlighted customer values that a reviewer keeps or removes before approval. Promotion needs the fix case passing and zero held-out regressions; the fix case then joins the held-out set.
- **Judged expectations** (`judge: <rubric>`), labelled "judged"; write expectations stay exact. A rejection's reason can become the rubric (`--judge`).
- **Skill health:** runs that used each active skill, reported by the model's `Skills used:` line, and corrections received.
- **Automations that propose writes.** A reviewed allowlist per schedule; actions run with the owner's credentials under the 0.2 rules; duplicates skipped, 5 actions per run, pause at 20 waiting, resume. `mivu automation run` runs a schedule now.
- **Scheduling.** The runtime server runs due schedules on its own clock, with job leases across servers. `mivu automation tick` stays.
- **Signed webhooks.** Named HTTPS destinations per workspace for `notification.approved` and `action.waiting`, HMAC-signed with a 5-minute window, secret rotation with 24 hours of overlap, private addresses refused by default, and a delivery ID. Delivery retries 5 times over about an hour, then becomes `uncertain`: the only place Mivu retries on its own.
- **Runtime API, all nine SDKs, the CLI and Studio** expose corrections, drafting results, skill health, allowlists, pause state and destinations.
- **Demos:** Gitea (a correction teaches the 30-day stale rule; a daily automation proposes labels and delivers to a local receiver) and Chatwoot (a reply rejected as too informal becomes a tone skill gated by a judged case).
- **Still to record:** the live OpenRouter and Ollama runs, moved from 0.2.

### 0.3.1 — fixes

- A webhook attempt is claimed before it is sent, so two runtimes (or a scheduler and a reconcile) never send the same delivery at once, and the attempt count stays exact. A delivery whose sender stopped mid-send retries after a 30-second lease.
- A public destination is sent to the address that passed the private-address check, so a host name cannot resolve to a public address at the check and a private one at the send.

## 0.4 — memory and drafting on a threshold (on `main`)

- **Memory.** Facts about a user or the workspace, separate from skills. Confirmed facts are context in each run's prompt and never grant access. A user confirms their own facts and a reviewer the workspace's. The agent proposes facts with the `remember` tool, and a correction can become a fact. Copied tool values are highlighted. Every change is kept in the fact's history, and erasing a user removes their fact text from traces, drafts and held-out cases. Limits are set by the developer.
- **Drafting on a threshold.** When a skill revision gathers enough corrections (3 by default, set by a reviewer, 0 for off), the scheduler drafts one revision from up to 10 of them. It is credited to `mivu (N corrections)`, announced with a `skill.drafted` webhook, and still replayed, approved and promoted by a person. Failed jobs are not retried. Several corrections can also be drafted together by hand.
- **Replay** uses the facts a case recorded, never live memory.
- **Runtime API, all nine SDKs, the CLI and Studio** expose facts, correction to fact, the threshold and drafting jobs. Studio adds a Memory page, proposed facts in the inbox, the facts each run used, and threshold progress in skill health.
- **Demo:** Gitea (lena's remembered preference shapes her runs only; three corrections start an automatic draft that a reviewer promotes).

## Before 1.0

- **GraphQL hosts**, if a pilot asks for them.
- **Studio:** skill revision history and run search.
- **Server:** packaged builds, shared storage, and a stable protocol once the experimental API settles.
- Portable agent packages that declare the capabilities they need and map onto another host's operations.
- Durable execution backends for long-running automations.

## After 1.0

- **The Odoo adapter** (around 1.2 or 1.3). Support hosts without OpenAPI, such as Odoo's RPC API, through the source adapter seam.

The first tagged release is planned close to 0.5.

## How to influence it

Open an issue describing the application you are connecting and where Mivu got in the way. Integration reports shape the order of this list more than anything else.
