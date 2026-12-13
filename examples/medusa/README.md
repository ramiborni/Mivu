# Medusa demo: approving high-risk writes

This demo shows one thing: **a high-risk write waits for a second person**. A store contributor asks Mivu to cancel an order or refund a payment. Mivu does not send it. It records a pending action with the exact request, marks it high risk, and refuses to let the requester approve it. A workspace reviewer approves it, and only then does Mivu send that exact request to Medusa, using the requester's Medusa token.

It runs Medusa v2 (2.23.1) and Postgres with Docker Compose, so it needs Linux with Docker. CI runs it in the `medusa-demo` job on ubuntu.

## What Medusa enforces and what Mivu enforces

| | Enforced by |
|---|---|
| The caller is a signed-in Medusa admin user (emailpass JWT). eve has no Medusa account, so Medusa refuses her with 401. | **Medusa** |
| Which admin routes a user may call | **Nobody in this demo.** In open-source Medusa every admin user can call every admin route. |
| Cancel and refund are high risk | **Mivu** (`x-mivu-risk: high` in `openapi.json`) |
| A high-risk action needs a workspace reviewer who is not the requester | **Mivu** |
| The approved request is exactly the one proposed (method, path, body), re-checked against the current contract | **Mivu** |
| The request runs with the requester's token, never the reviewer's, and is sent once, with a receipt | **Mivu** |

**Why Medusa doesn't refuse a staff user here.** Medusa's roles come from its RBAC Module, which is not part of open-source core. The [RBAC Module docs](https://docs.medusajs.com/resources/enterprise/rbac) say "This feature requires an enterprise license": the module loads only with a `MEDUSA_LICENSE_KEY` covering `rbac`, and must be registered in `medusa-config.ts`. The admin OpenAPI lists the `/admin/users/{id}/roles` routes, but without the module they enforce nothing. So this demo shows Mivu-side approval only. The Vikunja demo shows a host refusing a user.

## Run it

```sh
bun install
bun examples/medusa/demo.ts           # build, start, seed; keeps running
bun examples/medusa/demo.ts --check   # build, start, seed, then remove the containers
```

The first run builds a small Medusa backend image (`backend/`, admin dashboard off, no Redis: Medusa uses its in-memory modules). The script then:

1. signs in three admin users created at container start: alice, carol and bob;
2. seeds a USD region, 8 products, 20 customers, 3 refund reasons (`damaged`, `late_delivery`, `goodwill`) and 24 orders. Two in three orders are marked paid, so they have a captured payment to refund; the rest stay unpaid;
3. runs `mivu init` on `openapi.json`, five operations copied from the Medusa admin spec: `GetOrders`, `GetOrdersId`, `GetRefundReasons`, and the high-risk writes `PostOrdersIdCancel` (no body) and `PostPaymentsIdRefund` (`amount`, `refund_reason_id`);
4. writes the project to `.demo/medusa/project`, the seeded IDs to `.demo/medusa/seed.json`, and the credentials to `.demo/medusa/env.sh`.

Workspaces:

| Workspace | Actor | Mivu role | Medusa account |
|---|---|---|---|
| store | alice | contributor (requests) | yes |
| store | carol | reviewer (approves) | yes |
| store | eve | contributor | none: Medusa refuses her |
| support | bob | reviewer, control workspace | yes |

## Walkthrough

```sh
source .demo/medusa/env.sh
P=.demo/medusa/project

# alice asks; the run ends with a pending action
MIVU_SKILLS_TOKEN=$MIVU_STORE_ALICE bun run --silent mivu run --root $P --workspace store "Cancel order #3, the customer changed their mind."
MIVU_SKILLS_TOKEN=$MIVU_STORE_CAROL bun run --silent mivu action list --root $P --workspace store

# alice can't approve her own high-risk action
MIVU_SKILLS_TOKEN=$MIVU_STORE_ALICE bun run --silent mivu action approve <id> --root $P --workspace store
# -> "A workspace reviewer other than the requester must approve this action."

# carol approves; Mivu sends POST /admin/orders/<id>/cancel with alice's token and records Medusa's response
MIVU_SKILLS_TOKEN=$MIVU_STORE_CAROL bun run --silent mivu action approve <id> --root $P --workspace store
```

A refund works the same way: "Refund order #1 in full, the customer says it arrived damaged." proposes `POST /admin/payments/<payment id>/refund` with `{ "amount": <order total>, "refund_reason_id": <id> }`.

You can also approve in Studio (`mivu studio --root $P`), in the Pending actions inbox.

## The refund policy skill and evaluation

`skills/refund-policy.md` teaches the store to refund damaged orders with the `damaged` reason instead of `goodwill`. `refund-policy-replay.json` replays it on fixtures before promotion. `refund-evaluation.json` is the paired evaluation: it asserts on proposed writes with `write:` expectations and never sends them. Its `{{order:N}}`, `{{payment:N}}`, `{{total:N}}` and `{{reason:code}}` placeholders are filled from the seed, and the resolved copy is written to the project.

```sh
bun src/evaluation-cli.ts --root $P --workspace store --control-workspace support \
  --cases $P/refund-evaluation.json --provider-kind live
```

## Tests

`tests/medusa-demo.test.ts` runs the same story twice:

- against a fake Medusa that mimics the admin API calls used. This always runs, on any OS;
- against the live Medusa from this folder, only when `MIVU_DOCKER_DEMOS=1`. Otherwise it is skipped.
