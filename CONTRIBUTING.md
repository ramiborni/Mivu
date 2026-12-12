# Contributing to Mivu

Thanks for helping. The most useful contribution right now is a report of connecting Mivu to a real application: what `mivu init` proposed, what you had to map or change by hand, and where the agent went wrong. Open an issue with the details (leave out credentials and private data).

## Set up

You need [Bun](https://bun.sh) 1.4+, the [.NET 10 SDK](https://dotnet.microsoft.com/download) for the orders test host, and Python 3.11+ for the Python client test.

```sh
bun install
bun run typecheck
bun test
```

`bun test` builds and starts the orders fixture on a loopback port. The Gitea end-to-end test runs when a Gitea binary is available: run `bun examples/gitea/demo.ts --check` once to download it into `.demo/bin`, or set `GITEA_BIN`.

Tests use a scripted model (`tests/scripted-model.ts`) so they are deterministic and need no API key. Changes to agent behavior should come with a scripted test; claims about model quality belong in an evaluation run with the model and cases recorded.

## Guidelines

- Keep the runtime free of third-party dependencies unless there is a strong reason; it uses Bun's built-ins.
- The host application decides access. Mivu must never widen it: credentials stay out of model requests, and every tool call runs as the acting user.
- Anything that changes what an agent can do (registering a tool, promoting a skill, delivering an action) needs an explicit approval step and a recorded decision.
- Keep pull requests focused, and describe how you verified the change.

## License

By contributing, you agree that your contributions are licensed under the [Apache License 2.0](LICENSE).
