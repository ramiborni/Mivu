# Media

## studio-demo.gif

The [Studio tour](../../README.md#mivu-studio) links to this recording of the earlier interface. On the live [Gitea demo](../../examples/gitea/README.md) it shows, in Studio: acme's question answered with the default wording while the `repoGet` call streams in, the `repo-status` proposal beside its replay, approval and promotion, the same question answered with acme's learned wording, and globex unaffected. Model waits are sped up; everything else plays in real time.

### Regenerate it

[`record-demo.ts`](record-demo.ts) drives headless Edge (or Chrome) over the DevTools protocol, captures 1280×800 screenshots, and encodes the GIF in JavaScript (`gifenc`, `fast-png`; no ffmpeg). It loads the demo connections into Studio's session storage instead of typing credentials, and refuses to write the GIF if any credential, the local username, or a local path appears in the page text, or if the page shows an image, canvas, video, or URL background image whose pixels that check cannot read. Studio runs against a temporary copy of the demo project with HOME and USERPROFILE pointed at an empty temporary folder, and only the page viewport is captured.

From the repository root, with a model configured as in [step 3 of the quickstart](../../examples/gitea/README.md#3-choose-a-model):

```sh
bun install
bun examples/gitea/demo.ts            # terminal 1, leave it running
source .demo/gitea/env.sh             # terminal 2 (PowerShell: . .demo/gitea/env.ps1)
bun run --silent mivu skill propose --root .demo/gitea/project --workspace acme --skill repo-status \
  --draft examples/gitea/skills/repo-status.md --correction "We call archived repositories retired and send people to #platform-team before reviving one."
MIVU_SKILLS_TOKEN=$MIVU_ACME_CAROL bun run --silent mivu skill replay --root .demo/gitea/project --workspace acme <id> \
  --cases examples/gitea/repo-status-replay.json
bun docs/media/record-demo.ts         # writes docs/media/studio-demo.gif
```

The recording needs a fresh demo: a pending, replayed `repo-status` proposal and no promoted skill. It starts its own Studio (port 4396) and browser (debugging port 9398); change them with `--studio-port` and `--edge-port`. Pass `--frames <dir>` to keep the raw screenshots for review. Check that the result stays at most 30 seconds and 5 MB; the script prints both.
