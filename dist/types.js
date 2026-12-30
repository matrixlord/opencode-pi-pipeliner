export function pipelineName(args) {
    const name = args.trim().replace(/^--debug(?:\s+|$)/, '').split(/\s/)[0];
    if (!name)
        throw new Error('Usage: /pipe [--debug] <pipeline-name> [text]');
    return name;
}
export function reportText(state) {
    return state.messages.join('\n\n');
}
export function elapsed(started, ended) {
    const seconds = Math.max(0, Math.floor(((ended ?? Date.now()) - started) / 1000));
    return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
        .map(n => String(n).padStart(2, '0')).join(':');
}
