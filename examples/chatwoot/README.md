# Chatwoot demo: customer-facing writes

Connect Mivu to [Chatwoot](https://www.chatwoot.com), an open-source helpdesk, and let the agent reply to customers, resolve conversations and assign them. Every write stops as a pending action until someone approves it, and the approved request runs with the requester's own Chatwoot token. Chatwoot itself decides what each agent can see and change.

You need Linux with Docker and the compose plugin, [Bun](https://bun.sh) 1.4 or later, and a model that supports tool calls (see the [Gitea quickstart](../gitea/README.md#3-choose-a-model) for the options). Chatwoot runs as Linux containers, so this demo does not run natively on Windows or macOS without a Linux Docker host. CI runs it on Ubuntu.

## 1. Start Chatwoot and register the tools

From the repository root:

```sh
bun install
bun examples/chatwoot/demo.ts
```

The script:

- starts Chatwoot v4.20.3 (rails and sidekiq), Postgres 16 with pgvector, and Redis from `docker-compose.yml`, on `127.0.0.1:3000` (`--port` changes it), with an empty database;
- creates a platform app token with a one-off `rails runner` in the rails container, because Chatwoot has no public API for that;
- uses the platform API to create two accounts, each a Mivu workspace, four users and their API tokens:
  - **acme** (Acme Support): **olivia**, an administrator and the Mivu reviewer; **alice**, an agent in the Billing inbox; **bob**, an agent in the Shipping inbox;
  - **globex** (Globex Help): **gina**, an administrator;
- uses olivia's and gina's tokens to create API inboxes and 30 customer conversations: acme conversations 1 to 12 are Billing, 13 to 26 Shipping, and globex has 4;
- registers six tools from `openapi.json` with `mivu init`: three reads (list conversations, conversation details, messages) and three writes:
  - `create-a-new-message-in-a-conversation` (reply to a customer), medium risk, **reviewer required**;
  - `toggle-status-of-a-conversation` (resolve), medium risk;
  - `assign-a-conversation`, medium risk;
- checks through Mivu that agents read their own inbox's conversations and are refused another inbox's.

Leave it running. `Ctrl+C` stops the containers and deletes their volumes. `--check` runs the checks and stops.

### About `openapi.json`

`openapi.json` is Chatwoot's own `swagger/swagger.json` at v4.20.3, unmodified. A test checks its SHA-256 against the pinned file, and the CI job also checks that Chatwoot still publishes that file at the tag. Mivu reads it as it is: the account and conversation IDs are integer path parameters, so the model sends numbers. Each operation lists four alternative security schemes. Mivu skips the two `api_access_token` header schemes and gives the reason, and the demo chooses `userBearerAuth` with `--map-bearer`, so each member acts with their own user token. Chatwoot accepts `Authorization: Bearer <user token>` from v4.19.0.

## 2. Load the credentials and choose a model

In a second terminal at the repository root:

```sh
source .demo/chatwoot/env.sh
```

`MIVU_SKILLS_TOKEN` selects who you are in Mivu; it starts as alice. The other identities are `MIVU_ACME_OLIVIA`, `MIVU_ACME_BOB` and `MIVU_GLOBEX_GINA`.

## 3. Reply to a customer, with approval

```sh
bun run --silent mivu run --root .demo/chatwoot/project --workspace acme \
  "Reply to the customer in acme conversation 1: Your refund was issued today."
```

The run ends with `"status": "pending_action"` and an `actionId`. Nothing has been sent. A reply needs a reviewer, so alice can't approve her own; olivia can:

```sh
MIVU_SKILLS_TOKEN=$MIVU_ACME_OLIVIA bun run --silent mivu action list --root .demo/chatwoot/project --workspace acme
MIVU_SKILLS_TOKEN=$MIVU_ACME_OLIVIA bun run --silent mivu action approve <actionId> --root .demo/chatwoot/project --workspace acme
```

The action becomes `done`, and its receipt holds Chatwoot's response and olivia as the approver. The message was sent with alice's token, so Chatwoot shows alice as its sender. Studio's Pending actions inbox shows the same request.

## 4. Resolve or assign a conversation

```sh
bun run --silent mivu run --root .demo/chatwoot/project --workspace acme "Resolve acme conversation 3."
bun run --silent mivu action approve <actionId> --root .demo/chatwoot/project --workspace acme
```

A medium-risk status change or assignment can be approved by the requester, so alice approves it herself. It is still a pending action first, with a receipt after.

## 5. Chatwoot refuses an agent outside the inbox

bob is only in the Shipping inbox:

```sh
MIVU_SKILLS_TOKEN=$MIVU_ACME_BOB bun run --silent mivu run --root .demo/chatwoot/project --workspace acme \
  "What did the customer write in acme conversation 1?"
```

Chatwoot refuses the read, and the agent says it can't access the conversation. If bob asks for a reply to conversation 2 and olivia approves it, the request still runs with bob's token, Chatwoot refuses it, and the action ends `failed` with Chatwoot's refusal as the receipt. A reviewer's approval never lends the reviewer's access.

## 6. Teach acme its conventions and evaluate

`skills/acme-conversations.md` says acme signs replies with "— Acme Support" and escalates to olivia (user 1). `chatwoot-replay.json` and `chatwoot-evaluation.json` check it with `write:` expectations: which operation is proposed, with which path arguments and body, and that a read-only question or a refused agent proposes no write. Replays and evaluations never send a write to Chatwoot.

```sh
bun run --silent mivu skill propose --root .demo/chatwoot/project --workspace acme --skill acme-conversations \
  --draft examples/chatwoot/skills/acme-conversations.md --correction "Sign replies and escalate to Olivia."
export MIVU_SKILLS_TOKEN=$MIVU_ACME_OLIVIA
bun run --silent mivu skill replay <proposalId> --root .demo/chatwoot/project --workspace acme --cases examples/chatwoot/chatwoot-replay.json
bun run --silent mivu skill approve <proposalId> --root .demo/chatwoot/project --workspace acme
bun run --silent mivu skill promote <proposalId> --root .demo/chatwoot/project --workspace acme
export MIVU_SKILLS_TOKEN=$MIVU_ACME_ALICE
bun src/evaluation-cli.ts --root .demo/chatwoot/project --workspace acme --control-workspace globex \
  --cases examples/chatwoot/chatwoot-evaluation.json --provider-kind live
```

The cases use the IDs a fresh Chatwoot gives the seed, which the seed checks.

## 7. Learn a tone rule from a rejected reply (0.3)

alice asks for an answer to a billing customer. The agent reads the conversation and proposes a casual reply. olivia rejects it with a reason and two flags: `--draft` asks Mivu to draft a skill from the rejection, and `--judge` says the reply was the right write but its wording was wrong, so the reason becomes a judged rubric:

```sh
bun run --silent mivu run --root .demo/chatwoot/project --workspace acme \
  "Answer the customer in acme conversation 4 about their refund."
export MIVU_SKILLS_TOKEN=$MIVU_ACME_OLIVIA
bun run --silent mivu action reject <actionId> --root .demo/chatwoot/project --workspace acme \
  --note "too informal" --draft --judge
```

The rejection's fix case is the run's question with its recorded conversation read as a fixture, expecting a `create-a-new-message-in-a-conversation` proposal and a `judge: too informal` verdict from the workspace model (labelled "judged"). The improve loop revises `acme-conversations`, the skill the run used, for at most 3 rounds and within 20% growth, and proposes the first passing draft. Without `--judge` a rejection expects no write at all, or the exact `--suggested-body`.

A drafter can copy customer data from the trace. Any value from the conversation read (the customer's name or email) that appears in the draft is highlighted, and approval is refused until each is kept or removed:

```sh
bun run --silent mivu skill show <proposalId> --root .demo/chatwoot/project --workspace acme   # lists the highlights
bun run --silent mivu skill highlight <proposalId> --highlight h1 --decision remove --root .demo/chatwoot/project --workspace acme
bun run --silent mivu skill highlight <proposalId> --highlight h2 --decision remove --root .demo/chatwoot/project --workspace acme
bun run --silent mivu skill replay <proposalId> --root .demo/chatwoot/project --workspace acme
bun run --silent mivu skill approve <proposalId> --root .demo/chatwoot/project --workspace acme
bun run --silent mivu skill promote <proposalId> --root .demo/chatwoot/project --workspace acme
```

Other trace values the skill already held, such as the assignee "Olivia Admin", may be highlighted too; keep those with `--decision keep`. Removing a value has the workspace model rewrite only the sentences that hold it (one model call, counted toward `MIVU_MODEL_MAX_USD`); if the value is still there the removal is refused and the draft is unchanged. The edited draft must be replayed before approval. Promotion needs the fix case passing and no held-out regressions; afterwards the fix case joins acme's held-out set, and new runs answer formally.

This section has not been run with a live model yet; the numbers in the main README come from the [Gitea run](../gitea/README.md#recorded-03-run). CI runs it with a scripted model, as below.

## Tests

`tests/chatwoot-demo.test.ts` always runs the seed, the token setup and this walkthrough against a fake Chatwoot (`tests/chatwoot-fake.ts`) with a scripted model, which also plays the drafter and the judge in section 7. With `MIVU_DOCKER_DEMOS=1` on Linux with Docker, it also runs `demo.ts` against the real Chatwoot and repeats the walkthrough there; the `chatwoot-demo` CI job does that.
