# Roadmap

Mivu gives an existing application agents that act with each user's own permissions and learn per workspace, under human review. This roadmap is a direction, not a schedule. What comes next depends on what people integrating Mivu run into.

## v0.1 — the first public release

**Stable**

- `mivu init` from OpenAPI 3.0/3.1 or Swagger 2.0: reviewable proposals, explicit approval, typed path and query inputs, and contract sync when the host's API changes.
- `mivu tool call` and `mivu run`: an agent loop over approved read-only tools, with every step traced and the host deciding access on each call.
- Workspace skills: propose, review, replay on held-out cases, promote, and roll back, with each workspace's skills isolated from the others.
- Studio: a local app to run the agent with each tool call streamed as it happens, review skill proposals beside their replays, and approve pending actions.
- A Gitea quickstart and a comparison of the same agent with and without a learned skill.

**Experimental** (interfaces may change)

- The HTTP runtime server with workflow, native, and external-agent modes, and its clients for TypeScript, Python, Go, Rust, C#, Java, PHP, Ruby and C++.
- Scheduled questions with an approval step and recoverable delivery.
- Source inspection with Codex during `mivu init`.
- Claude Code and Codex CLIs as model providers (`MIVU_MODEL_PROVIDER`).

v0.1 registers read-only (GET) operations only.

## Next

- **Writes with approval.** Register POST, PUT, PATCH, and DELETE operations with a risk level, require approval before they run, and record operation receipts so a retry cannot repeat an effect.
- **Richer discovery.** Request bodies, array and object inputs, response summaries, and more authentication schemes.
- **Learning from corrections.** Draft a skill proposal from a user's correction in a run, with its supporting trace and suggested replay cases.
- **Studio.** Skill revision history, promotion and rollback from Studio, and run search.
- **Server.** Packaged builds, shared storage, and a stable protocol once the experimental API settles.

## Later

- Portable agent packages that declare the capabilities they need and map onto another host's operations.
- More model providers, routing, and adapters for existing agent runtimes.
- Durable execution backends for long-running automations.

## How to influence it

Open an issue describing the application you are connecting and where Mivu got in the way. Integration reports shape the order of this list more than anything else.
