# Orders example: the full reference walkthrough

This walkthrough exercises every Mivu command against a small ASP.NET Core orders service in this folder. Run the commands from the repository root. The Bun CLI discovers and registers tools from the independently started order fixture. The fixture also includes Task 01’s explicit binding for `getOrderStatus`. The host returns a distinct status for each workspace and checks the caller's identity, role, and workspace on every request.

## Run the host

From this directory, with Bun and the .NET 10 SDK installed, open a PowerShell terminal:

```powershell
$env:MIVU_FIXTURE_READER_A_TOKEN = 'fixture-reader-a'
$env:MIVU_FIXTURE_VIEWER_A_TOKEN = 'fixture-viewer-a'
$env:MIVU_FIXTURE_READER_B_TOKEN = 'fixture-reader-b'
$env:ASPNETCORE_URLS = 'http://127.0.0.1:5187'
dotnet run --project examples/orders/Orders.csproj --no-launch-profile
```

These tokens are sample values for the loopback fixture. The host serves its OpenAPI document at `http://127.0.0.1:5187/openapi.json`. It advertises an archive operation as a placeholder for discovery. The explicit binding exposes the status lookup.

## Discover and approve an OpenAPI tool

With the host running, open another PowerShell terminal in this directory. Use a fresh project directory so the demo starts with the OpenAPI document and an empty tool registry.

```powershell
$project = Join-Path ([System.IO.Path]::GetTempPath()) ("mivu-orders-" + [guid]::NewGuid())
New-Item -ItemType Directory -Path $project | Out-Null
$openapi = Join-Path $project 'openapi.json'
$proposal = Join-Path $project 'proposal.json'
Copy-Item -LiteralPath './examples/orders/openapi.json' -Destination $openapi

bun run --silent mivu init --root $project --openapi $openapi
bun run --silent mivu init --root $project --openapi $openapi --json |
  Set-Content -LiteralPath $proposal -Encoding utf8
Get-Content -LiteralPath $proposal
```

The preview lists `getOrderStatus` as eligible and `archiveOrder` as ineligible. The saved proposal includes input schemas, source pointers, the OpenAPI file digest, and the names of the environment variables used at runtime. The JSON output works independently of the running fixture.

Review the proposal, then explicitly approve the read operation:

```powershell
bun run --silent mivu init --root $project --apply $proposal --allow getOrderStatus
```

The command returns `{"operationId":"getOrderStatus","status":"registered"}` and writes the selected binding to `.mivu/bindings.json`. An identical reapply returns `unchanged`. If the source changed, save a new proposal and review it again. If the destination has a different binding for that operation, Mivu reports a conflict and preserves the existing entry.

Run the generated tool with the host URL and test identity configured at runtime:

```powershell
$env:MIVU_HOST_URL = 'http://127.0.0.1:5187'
$env:MIVU_HOST_TOKEN = 'fixture-reader-a'
bun run --silent mivu tool call --root $project getOrderStatus --arg workspaceId=demo-a --arg orderId=ord-100
```

The expected result is `{"orderId":"ord-100","status":"shipped"}`. To choose different environment variable names, pass `--base-url-env` and `--bearer-token-env` when generating the proposal. The prototype accepts local OpenAPI 3.0, OpenAPI 3.1, and Swagger 2.0 JSON inside the project. It registers GET operations with supported string path parameters using HTTP bearer authentication. Ineligible operations remain visible in the proposal.

For Swagger 2.0, review the published auth alternatives and verify which standalone Authorization header scheme accepts bearer tokens. Confirm that scheme for the selected operation with `--map-bearer <operationId>=<scheme>` when generating the proposal, then use the usual apply command with explicit approval. The [Gitea onboarding guide](../gitea/README.md) shows the end-to-end flow against an existing application.

## Sync registered tools after the contract changes

When the host publishes a new OpenAPI or Swagger document, preview what it changes for the tools you already approved:

```powershell
$sync = Join-Path $project 'sync.json'
bun run --silent mivu init --root $project --sync $openapi
bun run --silent mivu init --root $project --sync $openapi --json | Set-Content -LiteralPath $sync -Encoding utf8
bun run --silent mivu init --root $project --apply-sync $sync --allow getOrderStatus --action update
```

Each approved operation is reported as `unchanged`, `update` (with the route, input, or auth differences), `remove`, or `blocked` when it is no longer eligible. Newly eligible operations appear as `add`, and a binding installed by hand that matches the contract can be `adopt`ed. Unapproved ineligible operations are summarized as a count. Approved Swagger bearer mappings carry over; pass `--map-bearer` again if the published auth changed or to add a new Swagger operation. Apply one change at a time with the action the preview reported. Mivu rechecks the contract digest and the registry at apply time and rejects a stale preview with `stale_sync`.

