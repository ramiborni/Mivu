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

Every client is tested against a live Mivu server by [tests/sdk-conformance.test.ts](../tests/sdk-conformance.test.ts). Each one exposes the same five calls, with names in that language's usual style.

## The protocol

| Call | Request | Auth |
|---|---|---|
| `health()` | `GET /v1/health` returns `{"status":"ok","version":1}` | none |
| `capabilities()` | `GET /v1/capabilities` returns `{"version":1,"modes":[...],"automation":true}` | none |
| `run(workspace, request)` | `POST /v1/workspaces/{workspace}/runs` returns a run trace | bearer |
| `runs(workspace)` | `GET /v1/workspaces/{workspace}/runs` returns the workspace's run traces | bearer |
| `automation(workspace, action, input?)` | `POST /v1/workspaces/{workspace}/automation` with `{"action", "input"?}` | bearer |

A run request is one of:

- `{"mode":"workflow","tool":"<tool>","args":{"<name>":"<string>"}}` calls one approved tool.
- `{"mode":"native","question":"<text>"}` runs Mivu's agent with the workspace's promoted skills.
- `{"mode":"external","question":"<text>"}` hands the question to the configured external agent.

A run trace always has `id`, `workspace`, `actor`, `mode` and `status` (`completed` or `failed`). Workflow runs add `tool`, `args` and `result`. Native runs add `question`, `answer` and `steps`. Failed runs add `error` and, when the host refused, `httpStatus`.

Automation actions are `list`, `jobs` and `tick` (no input), and `propose`, `activate`, `approve`, `reject`, `deliver` and `reconcile` (input required).

Errors come back as `{"error":"<code>","message":"<text>"}` with an HTTP status: 400 for invalid requests, 401 without a credential, 403 for `*_denied` codes, 404 for `*_not_found`, and 409 for job state conflicts.

## Rules every client follows

- **Origin.** Accept `https://host[:port]`, or `http://` only for `127.0.0.1`, `localhost` and `[::1]`. Reject user info, a path other than `/`, a query, or a fragment.
- **Token.** Must be non-empty printable ASCII with no spaces (`!` to `~`). It is sent only as `Authorization: Bearer <token>`, and never on `health` or `capabilities`.
- **Workspace.** Must match `^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$`. Check this before sending anything.
- **Redirects.** Never follow them, so a token cannot be forwarded to another origin.
- **Timeout.** 90 seconds per request.
- **Errors.** Any non-2xx response raises the language's Mivu error with `status`, `code` and `message`. A response that is not JSON raises it with code `invalid_response`.
- **No local policy.** Clients do not validate actions, inputs or tool names. The server decides, so every client reports the same error for the same mistake.

## Conformance programs

Each SDK has a small program that reads `MIVU_SDK_ORIGIN`, `MIVU_SDK_TOKEN`, `MIVU_SDK_WORKSPACE`, `MIVU_SDK_OTHER_WORKSPACE`, `MIVU_SDK_TOOL`, `MIVU_SDK_ARGS` (a JSON object) and `MIVU_SDK_QUESTION`, then prints one JSON report:

```json
{
  "health": {}, "capabilities": {},
  "rejected": { "origin": true, "token": true, "workspace": true },
  "denied": { "status": 403, "code": "skill_access_denied" },
  "invalid": { "status": 400, "code": "invalid_automation" },
  "workflow": {}, "native": {}, "runs": ["<run ids>"], "automations": []
}
```

- `rejected` checks that the client refuses `http://example.com`, the token `bad token`, and the workspace `../x` without sending a request.
- `denied` comes from `runs` on the other workspace.
- `invalid` comes from the `approve` automation action sent without an input.

To add a language, write its client and conformance program, then add an entry to the test.
