# Mivu client SDKs

Clients for the Mivu runtime server (`mivu server`, protocol v1). The server is **experimental** in v0.1, and so are these clients: their interfaces may change before 1.0.

| Language | Folder | Needs | Package |
|---|---|---|---|
| TypeScript | [typescript](typescript) | Bun, Node 18+, Deno, or a browser | `client.ts` (copy or import) |
| Python | [python](python) | Python 3.10+, standard library only | `mivu` |
| Go | [go](go) | Go 1.22+, standard library only | `github.com/ramiborni/Mivu/sdk/go` |
| Rust | [rust](rust) | Rust 1.75+, `ureq` and `serde_json` | `mivu` |
| C# | [csharp](csharp) | .NET 8+, no extra packages | `Mivu.Client` |
| Java | [java](java) | Java 17+, no extra packages | `dev.mivu` |
| PHP | [php](php) | PHP 8.1+ with `curl` and `json` | `mivu/client` |
| Ruby | [ruby](ruby) | Ruby 3.1+, standard library only | `mivu` |
| C++ | [cpp](cpp) | C++17, libcurl with its dev headers (`curl-config`), CMake 3.20+ (fetches nlohmann/json) | `mivu::client` |

Every client is tested against a live Mivu server by [tests/sdk-conformance.test.ts](../tests/sdk-conformance.test.ts). Each one exposes the same calls, with names in that language's usual style.

## The protocol

