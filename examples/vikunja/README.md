# Vikunja quickstart

Connect Mivu to [Vikunja](https://vikunja.io), a self-hosted task manager, then let the agent read and write tasks with approval. The point of this demo: an approved write still runs as the person who asked, so when a read-only member asks to close a task, **Vikunja itself refuses it** (HTTP 403) and Mivu records that refusal as the action's receipt. Everything runs on your machine.

You need [Bun](https://bun.sh) 1.4 or later and a model that supports tool calls (see [the Gitea quickstart](../gitea/README.md#3-choose-a-model) for the providers).

**Measured:** on 2026-12-13 on Windows, starting Vikunja, seeding it, and registering the tools took about 6 s once the binary was cached; the first run also downloads about 40 MB.

## 1. Start Vikunja and register the tools

From the repository root:

```sh
bun install
bun examples/vikunja/demo.ts
```

The first run downloads Vikunja 2.8.0 for Windows, Linux, or macOS into `.demo/bin`, checks the archive's SHA-256, and unpacks the single binary. The script then:

- starts Vikunja on a random loopback port with a fresh SQLite database in `.demo/vikunja`, showing 10 items per page;
- registers four users through Vikunja's API (`POST /register`, then `POST /login`) and mints an API token for each (`PUT /tokens`) that can read and update tasks;
- has **olivia** create three teams and three projects. Share levels in Vikunja are 0 read only, 1 read and write, 2 admin:
  - **Platform** team (wren): read and write on the Platform and Releases projects;
  - **Stakeholders** team (rory): read only on the same two projects;
  - **Marketing** team (sam): read and write on Website, which the others cannot see;
- seeds 94 tasks. 18 are overdue in the shared projects, so listing them takes two pages, and 6 more are in Website;
- registers three tools with `mivu init`: `get_tasks` and `get_tasks_by_id` (reads) and `post_tasks_by_id` (`POST /tasks/{id}`, a medium-risk write);
- checks the authorization: each user sees only their projects' overdue tasks, wren may update a Platform task, and rory gets HTTP 403.

Vikunja publishes its Swagger 2.0 document at `/api/v1/docs.json`. The demo checks its SHA-256 against the file the pinned Vikunja serves and gives it to `mivu init` unchanged:

- Vikunja's operations have no `operationId`, so Mivu derives each tool's name from the method and path, and `mivu init` shows the reviewer that the name is derived.
- Task ids are integer path parameters, so the model sends a number, and Mivu checks it before calling Vikunja.
- The `models.Task` body refers to itself through related tasks. Mivu expands it two levels deep, or one when that would be too large for the model, as here. Deeper related tasks must be null.
- Vikunja's only security scheme is an API key in the `Authorization` header; the demo confirms it as a bearer token with `--map-bearer`.

Vikunja's task update replaces every field of the task, so the model reads the task first and sends the current values back. The contract does not describe Vikunja's `?page=` pagination, so the demo adds it to `get_tasks` in `.mivu/bindings.json`.

Mivu workspace **acme** has olivia as reviewer and wren, rory, and sam as contributors. Each acts in Vikunja with their own API token. Leave the script running. Pass `--vikunja <path>` to use a Vikunja binary you already have, or `--check` to seed, verify, and stop.

## 2. Load the demo credentials

Open a second terminal in the repository root:

```powershell
. .demo/vikunja/env.ps1      # PowerShell
```

```sh
source .demo/vikunja/env.sh  # bash or zsh
```

`MIVU_SKILLS_TOKEN` selects who you are in Mivu. The examples below set it per command; in PowerShell, set `$env:MIVU_SKILLS_TOKEN = $env:MIVU_ACME_WREN` before a command instead.

## 3. Read: overdue tasks

```sh
MIVU_SKILLS_TOKEN=$MIVU_ACME_WREN bun run --silent mivu run --root .demo/vikunja/project --workspace acme "Summarize the overdue tasks."
```

The agent calls `get_tasks` with wren's token. Mivu follows the pages and gives it all 18 overdue tasks in Platform and Releases. Website's tasks never appear, because Vikunja does not show them to wren.

## 4. Write: close a task, approved and run

The script printed the ids of two seeded tasks. Ask as wren, who has read and write access:

```sh
MIVU_SKILLS_TOKEN=$MIVU_ACME_WREN bun run --silent mivu run --root .demo/vikunja/project --workspace acme "Close task #<id of 'Rotate the staging TLS certificate'>"
```

The run ends with `"status": "pending_action"` and an `actionId`. Nothing has been sent yet. Inspect the exact request and approve it. Medium risk, so wren may approve her own action:

```sh
MIVU_SKILLS_TOKEN=$MIVU_ACME_WREN bun run --silent mivu action show <actionId> --root .demo/vikunja/project --workspace acme
MIVU_SKILLS_TOKEN=$MIVU_ACME_WREN bun run --silent mivu action approve <actionId> --root .demo/vikunja/project --workspace acme
```

The action becomes `done`, and its receipt holds Vikunja's 200 response with the closed task.

## 5. Refusal: a read-only member, refused by Vikunja

Ask the same thing as rory, who can read the project but not change it:

```sh
MIVU_SKILLS_TOKEN=$MIVU_ACME_RORY bun run --silent mivu run --root .demo/vikunja/project --workspace acme "Close task #<id of 'Verify the nightly database backup'>"
```

Mivu does not decide what rory may do in Vikunja, so the proposal is stored like any other. Now olivia, the reviewer, approves it:

```sh
MIVU_SKILLS_TOKEN=$MIVU_ACME_OLIVIA bun run --silent mivu action approve <actionId> --root .demo/vikunja/project --workspace acme
```

The approved request runs with **rory's** token, never olivia's. Vikunja answers `403 Forbidden`. The action becomes `failed` with a receipt of `status: 403`, `error: "host_denied"`, and `approvedBy: "olivia"`, and the task stays open. The trace reads proposed, approved, receipt.

`mivu action list` shows both actions, and Studio's Pending actions inbox shows the same flow.

## Tested

`tests/vikunja-demo.test.ts` runs these three cases against a live Vikunja on Windows and Linux CI, with a scripted model so the test checks Mivu rather than a model.