## Inspect host source with Codex

Add `--inspect codex` when previewing or saving a proposal. Mivu invokes the installed Codex CLI using its saved authentication, in read-only mode with an ephemeral session. `MIVU_CODEX_EXECUTABLE` can point to a specific executable.

```powershell
bun run --silent mivu init --root ./examples/orders --openapi ./examples/orders/openapi.json --inspect codex
```

The inspection annotates eligible OpenAPI operations with proposed descriptions and references to exact source lines. Mivu checks that each cited line exists within the selected project. Review the line and decide whether it supports the proposed description. The proposal can also carry unresolved questions. With an unavailable or malformed analyzer response, the CLI reports the inspection status and still shows the OpenAPI candidates. Approval checks the deterministic proposal and keeps advisory notes out of the tool registry.

For an offline reproduction, use `--inspection-file <file>` with structured output following the [Mivu inspection skill](../../skills/mivu-inspect/SKILL.md).

## Ask the agent

Set `MIVU_MODEL_BASE_URL` to a Chat Completions-compatible API base URL, such as a local provider on `http://127.0.0.1:11434/v1`. Set `MIVU_MODEL` to a tool-capable model available at that endpoint. Set `MIVU_MODEL_API_KEY` if the provider requires it. Keep the host URL and credential environment variables from the generated-tool example above.

```powershell
bun run --silent mivu run --root $project "What's the status of order ord-100 in demo-a?"
```

The agent offers the model every registered tool and loops until the model answers in plain text, with at most five tool calls per question. Mivu validates each request before dispatch and calls the host with the configured identity. Unknown tools, invalid arguments, and host refusals go back to the model as failed steps, so it can explain them instead of guessing. The CLI prints the answer and every step with its arguments and outcome, and exits with code 1 if the run itself fails. The host credential stays outside the model request.

## Propose and review a workspace skill

The local skill registry runs without a model or the order service. The order fixture includes a workspace policy with contributor and reviewer identities. Configure the sample credentials from this directory in PowerShell:

```powershell
$project = './examples/orders'
$env:MIVU_DEMO_A_CONTRIBUTOR = 'demo-author-token'
$env:MIVU_DEMO_A_REVIEWER = 'demo-reviewer-token'
$env:MIVU_DEMO_B_REVIEWER = 'demo-other-reviewer-token'
$env:MIVU_SKILLS_TOKEN = $env:MIVU_DEMO_A_CONTRIBUTOR

$proposal = bun run --silent mivu skill propose --root $project --workspace demo-a --skill order-status --draft ./examples/orders/order-status-draft.md --correction 'Use awaiting dispatch for processing orders.' | ConvertFrom-Json
```

Switch to the local reviewer to inspect and approve the proposal:

```powershell
$env:MIVU_SKILLS_TOKEN = $env:MIVU_DEMO_A_REVIEWER
bun run --silent mivu skill show --root $project --workspace demo-a $proposal.id
bun run --silent mivu skill approve --root $project --workspace demo-a $proposal.id --note 'Wording confirmed.'
bun run --silent mivu skill list --root $project --workspace demo-a
```

Use `skill reject` with a proposal ID to decline a pending draft. The registry records the submitter, source correction, draft, actual reviewer, and decision time in `.mivu/skills.sqlite`. Each workspace has its own skill revisions. Repeating the same decision returns the stored record. A different decision on the same proposal or an approval based on an older revision returns an error.

The environment tokens in this example are fixture identities for a trusted local CLI project. The policy file holds credential references and the SQLite database holds proposal and decision records. Only the configured workspace reviewer can approve or reject through the CLI. Replay and promotion control which reviewed skills are loaded in workspace runs.

### Replay a proposal on held-out cases

With the workspace credential and a Chat Completions-compatible model configured, evaluate the proposal against the included synthetic cases.

```powershell
bun run --silent mivu skill replay --root $project --workspace demo-a $proposal.id --cases ./examples/orders/order-status-replay.json
bun run --silent mivu skill show --root $project --workspace demo-a $proposal.id
```

Both arms receive the same model, tools, question, and recorded tool results. The baseline uses the workspace's currently active skills; the candidate uses the same set with this draft in place of its skill. Each case lists `fixtures`, recorded host responses for the calls it expects, so replay never calls the live host. A case passes when every check in its `expect` block holds: `calls` (tools and arguments that must be requested), `denied` (whether the host refused access), and `contains` / `notContains` (text in the answer). A case can pin `today` for date-dependent lessons. The included cases use different order IDs from the live fixture and include a shipped-order control and an access-denied control.

