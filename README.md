# OpenCode Pi Pipeliner

Run [pi Pipeliner](https://github.com/matrixlord/pipeliner) from OpenCode V2.

## Install

Requires OpenCode 2.7.0, Node.js 22.18+, and `pi` with Pipeliner installed and available on the server's `PATH`.

```sh
opencode plugin add github:matrixlord/opencode-pi-pipeliner
```

Accept OpenCode Desktop's plugin confirmation to enable its progress panel.

```text
/pipe pipeline-name optional text
/pipe --debug pipeline-name optional text
```

Each invocation runs `pi --mode rpc` in the session's project directory. It uses pi's installed configuration, credentials, extensions, executors, and pipeline lookup. Multiple runs can execute concurrently.

Progress, widgets, warnings, elapsed time, and Stop appear above the prompt. Select, confirmation, and input questions use OpenCode forms. Multiline questions use the panel's Answer control. In the terminal, the command palette also provides **Manage pipelines**.

Completed reports enter the originating conversation and wake its agent. Failed delivery remains available through **Retry report**; persisted reports are retried when the plugin loads.

If Pipeliner refuses an untrusted project, a form offers one-run approval. Approval retries with `pi --approve`; it does not save a trust decision.

## Headless

```sh
npx --yes --package=github:matrixlord/opencode-pi-pipeliner opencode-pipe pipeline-name optional text
```

The headless runner waits, prints the report, and exits nonzero on failure or cancellation. Questions are canceled; projects needing trust must be trusted through pi first. This command does not create an OpenCode conversation.

## Update or remove

```sh
opencode plugin update github:matrixlord/opencode-pi-pipeliner
opencode plugin remove github:matrixlord/opencode-pi-pipeliner
```

Plugin unload stops active runs. Active progress is held in memory; completed, undelivered reports are persisted. While running, the plugin checkpoints session metadata every 30 seconds to refresh OpenCode's default idle-location timer.

## Development

```sh
npm ci
npm run compile
npm run check
npm test
OPENCODE_BIN=/path/to/opencode node --test tests/integration.test.ts
```

The compiled headless CLI in `dist/` is committed. Regenerate it with `npm run compile` after changing its source. Git installations require no build scripts.

The integration test uses the supplied OpenCode binary, a fake pi process, and a local model fixture to test command registration, dialogs, report delivery, and the agent's response.

Desktop rendering, interactive terminal rendering, and Windows process termination require platform testing.

MIT licensed.
