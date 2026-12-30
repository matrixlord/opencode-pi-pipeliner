# OpenCode Pi Pipeliner

An OpenCode V2 plugin that runs [Pipeliner](https://github.com/matrixlord/pi-pipeliner) pipelines. Pipeliner is the [pi](https://pi.dev) extension that runs multi-step LLM workflows. Type `/pipe` in OpenCode, as you do in pi, and watch the running steps and their time above the prompt.

To write pipelines, see the [Pipeliner documentation](https://github.com/matrixlord/pi-pipeliner#readme).

## Install

Install [pi](https://pi.dev) and [Pipeliner](https://github.com/matrixlord/pi-pipeliner) first. Then, in a shell:

```bash
opencode plugin add github:matrixlord/opencode-pi-pipeliner
```

Accept OpenCode Desktop's plugin confirmation to enable its progress panel.

## Use

```
/pipe [--debug] <pipeline-name> [your text]
```

Run it in the project folder that holds your `.pi/pipelines/`. The full command appears above the prompt while the pipeline runs in the background, so you can keep talking to OpenCode. When it ends, the command and raw report stay there until you dismiss them. In a terminal, **Manage pipelines** also lets you view or dismiss reports.

If pi does not trust the project, OpenCode shows its folder and asks. **Trust and run** lets pi load project settings, install packages and run project code for this run only. **Cancel** does not run the pipeline. To save your choice, open pi in that folder and run `/trust`.

Press the Stop button above the prompt to cancel the pipeline. In a terminal, choose **Manage pipelines** from the command palette, select the pipeline, then **Stop**. Do not update the plugin during a pipeline: that cancels it.

OpenCode 2.7.0 can unload idle project services and stop pipelines. For long runs, set `experimental.location_idle_timeout` to `false` in the project's `opencode.json`; the default timeout is 60 minutes.

`npx --yes --package=github:matrixlord/opencode-pi-pipeliner opencode-pipe <pipeline-name>` waits for the pipeline and prints the report. It cannot ask, so the project must already be trusted in pi.

## How it works

`/pipe` starts your own `pi` in its [RPC mode](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/rpc.md), with your settings, extensions and models, and sends it the same `/pipe` command. Progress and reports appear in the plugin UI, outside OpenCode's conversation. They do not invoke the OpenCode model or consume its tokens. Pipeline steps use the models configured in pi.

The plugin shows warnings and errors from pi, including errors about missing step types. It also reports if pi fails to start, Pipeliner is missing or pi stops before the pipeline ends.

## Development

```bash
npm ci
npm run check
npm test
```
