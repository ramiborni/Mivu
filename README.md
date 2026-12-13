# Mivu

Mivu gives an existing application its own agents. Point it at your app's OpenAPI document, approve the operations it may use, and each workspace gets an agent that acts with the requesting user's own permissions and learns how that workspace works, one reviewed change at a time.

> **Status: early.** 0.2 is in progress on the `v0.2-writes` branch: agents can propose writes, and a person approves each one. Interfaces marked experimental may change. There is no tagged release yet. See the [roadmap](docs/ROADMAP.md).

![Mivu Studio on the Gitea demo: acme asks whether acme/legacy-portal is still in use, the agent calls repoGet and says it is archived; a reviewer reads the repo-status skill beside its passed replay, approves and promotes it; the same question is now answered "Retired" with a pointer to #platform-team; globex, which has no skills, still says archived.](docs/media/studio-demo.gif)

<sub>Recorded on the [Gitea quickstart](examples/gitea/README.md) with Claude Code; model waits are sped up. [How to regenerate it](docs/media/README.md).</sub>

## What it does

- **Connects to the app you already have.** `mivu init` reads an OpenAPI 3 or Swagger 2 document and proposes tools with typed inputs. Nothing is registered until you approve it, and `--sync` shows what changes when the app's API does.
- **Leaves access control to the app.** Every tool call goes to your app with the acting user's credential, so your app decides what they can see. Credentials never reach the model.
- **Learns per workspace, with review.** A workspace member proposes a skill, such as house terminology or a procedure. A reviewer replays it against held-out cases, approves it, and promotes it. Other workspaces are unaffected, and every revision can be rolled back.
- **Writes only with approval.** The agent can propose a POST, PUT, PATCH or DELETE. A person approves it before anything is sent, and every outcome is recorded. See [Writes with approval](#writes-with-approval).
- **Shows its evidence.** Every run records the question, the skills applied, each tool call, and the answer. An evaluation compares the same agent with and without a learned skill and reports improvements, regressions, access denials, and cost.

## Try it with Gitea

The [Gitea quickstart](examples/gitea/README.md) runs entirely on your machine. A local [Gitea](https://about.gitea.com) is seeded with two private organizations. You register two tools from Gitea's published API, then teach one organization's agent that archived repositories are called *retired* while the other organization keeps its own wording, and Gitea keeps refusing outsiders.

```sh
bun examples/gitea/demo.ts                  # downloads Gitea, seeds it, registers tools
. .demo/gitea/env.ps1  # or: source .demo/gitea/env.sh
bun run --silent mivu run --root .demo/gitea/project --workspace acme "Is acme/legacy-portal still in use?"
```

You need [Bun](https://bun.sh) 1.4+ and a model: any Chat Completions-compatible provider with tool calls, hosted or local, or a signed-in Claude Code or Codex CLI (`MIVU_MODEL_PROVIDER=claude-code` or `codex`). The quickstart includes [recorded live runs](examples/gitea/README.md#recorded-runs) through both CLIs. With `claude-sonnet-5-5`, the 7-case evaluation went from 5 of 7 without the skill to 7 of 7 with it, with no regressions, for $0.27 (one repetition, not a benchmark).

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
| `mivu skill propose\|replay\|approve\|reject\|promote\|rollback\|show\|list\|active` | Review and deploy workspace skills |
| `mivu automation …` | Schedule a question and approve each result before delivery *(experimental)* |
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
