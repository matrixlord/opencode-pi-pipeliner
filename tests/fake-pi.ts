import { createInterface } from 'node:readline'
import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'

const emit = (value: object) => process.stdout.write(JSON.stringify(value) + '\n')
const notify = (message: string, notifyType = 'info') => emit({ type: 'extension_ui_request', method: 'notify', message, notifyType })
const done = () => emit({ type: 'response', id: 'pipe', success: true })
const mode = process.env.TEST_MODE
const approved = process.argv.includes('--approve')
const replies: object[] = []
let hold: ReturnType<typeof setInterval> | undefined

for await (const line of createInterface({ input: process.stdin })) {
  const command = JSON.parse(line)
  if (command.type === 'get_commands') {
    if (mode === 'startup-hang') { hold = setInterval(() => {}, 1000); continue }
    if (mode === 'early') process.exit(7)
    if (mode === 'malformed') { process.stdout.write('broken\n'); continue }
    emit({ type: 'response', id: 'commands', success: true, data: { commands: [
      { name: 'pipe', source: mode === 'missing' ? 'prompt' : 'extension' },
    ] } })
  } else if (command.type === 'prompt') {
    if (process.env.TEST_REQUEST) writeFileSync(process.env.TEST_REQUEST, command.message)
    if ((mode === 'trust' && !approved) || mode === 'denied' || mode === 'wrong-project') {
      notify(`Pipelines run only in trusted projects. To trust ${process.cwd()}${mode === 'wrong-project' ? '-other' : ''}, start pi there, run /trust and restart pi.`, 'error')
      done()
    } else if (mode === 'hold' || mode === 'tree') {
      if (mode === 'tree') {
        const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'])
        writeFileSync(process.env.TEST_PID!, String(child.pid))
      }
      emit({ type: 'extension_ui_request', method: 'setWidget', widgetKey: 'pipeline-running', widgetLines: ['Running'] })
      notify('Working')
      hold = setInterval(() => {}, 1000)
    } else if (mode === 'dialogs' || mode === 'timeout') {
      const dialogs = mode === 'timeout'
        ? [{ method: 'input', id: 'expired', title: 'First', timeout: 50 }, { method: 'confirm', id: 'next', title: 'Second', message: 'Continue?' }]
        : [
          { method: 'select', id: 'select', title: 'Pick', options: ['A', 'B'] },
          { method: 'confirm', id: 'confirm', title: 'Confirm', message: 'Continue?' },
          { method: 'input', id: 'input', title: 'Input', placeholder: 'Type here' },
          { method: 'editor', id: 'editor', title: 'Editor', prefill: '  draft\n' },
        ]
      for (const dialog of dialogs) emit({ type: 'extension_ui_request', ...dialog })
    } else if (mode === 'disconnect') {
      process.stdout.end()
      hold = setInterval(() => {}, 1000)
    } else if (mode === 'failure') {
      notify('Parse failed', 'error'); done()
    } else if (mode === 'rpc-error') {
      emit({ type: 'response', id: 'pipe', success: false, error: 'Rejected' })
    } else if (mode === 'hang') {
      notify('Report'); done(); hold = setInterval(() => {}, 1000)
    } else if (mode === 'empty') done()
    else {
      notify('Keep', 'warning')
      notify('Obsolete')
      notify(command.message + '\nα\u2028β\u2029γ')
      done()
    }
  } else if (command.type === 'extension_ui_response') {
    replies.push(command)
    if (mode === 'timeout' || replies.length === 4) { notify(JSON.stringify(replies)); done() }
  }
}
if (mode !== 'hang') clearInterval(hold)
