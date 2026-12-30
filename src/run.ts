import { spawn, execFile, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { piCommand, taskkill } from './platform.ts'
import { pipelineName, type Dialog, type Reply, type RunState } from './types.ts'

type Options = {
  env?: NodeJS.ProcessEnv
  startupTimeout?: number
  shutdownTimeout?: number
  killTimeout?: number
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export class Run {
  readonly state: RunState
  readonly done: Promise<RunState>
  private resolve!: (state: RunState) => void
  private child?: ChildProcessWithoutNullStreams
  private approved = false
  private stopped = false
  private failed = false
  private rejected = false
  private pipelineStarted = false
  private prompted = false
  private finishing = false
  private timers = new Set<ReturnType<typeof setTimeout>>()
  private questions: Dialog[] = []
  private options: Options
  private changed: () => void
  private began = false

  constructor(args: string, directory: string, changed: () => void = () => {}, options: Options = {}) {
    this.options = options
    this.changed = changed
    this.state = {
      id: randomUUID(), name: pipelineName(args), args, directory: realpathSync(directory),
      status: 'Running', started: Date.now(), ended: null, messages: [], info: '',
      widgets: Object.create(null), dialog: null,
    }
    this.done = new Promise(resolve => { this.resolve = resolve })
  }

  start() {
    if (this.began) return
    this.began = true
    this.launch()
  }

  private later(fn: () => void, delay: number) {
    const timer = setTimeout(() => { this.timers.delete(timer); fn() }, delay)
    this.timers.add(timer)
    return timer
  }

  private clearTimers() {
    for (const timer of this.timers) clearTimeout(timer)
    this.timers.clear()
  }

  private keep(message?: string) {
    for (const text of [this.state.info, message]) {
      if (text?.trim()) this.state.messages.push(text.trim())
    }
    this.state.info = ''
  }

  private error(message: string) {
    this.failed = true
    this.keep('Error: ' + message)
    this.changed()
  }

  private send(record: object) {
    if (!this.child || this.child.stdin.destroyed || this.finishing || this.stopped) return
    this.child.stdin.write(JSON.stringify(record) + '\n', error => {
      if (error && !this.finishing && !this.stopped && !this.state.ended) {
        this.error('pi closed the RPC connection. ' + error.message)
        this.terminate()
      }
    })
  }

  private launch() {
    const [file, args] = piCommand(this.approved)
    this.child = spawn(file, args, {
      cwd: this.state.directory,
      env: { ...process.env, ...this.options.env, NoDefaultCurrentDirectoryInExePath: '1' },
      detached: process.platform !== 'win32', windowsHide: true, stdio: 'pipe',
    })
    const child = this.child
    const startup = this.later(() => {
      this.error('pi did not answer get_commands before the startup timeout.')
      this.terminate()
    }, this.options.startupTimeout ?? 30000)
    const connectionLost = () => {
      if (this.finishing || this.stopped || this.state.ended || this.state.status === 'Stopping') return
      this.later(() => {
        if (this.finishing || this.stopped || this.state.ended) return
        this.error('pi closed the RPC connection before the pipeline finished.')
        this.terminate()
      }, 100)
    }
    child.once('error', error => this.error('Could not start pi. ' + error.message))
    child.stdin.on('error', connectionLost)
    child.stdout.on('error', connectionLost)
    child.stderr.on('error', error => { this.keep(error.message); this.changed() })
    child.stderr.setEncoding('utf8').on('data', (text: string) => {
      if (!this.stopped) { this.keep(text); this.changed() }
    })
    let pending = ''
    const receive = (line: string) => {
      if (this.finishing || this.stopped || this.state.ended || this.state.status === 'Stopping') return
      try {
        const record: unknown = JSON.parse(line)
        if (!object(record) || typeof record.type !== 'string') throw new Error('Expected an RPC record')
        if (record.type === 'response' && record.id === 'commands') clearTimeout(startup)
        this.receive(record)
      } catch (error) {
        this.error('Invalid pi RPC output. ' + String(error))
        this.terminate()
      }
    }
    child.stdout.setEncoding('utf8').on('data', (text: string) => {
      const lines = (pending + text).split('\n')
      pending = lines.pop() ?? ''
      for (const line of lines) if (line.trim()) receive(line)
    })
    child.stdout.once('end', () => {
      if (pending.trim()) receive(pending)
      connectionLost()
    })
    child.once('spawn', () => {
      if (this.stopped) this.terminate()
      else this.send({ id: 'commands', type: 'get_commands' })
    })
    child.once('close', (code, signal) => {
      // The group can outlive pi, so termination owns finalization until its deadline.
      if (this.state.status === 'Stopping') return
      if (child.pid && (!this.finishing || code !== 0)) {
        this.error(`pi stopped (${signal ?? `exit code ${code}`})`)
      }
      if (child.pid && process.platform !== 'win32') {
        try {
          process.kill(-child.pid, 0)
          this.terminate()
          return
        } catch (error) {
          if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) this.error(String(error))
        }
      }
      this.finish()
    })
    this.changed()
  }

  private receive(record: Record<string, unknown>) {
    if (record.type === 'response') {
      if (record.id !== 'commands' && record.id !== 'pipe') return
      if (record.success === false) {
        this.error(String(record.error ?? 'pi rejected the request'))
        this.close()
      } else if (record.success !== true) throw new Error('Missing response success')
      else if (record.id === 'commands' && !this.prompted) {
        const commands = object(record.data) ? record.data.commands : undefined
        if (!Array.isArray(commands)) throw new Error('Missing command list')
        if (!commands.some(c => object(c) && c.name === 'pipe' && c.source === 'extension')) {
          this.error('pi has no /pipe extension command. Install pi-pipeliner.')
          this.close()
        } else {
          this.prompted = true
          this.send({ id: 'pipe', type: 'prompt', message: '/pipe ' + this.state.args })
        }
      } else if (record.id === 'pipe' && this.prompted) {
        this.close()
      }
      return
    }
    if (record.type === 'extension_error') this.error(String(record.error))
    if (record.type !== 'extension_ui_request') return
    if (record.method === 'notify') {
      if (typeof record.message !== 'string') throw new Error('Missing notification text')
      if (record.notifyType === 'error') {
        const refusal = `Pipelines run only in trusted projects. To trust ${this.state.directory}, start pi there, run /trust and restart pi.`
        if (!this.approved && !this.pipelineStarted && this.prompted && record.message === refusal) this.rejected = true
        else this.error(record.message)
      } else if (record.notifyType === 'warning') this.keep('Warning: ' + record.message)
      else this.state.info = record.message
    } else if (record.method === 'setWidget') {
      if (typeof record.widgetKey !== 'string') throw new Error('Missing widget key')
      if (record.widgetKey === 'pipeline-running' && record.widgetLines !== undefined) this.pipelineStarted = true
      if (record.widgetLines === undefined) delete this.state.widgets[record.widgetKey]
      else if (Array.isArray(record.widgetLines) && record.widgetLines.every(l => typeof l === 'string')) {
        this.state.widgets[record.widgetKey] = record.widgetLines
      } else throw new Error('Invalid widget lines')
    } else if (['select', 'confirm', 'input', 'editor'].includes(String(record.method))) {
      if (typeof record.id !== 'string' || typeof record.title !== 'string') throw new Error('Invalid dialog')
      if (record.method === 'select' && (!Array.isArray(record.options) || !record.options.every(o => typeof o === 'string'))) throw new Error('Invalid options')
      if (record.method === 'confirm' && typeof record.message !== 'string') throw new Error('Invalid confirmation')
      if (record.placeholder !== undefined && typeof record.placeholder !== 'string') throw new Error('Invalid placeholder')
      if (record.prefill !== undefined && typeof record.prefill !== 'string') throw new Error('Invalid prefill')
      const dialog = record as unknown as Dialog
      this.questions.push(dialog)
      this.state.dialog = this.questions[0] ?? null
      if (typeof dialog.timeout === 'number' && Number.isFinite(dialog.timeout) && dialog.timeout > 0) {
        this.later(() => { this.removeDialog(dialog); this.changed() }, dialog.timeout)
      }
    }
    this.changed()
  }

  private removeDialog(dialog: Dialog) {
    this.questions = this.questions.filter(q => q !== dialog)
    this.state.dialog = this.questions[0] ?? null
  }

  answer(reply: Reply) {
    const question = this.state.dialog
    if (this.state.status !== 'Running' || !question || reply.id !== question.id) return false
    let answer: object
    if ('cancelled' in reply && reply.cancelled === true) answer = { cancelled: true }
    else if (question.method === 'confirm' && 'confirmed' in reply && typeof reply.confirmed === 'boolean') answer = { confirmed: reply.confirmed }
    else if (question.method !== 'confirm' && 'value' in reply && typeof reply.value === 'string'
      && (question.method !== 'select' || question.options.includes(reply.value))) answer = { value: reply.value }
    else return false
    this.removeDialog(question)
    this.send({ type: 'extension_ui_response', id: reply.id, ...answer })
    this.changed()
    return true
  }

  decide(approve: boolean) {
    if (this.state.status !== 'Awaiting approval') return false
    if (!approve) { this.stop(); return true }
    try {
      if (realpathSync(this.state.directory) !== this.state.directory) throw new Error('Changed folder')
    } catch {
      this.rejected = false
      this.error('The project folder changed. Run the command again in the correct folder.')
      this.finish()
      return true
    }
    this.approved = true
    this.rejected = false
    this.prompted = false
    this.finishing = false
    this.state.status = 'Running'
    this.state.messages = []
    this.state.info = ''
    this.launch()
    return true
  }

  stop() {
    if (this.state.ended || this.stopped) return false
    this.stopped = true
    if (this.state.status === 'Awaiting approval' || !this.began) this.finish()
    else this.terminate()
    return true
  }

  private close() {
    if (this.finishing || this.state.status === 'Stopping') return
    this.finishing = true
    this.state.status = 'Finishing'
    this.state.dialog = null
    this.child?.stdin.end()
    this.later(() => this.terminate(), this.options.shutdownTimeout ?? 5000)
    this.changed()
  }

  private signal(signal: NodeJS.Signals) {
    if (!this.child?.pid) return
    try { process.kill(-this.child.pid, signal) }
    catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) this.error(String(error))
    }
  }

  private terminate() {
    if (this.state.ended || this.state.status === 'Stopping') return
    this.state.status = 'Stopping'
    this.state.dialog = null
    this.clearTimers()
    if (!this.child?.pid) { this.finish(); return }
    if (process.platform === 'win32') {
      execFile(...taskkill(this.child.pid), { windowsHide: true, timeout: 5000 }, error => {
        if (error && this.child?.exitCode === null) { this.error(error.message); this.child.kill() }
        this.finish()
      })
    } else {
      this.signal('SIGTERM')
      this.later(() => {
        this.signal('SIGKILL')
        this.child?.stdout.destroy()
        this.child?.stderr.destroy()
        this.finish()
      }, this.options.killTimeout ?? 3000)
    }
    this.changed()
  }

  private finish() {
    if (this.state.ended) return
    this.clearTimers()
    this.keep()
    this.state.widgets = {}
    this.state.dialog = null
    this.questions = []
    if (this.rejected && !this.failed && !this.stopped && !this.approved) {
      this.state.status = 'Awaiting approval'
    } else {
      this.state.status = this.stopped ? 'Stopped' : this.failed ? 'Failed' : 'Completed'
      if (this.stopped) this.keep('Stopped')
      this.state.ended = Date.now()
      this.resolve(structuredClone(this.state))
    }
    this.changed()
  }
}