The report records the candidate and base revision, case data and digests, expected and observed answers, improvements, regressions, and execution failures. It is saved in the proposal's workspace and appears in `skill show`. A completed evaluation can report `passed`, `regressed`, or `inconclusive`. Model setup for a reproducible local scripted run is built into `bun test tests/skills.test.ts`. Replay evaluates proposals. Use the promotion command after the exact draft is approved and passes replay.

## Promote a skill and run it in a workspace

After the configured model returns a passing replay report, use a reviewer credential to approve and promote its proposal. Promotion uses the latest passing replay for the exact draft and records who deployed it.

```powershell
bun run --silent mivu skill approve --root $project --workspace demo-a $proposal.id
bun run --silent mivu skill promote --root $project --workspace demo-a $proposal.id
bun run --silent mivu skill active --root $project --workspace demo-a
bun run --silent mivu run --root $project --workspace demo-a "What is the status of order ord-200?"
```

The scoped run uses the host credential referenced by the workspace actor in `.mivu/skill-policy.json`. The fixture uses the same variables as the host startup block. Set them in the terminal where you run Mivu, along with `MIVU_ORDERS_BASE_URL` for the included bindings or `MIVU_HOST_URL` for the default generated bindings. The trace includes the workspace, actor, tool inputs and outcome, and each applied skill's proposal ID and revision. Use `skill rollback <active-proposal-id>` with reviewer access to restore a preceding verified revision.

## Schedule and deliver a fixture notification

A contributor can schedule any question with a phrase such as `Report order ord-200 every 5 minutes`. The draft shows the owner, interval, UTC schedule, available tools, and destination. Each occurrence runs the workspace agent as the owner, and the answer waits for a reviewer before delivery. A reviewer activates it and starts a worker. The first occurrence becomes due on activation.

```powershell
$schedule = bun run --silent mivu automation propose --root $project --workspace demo-a "Report order ord-200 every 5 minutes" | ConvertFrom-Json
bun run --silent mivu automation activate --root $project --workspace demo-a $schedule.id
$job = bun run --silent mivu automation tick --root $project --workspace demo-a | ConvertFrom-Json
bun run --silent mivu automation approve --root $project --workspace demo-a $job.id
bun run --silent mivu automation deliver --root $project --workspace demo-a $job.id
```

Use `automation tick --watch` for polling. Use `automation jobs` to see paused and completed actions. A reviewer can reject an action while it waits for approval. Delivery rechecks the configured actor and repeats the run's read calls with the owner's host credential before writing a receipt to a separate local fixture database. A retry uses the same operation ID. The prototype's `--simulate-uncertain` flag models a lost acknowledgement after the fixture accepted the notification. Use `automation reconcile <job-id>` to look up the receipt.

## Open local Studio

```powershell
bun run --silent mivu studio --root $project
```

Open the loopback URL printed by the command. Enter your workspace and its fixture credential, then load the workspace. Studio can try an agent, inspect proposals and replay reports, and review skills and paused actions with the same workspace policy as the CLI.

## Rehearse the learning loop locally

Run `bun run --silent demo:phase1` from this directory. It starts the order host and a scripted model endpoint, initializes a fresh project, evaluates and promotes revisions, opens Studio's HTTP interface, and checks notification recovery across processes.

## Rehearse onboarding locally

Run `bun run --silent demo` from this directory. The rehearsal starts its own host, uses a fresh temporary project, and launches a local scripted model endpoint. It prints discovery, verified evidence, approval, successful and denied runs, repeat application, stale proposal rejection, and setup timings. The full `bun test` suite exercises the same CLI.

## Use the included manual binding

From another PowerShell terminal in this directory:

```powershell
$env:MIVU_ORDERS_BASE_URL = 'http://127.0.0.1:5187'
$env:MIVU_ORDERS_TOKEN = 'fixture-reader-a'
bun run --silent mivu tool call --root ./examples/orders getOrderStatus --arg workspaceId=demo-a --arg orderId=ord-100
```

Expected JSON on stdout:

```json
{"orderId":"ord-100","status":"shipped"}
```

Switch to the viewer and rerun the command for a role denial. Restore the reader token and change the workspace argument to `demo-b` for a cross-workspace denial. In both cases, the CLI exits with code 1 and reports the host's HTTP 403 on stderr. An unknown fixture credential receives HTTP 401. Omitting the order ID returns `invalid_arguments` before dispatch.

Run `bun test` to build and start the real fixture on an ephemeral loopback port and verify host authorization, OpenAPI discovery and approval, stale proposals, and binding conflicts. The test suite shuts down the host after the run.