| Call | Request | Auth |
|---|---|---|
| `health()` | `GET /v1/health` returns `{"status":"ok","version":1}` | none |
| `capabilities()` | `GET /v1/capabilities` returns `{"version":1,"modes":[...],"automation":true,"actions":true,...,"memory":true,"autoDrafting":true}` | none |
| `run(workspace, request)` | `POST /v1/workspaces/{workspace}/runs` returns a run trace | bearer |
| `runs(workspace)` | `GET /v1/workspaces/{workspace}/runs` returns the workspace's run traces | bearer |
| `automation(workspace, action, input?)` | `POST /v1/workspaces/{workspace}/automation` with `{"action", "input"?}` | bearer |
| `actions(workspace, state?)` | `GET /v1/workspaces/{workspace}/actions[?state=<state>]` returns the workspace's pending actions, newest first | bearer |
| `action(workspace, id)` | `GET /v1/workspaces/{workspace}/actions/{id}` returns one pending action | bearer |
| `approveAction(workspace, id, note?)` | `POST /v1/workspaces/{workspace}/actions/{id}/approve` with `{"note"?}` sends the pinned request and returns the action with its receipt | bearer |
| `rejectAction(workspace, id, note?)` | `POST /v1/workspaces/{workspace}/actions/{id}/reject` with `{"note"?}` | bearer |
| `reconcileAction(workspace, id, outcome, check?)` | `POST /v1/workspaces/{workspace}/actions/{id}/reconcile` with `{"outcome":"done"\|"not_done","check"?}` | bearer |
| `rejectAction(workspace, id, note?, suggestedBody?, draft?, judge?)` | the reject call with `{"note"?,"suggestedBody"?,"draft"?,"judge"?}`; a note or body records a correction, `draft` drafts a skill at once, `judge` (a note and no body) makes the note the rubric for the write's content | bearer |
| `proposeAutomation(workspace, input, writes?)` | automation `{"action":"propose","input","writes"?}` | bearer |
| `allowAutomation(workspace, id, writes)` | automation `{"action":"allow","input":id,"writes"}`; the schedule returns to draft | bearer |
| `runAutomation(workspace, id)` | automation `{"action":"run","input":id}` runs one job now (capability `automationRunNow`); owner or reviewer; a draft or paused schedule is refused with 409 `automation_not_active` | bearer |
| `routeAutomation(workspace, id, destination)` | automation `{"action":"route","input":id,"destination":name\|null}`; applies on activate | bearer |
| `correctRun(workspace, runId, correction, draft?)` | `POST .../runs/{runId}/correct` with `{"correction","draft"?}` | bearer |
| `corrections(workspace)` / `correction(workspace, id)` | `GET .../corrections[/{id}]` | bearer |
| `suggestCorrection(workspace, id)` | `POST .../corrections/{id}/suggest` with `{}` | bearer |
| `draftCorrection(workspace, id, accept?, with?)` | `POST .../corrections/{id}/draft` with `{"accept"?,"with"?}`; `with` lists other correction IDs on the same skill revision to draft from together | bearer |
| `correctionToFact(workspace, id, scope, text)` | `POST .../corrections/{id}/fact` with `{"scope":"user"\|"workspace","text"}` returns `{"correction","fact"}`; a user fact is about the run's requester (the requester or a reviewer), a workspace fact needs a reviewer | bearer |
| `correctionDrafts(workspace, id)` | `GET .../corrections/{id}/drafts` | bearer |
| `skillHealth(workspace)` | `GET .../skills/health`; each entry carries `towardDraft: {"corrections","threshold"}` | bearer |
| `draftThreshold(workspace)` | `GET .../skills/threshold` returns `{"threshold"}` | bearer |
| `setDraftThreshold(workspace, threshold)` | `POST .../skills/threshold` with `{"threshold"}` (a whole number from 0, off, to 20) returns `{"threshold","updatedBy"}` | reviewer |
| `draftingJobs(workspace)` | `GET .../drafting-jobs` returns the automatic drafting jobs, newest first | bearer |
| `memory(workspace, scope?, user?, state?)` | `GET .../memory[?scope=user\|workspace&user=<id>&state=proposed\|confirmed\|rejected\|removed\|all]` returns the facts the caller may see; by default proposed and confirmed ones | bearer |
| `addFact(workspace, scope, text, user?)` | `POST .../memory` with `{"scope","text","user"?}`; confirmed at once when the caller may confirm it, otherwise proposed | bearer |
| `fact(workspace, id)` | `GET .../memory/{factId}` returns the fact with its `history` | bearer |
| `confirmFact` / `rejectFact` / `removeFact(workspace, id)` | `POST .../memory/{factId}/confirm\|reject\|remove` with `{}`; a reviewer for workspace facts, the user for their own | bearer |
| `editFact(workspace, id, text)` | `POST .../memory/{factId}/edit` with `{"text"}` | bearer |
| `resolveFactHighlight(workspace, id, highlightId, decision)` | `POST .../memory/{factId}/highlights/{highlightId}` with `{"decision":"keep"\|"remove"}` | bearer |
| `eraseUserFacts(workspace, userId)` | `DELETE .../memory/users/{userId}` returns `{"userId","erased":[...]}`; the user or a reviewer | bearer |
| `resolveHighlight(workspace, proposalId, highlightId, decision)` | `POST .../skills/{proposalId}/highlights/{highlightId}` with `{"decision":"keep"\|"remove"}` | reviewer |
| `destinations(workspace)` | `GET .../destinations` | reviewer |
| `addDestination(workspace, name, url, events?, allowPrivate?)` | `POST .../destinations`; events are `notification.approved`, `action.waiting` and `skill.drafted`; the reply carries the secret | reviewer |
| `removeDestination(workspace, name)` | `DELETE .../destinations/{name}` | reviewer |
| `rotateDestination(workspace, name)` | `POST .../destinations/{name}/rotate`; the reply carries the new secret | reviewer |

Activate, resume, list and the other automation actions go through `automation(workspace, action, input?)`. A listed schedule carries `writes`, `nextRunAt`, its pause state and `destination`.

A run request is one of:

- `{"mode":"workflow","tool":"<tool>","args":{"<name>":"<string>"}}` calls one approved tool.
- `{"mode":"native","question":"<text>"}` runs Mivu's agent with the workspace's promoted skills.
- `{"mode":"external","question":"<text>"}` hands the question to the configured external agent.

A run trace always has `id`, `workspace`, `actor`, `mode` and `status` (`completed` or `failed`). Workflow runs add `tool`, `args` and `result`. Native runs add `question`, `answer` and `steps`. Failed runs add `error` and, when the host refused, `httpStatus`.

Automation actions are `list`, `jobs` and `tick` (no input), and `propose`, `activate`, `approve`, `reject`, `deliver` and `reconcile` (input required).

