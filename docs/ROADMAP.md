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

## 0.2 — writes with approval (in progress on `v0.2-writes`)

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

## Next: 0.3

- **Learning from corrections.** Draft a skill proposal from a user's correction in a run, with its supporting trace and suggested replay cases.
- **Automations that propose writes.** A scheduled question can end in a pending action, approved like any other.

## Then: 0.4

- **The Odoo adapter.** Support hosts without OpenAPI, such as Odoo's RPC API, through the source adapter seam.

## Before 1.0

- **GraphQL hosts**, if a pilot asks for them.
- **Studio:** skill revision history and run search.
- **Server:** packaged builds, shared storage, and a stable protocol once the experimental API settles.
- Portable agent packages that declare the capabilities they need and map onto another host's operations.
- Durable execution backends for long-running automations.

The first tagged release is planned close to 0.5.

## How to influence it

Open an issue describing the application you are connecting and where Mivu got in the way. Integration reports shape the order of this list more than anything else.
