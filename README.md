# Mivu

Mivu gives an existing application its own agents. Point it at your app's OpenAPI document, approve the operations it may use, and each workspace gets an agent that acts with the requesting user's own permissions and learns how that workspace works, one reviewed change at a time.

> **Status: early.** v0.1 is in progress. Agents use read-only (GET) operations. Interfaces marked experimental may change. See the [roadmap](docs/ROADMAP.md).

![Mivu Studio on the Gitea demo: acme asks whether acme/legacy-portal is still in use, the agent calls repoGet and says it is archived; a reviewer reads the repo-status skill beside its passed replay, approves and promotes it; the same question is now answered "Retired" with a pointer to #platform-team; globex, which has no skills, still says archived.](docs/media/studio-demo.gif)

<sub>Recorded on the [Gitea quickstart](examples/gitea/README.md) with Claude Code; model waits are sped up. [How to regenerate it](docs/media/README.md).</sub>

## What it does

- **Connects to the app you already have.** `mivu init` reads an OpenAPI 3 or Swagger 2 document and proposes tools with typed inputs. Nothing is registered until you approve it, and `--sync` shows what changes when the app's API does.
- **Leaves access control to the app.** Every tool call goes to your app with the acting user's credential, so your app decides what they can see. Credentials never reach the model.
- **Learns per workspace, with review.** A workspace member proposes a skill, such as house terminology or a procedure. A reviewer replays it against held-out cases, approves it, and promotes it. Other workspaces are unaffected, and every revision can be rolled back.
- **Shows its evidence.** Every run records the question, the skills applied, each tool call, and the answer. An evaluation compares the same agent with and without a learned skill and reports improvements, regressions, access denials, and cost.

## Try it with Gitea

The [Gitea quickstart](examples/gitea/README.md) runs entirely on your machine. A local [Gitea](https://about.gitea.com) is seeded with two private organizations. You register two tools from Gitea's published API, then teach one organization's agent that archived repositories are called *retired* while the other organization keeps its own wording, and Gitea keeps refusing outsiders.

```sh
bun examples/gitea/demo.ts                  # downloads Gitea, seeds it, registers tools
. .demo/gitea/env.ps1  # or: source .demo/gitea/env.sh
bun run --silent mivu run --root .demo/gitea/project --workspace acme "Is acme/legacy-portal still in use?"
```

You need [Bun](https://bun.sh) 1.4+ and a model: any Chat Completions-compatible provider with tool calls, hosted or local, or a signed-in Claude Code or Codex CLI (`MIVU_MODEL_PROVIDER=claude-code` or `codex`). The quickstart includes [recorded live runs](examples/gitea/README.md#recorded-runs) of the skill comparison through both CLIs.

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

For Swagger 2.0 documents, confirm which published scheme carries the bearer token with `--map-bearer <operationId>=<scheme>`. For workspaces, skills, and reviewer roles, see `.mivu/skill-policy.json` in the [orders example](examples/orders/README.md).

## Commands

| Command | Purpose |
| --- | --- |
| `mivu init --openapi` / `--apply` | Propose tools from an API document; register the approved ones |
| `mivu init --sync` / `--apply-sync` | Preview and apply changes after the API document changes |
| `mivu tool call` | Call one registered tool directly |
| `mivu run [--workspace]` | Ask the agent; with a workspace, use its actor and promoted skills |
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