A pending action is a write the agent proposed. It has `id`, `workspace`, `runId`, `operation`, `method`, `path`, `body`, `risk` and `requestedBy`, a `state`, the decision (`decidedBy`, `decidedAt`, `note`), and `receipt`, `reconciliation` and `trace` once they exist. `duplicateOf` lists earlier actions with the same operation, method, path and body that were pending, or done in the last 24 hours, when it was proposed; `duplicates` gives each one's current state and when it was done (or proposed). A duplicate is flagged, never refused. States: `pending` becomes `rejected`, `expired` or `executing`; `executing` becomes `done`, `failed` or `uncertain`; a workspace reviewer reconciles `uncertain` as `done` or `failed`. Approval follows the workspace's review rules (a high-risk or reviewer-required action needs a reviewer who is not the requester) and runs with the requester's host credential. The `state` filter accepts any state name. Clients percent-encode the action ID and the state.

Errors come back as `{"error":"<code>","message":"<text>"}` with an HTTP status: 400 for invalid requests, 401 without a credential, 403 for `*_denied` codes, 404 for `*_not_found`, and 409 for schedule, job, fact and pending action state conflicts (`fact_not_proposed`, `fact_duplicate`, `correction_already_fact`, `automation_not_active`, `automation_not_paused`, `pending_action_not_pending`, `pending_action_expired`, `pending_action_stale`, `pending_action_not_uncertain`).

## Rules every client follows

- **Origin.** Accept `https://host[:port]`, or `http://` only for `127.0.0.1`, `localhost` and `[::1]`. Reject user info, a path other than `/`, a query, or a fragment.
- **Token.** Must be non-empty printable ASCII with no spaces (`!` to `~`). It is sent only as `Authorization: Bearer <token>`, and never on `health` or `capabilities`.
- **Workspace.** Must match `^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$`. Check this before sending anything.
- **Redirects.** Never follow them, so a token cannot be forwarded to another origin.
- **Timeout.** 90 seconds per request.
- **Errors.** Any non-2xx response raises the language's Mivu error with `status`, `code` and `message`. A response that is not JSON raises it with code `invalid_response`.
- **No local policy.** Clients do not validate actions, inputs or tool names. The server decides, so every client reports the same error for the same mistake.

## Conformance programs

Each SDK has a small program that reads `MIVU_SDK_ORIGIN`, `MIVU_SDK_TOKEN`, `MIVU_SDK_WORKSPACE`, `MIVU_SDK_OTHER_WORKSPACE`, `MIVU_SDK_TOOL`, `MIVU_SDK_ARGS` (a JSON object), `MIVU_SDK_QUESTION`, `MIVU_SDK_REVIEWER_TOKEN`, a destination name `MIVU_SDK_DESTINATION`, and three pending action IDs, `MIVU_SDK_APPROVE_ACTION`, `MIVU_SDK_REJECT_ACTION` and `MIVU_SDK_UNCERTAIN_ACTION`, then prints one JSON report:

```json
{
  "health": {}, "capabilities": {},
  "rejected": { "origin": true, "token": true, "workspace": true },
  "denied": { "status": 403, "code": "skill_access_denied" },
  "invalid": { "status": 400, "code": "invalid_automation" },
  "workflow": {}, "native": {}, "runs": ["<run ids>"], "automations": [],
  "actions": { "pending": ["<action ids>"], "shown": {}, "approved": {}, "rejected": {}, "conflict": { "status": 409, "code": "pending_action_not_pending" }, "reconciled": {} }
}
```

- `rejected` checks that the client refuses `http://example.com`, the token `bad token`, and the workspace `../x` without sending a request.
- `denied` comes from `runs` on the other workspace.
- `invalid` comes from the `approve` automation action sent without an input.
- `actions.pending` lists the `pending` state; `shown` and `approved` use the approve action (with the note `Approved by the SDK.`); `rejected` rejects the reject action without a note; `conflict` approves the rejected action again; `judged` rejects it again with `judge` and no note (400 `invalid_correction`); `reconciled` is the reviewer token reconciling the uncertain action as `done`.
- `learning.draftWith` drafts the rejection's correction `with` the run correction (409 `draft_not_requested`).
- `memory` adds a user fact (text ending with the destination name), lists, edits and shows it (`notProposed`, `highlight`, `denied` and `missing` are the 409, 404, 403 and 404 error paths), has the reviewer confirm, remove and reject two workspace facts, turns the run correction into a user fact, then erases the caller's facts.
- `drafting` reads the threshold, has the reviewer set it to the same value, has the contributor try (403 `skill_review_denied`), and lists the drafting jobs.
- `automation.notActive` runs the proposed schedule while it is a draft (409 `automation_not_active`); `automation.ran` runs it once it is active.

To add a language, write its client and conformance program, then add an entry to the test.
