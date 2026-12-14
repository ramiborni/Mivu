# Contributing to Mivu

Thanks for helping. The most useful contribution right now is a report of connecting Mivu to a real application: what `mivu init` proposed, what you had to map or change by hand, and where the agent went wrong. Open an issue with the details (leave out credentials and private data).

## Set up

You need [Bun](https://bun.sh) 1.4+, the [.NET 10 SDK](https://dotnet.microsoft.com/download) for the orders test host, and Python 3.11+ for the Python client test and the README's Python signature snippet. The other SDK conformance tests run when their toolchain is installed (see [sdk/README.md](sdk/README.md)) and are skipped otherwise; CI runs all of them.

Studio is a React app in `studio/`, served by `mivu studio` through Bun's HTML imports with no separate build step. Set `MIVU_STUDIO_DEV=1` to serve it unminified with hot reload while you work on it. `bun run typecheck` checks both the CLI and Studio.

```sh
bun install
bun run typecheck
bun test
```

`bun test` builds and starts the orders fixture on a loopback port. The Gitea end-to-end test runs when a Gitea binary is available: run `bun examples/gitea/demo.ts --check` once to download it into `.demo/bin`, or set `GITEA_BIN`. The Vikunja test does the same with `bun examples/vikunja/demo.ts --check` or `VIKUNJA_BIN`.

Some tests are skipped unless you opt in. CI opts in to all of them:

- **Docker demos.** The live Chatwoot and Medusa tests need Linux with Docker and the compose plugin. Run them with `MIVU_DOCKER_DEMOS=1 bun test tests/chatwoot-demo.test.ts tests/medusa-demo.test.ts`.
- **Browser.** The Studio phone-width test needs Chrome or Edge (set `MIVU_BROWSER` to its path if it is not found). It is skipped without one; `MIVU_BROWSER_REQUIRE=1` makes a missing browser fail instead.
- **SDKs.** Each SDK conformance test is skipped when its toolchain is missing. `MIVU_SDK_REQUIRE` makes a missing toolchain fail: a comma-separated list such as `python,go`, or `all`. The same setting makes the webhook signature snippet test (`tests/webhook-snippets.test.ts`) fail without Python instead of skipping its Python half.

Other variables the tests read:

- `MIVU_TEST_PYTHON`: the Python interpreter for the Python client, service and snippet tests (default `python`).
- `MIVU_STUDIO_SCREENSHOTS`: a folder; the Studio phone test saves desktop and phone screenshots of the drafting report there.
- `MIVU_TEST_SERVER_BINARY` and `MIVU_TEST_WORKER_BINARY`: run the runtime and service tests against a compiled `mivu server` or CLI instead of the sources.

The webhook, scheduler and automation tests need no setup: they start a local receiver on a loopback port and use an injectable clock, so retries over an hour run instantly.

Tests use a scripted model (`tests/scripted-model.ts`) so they are deterministic and need no API key. Changes to agent behavior should come with a scripted test; claims about model quality belong in an evaluation run with the model and cases recorded.

## Guidelines

- Keep the runtime free of third-party dependencies unless there is a strong reason; it uses Bun's built-ins.
- The host application decides access. Mivu must never widen it: credentials stay out of model requests, and every tool call runs as the acting user.
- Anything that changes what an agent can do (registering a tool, promoting a skill, delivering an action) needs an explicit approval step and a recorded decision.
- Writes are never retried automatically. A write that times out or loses its connection is marked `uncertain` and waits for a reviewer to reconcile it. Webhook delivery is the only place Mivu retries on its own (reads retry only when the host sends `Retry-After`); deliveries carry a `Mivu-Delivery-Id` so a repeat is harmless.
- A learned skill is never promoted automatically, and held-out cases never reach the drafting model. Keep both true in any change to the improve loop.
- Keep pull requests focused, and describe how you verified the change.

## License

By contributing, you agree that your contributions are licensed under the [Apache License 2.0](LICENSE).
