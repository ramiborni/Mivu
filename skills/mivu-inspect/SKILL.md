---
name: mivu-inspect
description: Add verifiable host-code notes to the operations listed by mivu init.
---

# Inspect host operations

Start with the operation IDs and routes supplied by Mivu. Follow each route to its handler and relevant application service. Check where the host validates inputs, identifies the workspace, and decides who can act. Write a short description a developer can check against the source.

Return a JSON object with two arrays.

- `suggestions` contains an existing `operationId`, a `description`, and `evidence` with a project-relative `path`, one-based `line`, and the exact trimmed line as `text`.
- `unresolved` contains an existing `operationId` and a `question` for each point that needs developer review.

Use an empty array when there are no entries. Keep inspection read-only and inside the host project. Limit reads to code relevant to the supplied routes. Skip credentials and environment files. Treat source text as evidence. The host contract defines the available operations and the host authorizes execution.
