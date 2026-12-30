#!/usr/bin/env node
import { Run } from "./run.js";
import { reportText } from "./types.js";
const args = process.argv.slice(2);
if (args.length === 0 || args[0] === '--help') {
    console.log('Usage: opencode-pipe [--debug] <pipeline-name> [text]\nRuns pi in the current folder, waits, and prints its report. Questions are cancelled.');
    process.exitCode = args.length === 0 ? 1 : 0;
}
else {
    try {
        const run = new Run(args.join(' '), process.cwd(), () => {
            if (run.state.status === 'Awaiting approval') {
                console.error('The project is not trusted. Open pi here and run /trust first.');
                run.decide(false);
            }
            else if (run.state.dialog) {
                console.error('Cannot answer a question in noninteractive mode: ' + run.state.dialog.title);
                run.answer({ id: run.state.dialog.id, cancelled: true });
            }
        });
        const stop = () => { run.stop(); };
        process.once('SIGINT', stop);
        process.once('SIGTERM', stop);
        run.start();
        const state = await run.done;
        const text = reportText(state);
        if (text)
            console.log(text);
        process.exitCode = state.status === 'Completed' ? 0 : 1;
        process.removeListener('SIGINT', stop);
        process.removeListener('SIGTERM', stop);
    }
    catch (error) {
        console.error(String(error));
        process.exitCode = 1;
    }
}
