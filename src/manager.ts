import type { Plugin } from '@opencode/plugin'
import { Run } from './run.ts'
import { reportText, type RunState } from './types.ts'

type Context = Plugin.Context
type Entry = { sessionID: string; run: Run; form?: { id: string; question: string }; task: Promise<void> }
type Pending = { sessionID: string; id: string; text: string }
const prefix = 'report/'

export class Manager {
  private entries = new Map<string, Entry>()
  private closed = false
  private polling = false
  private timer: ReturnType<typeof setInterval>
  private lastCheckpoint = 0
  private delivery = new Map<string, Promise<void>>()
  private ctx: Context
  private notify: (sessionID: string) => void

  constructor(ctx: Context, notify: (sessionID: string) => void) {
    this.ctx = ctx
    this.notify = notify
    this.timer = setInterval(() => { void this.tick().catch(console.error) }, 350)
  }

  async recover() {
    let after: string | undefined
    do {
      const page = await this.ctx.storage.scan({ prefix, after, limit: 100 })
      for (const entry of page.entries) {
        await this.deliver(entry.value as unknown as Pending).catch(console.error)
      }
      after = page.next
    } while (after)
  }

  async start(sessionID: string, args: string) {
    if (this.closed) throw new Error('Pi Pipeliner is unloading')
    const session = await this.ctx.session.get({ sessionID })
    if (this.ctx.location.workspaceID) throw new Error('Pi Pipeliner requires a local project directory.')
    if (this.closed) throw new Error('Pi Pipeliner is unloading')
    const run = new Run(args, session.location.directory, () => this.notify(sessionID))
    const entry: Entry = { sessionID, run, task: Promise.resolve() }
    this.entries.set(run.state.id, entry)
    entry.task = run.done.then(async state => {
      await this.cancelForm(entry)
      const text = reportText(state)
      if (text) {
        const pending = { sessionID, id: 'msg_pipe_' + state.id.replaceAll('-', ''), text: `Report of /pipe ${state.args}:\n${text}` }
        try {
          await this.ctx.storage.set(prefix + pending.id, pending)
          await this.deliver(pending)
        } catch (error) {
          state.deliveryError = 'Report delivery failed: ' + String(error)
          run.state.deliveryError = state.deliveryError
          this.notify(sessionID)
          return
        }
      }
      this.entries.delete(state.id)
      this.notify(sessionID)
    }).catch(error => {
      run.state.deliveryError = String(error)
      this.notify(sessionID)
    })
    run.start()
    return run.state.id
  }

  list(sessionID: string): RunState[] {
    return [...this.entries.values()].filter(e => e.sessionID === sessionID).map(e => structuredClone(e.run.state))
  }

  get(sessionID: string, runID: string) {
    const entry = this.entries.get(runID)
    return entry?.sessionID === sessionID ? entry.run : undefined
  }

  async retry(sessionID: string, runID: string) {
    const run = this.get(sessionID, runID)
    if (!run?.state.ended || !run.state.deliveryError) return false
    const pending = {
      sessionID, id: 'msg_pipe_' + runID.replaceAll('-', ''),
      text: `Report of /pipe ${run.state.args}:\n${reportText(run.state)}`,
    }
    await this.ctx.storage.set(prefix + pending.id, pending)
    await this.deliver(pending)
    this.entries.delete(runID)
    this.notify(sessionID)
    return true
  }

  private deliver(pending: Pending) {
    const existing = this.delivery.get(pending.id)
    if (existing) return existing
    const task = (async () => {
      await this.ctx.session.synthetic({
        sessionID: pending.sessionID, id: pending.id, text: pending.text, delivery: 'queue',
      })
      await this.ctx.storage.remove(prefix + pending.id)
    })()
    this.delivery.set(pending.id, task)
    void task.finally(() => this.delivery.delete(pending.id)).catch(() => {})
    return task
  }

  private async cancelForm(entry: Entry) {
    const form = entry.form
    entry.form = undefined
    if (form) await this.ctx.session.form.cancel({
      sessionID: entry.sessionID, formID: form.id, message: 'Pipeline question ended.',
    }).catch(() => {})
  }

  private async questions(entry: Entry) {
    const { run, sessionID } = entry
    const state = run.state
    const trust = state.status === 'Awaiting approval'
    const dialog = state.dialog
    const key = trust ? 'trust' : dialog?.method === 'editor' ? undefined : dialog?.id
    if (entry.form && entry.form.question !== key) await this.cancelForm(entry)
    if (!key || this.closed) return
    if (!entry.form) {
      const fields = trust
        ? [{ key: 'value', type: 'string' as const, required: true, custom: false, options: [
          { value: 'trust', label: 'Trust and run' }, { value: 'cancel', label: 'Cancel' },
        ] }]
        : dialog!.method === 'confirm'
          ? [{ key: 'confirmed', type: 'boolean' as const, required: true }]
          : [{
            key: 'value', type: 'string' as const,
            ...(dialog!.method === 'select' ? {
              required: true, custom: false, options: dialog!.options.map(value => ({ value, label: value })),
            } : {}),
            ...(dialog!.method === 'input' ? { placeholder: dialog!.placeholder } : {}),
          }]
      const form = await this.ctx.session.form.create({
        sessionID,
        title: trust
          ? `Trust this project for one run of ${state.name}?\n${state.directory}\npi can load project settings, install packages and run project code. This choice is not saved.`
          : [dialog!.title, dialog!.method === 'confirm' ? dialog!.message : ''].filter(Boolean).join('\n'),
        fields: [fields[0]!],
      })
      entry.form = { id: form.id, question: key }
      if (state.ended || this.closed || (trust ? state.status !== 'Awaiting approval' : state.dialog?.id !== key)) {
        await this.cancelForm(entry)
      }
      return
    }
    const form = entry.form
    const detail = await this.ctx.session.form.get({ sessionID, formID: form.id })
    if (entry.form !== form || detail.state.status === 'pending') return
    entry.form = undefined
    if (trust) run.decide(detail.state.status === 'answered' && detail.state.answer.value === 'trust')
    else if (detail.state.status === 'cancelled') run.answer({ id: key, cancelled: true })
    else if (dialog!.method === 'confirm') run.answer({ id: key, confirmed: detail.state.answer.confirmed === true })
    else run.answer({ id: key, value: String(detail.state.answer.value ?? '') })
  }

  private async tick() {
    if (this.polling || this.closed) return
    this.polling = true
    try {
      await Promise.all([...this.entries.values()].map(entry => this.questions(entry).catch(error => {
        entry.run.state.deliveryError = 'Question failed: ' + String(error)
        this.notify(entry.sessionID)
      })))
      if (Date.now() - this.lastCheckpoint < 30000) return
      this.lastCheckpoint = Date.now()
      // Session metadata updates are durable activity, keeping idle Locations alive during pi work.
      const sessions = new Set([...this.entries.values()].filter(e => !e.run.state.ended).map(e => e.sessionID))
      for (const sessionID of sessions) {
        const session = await this.ctx.session.get({ sessionID })
        const active = this.list(sessionID).filter(s => !s.ended).map(s => ({
          id: s.id, name: s.name, started: s.started, status: s.status,
        }))
        await this.ctx.session.update({
          sessionID,
          metadata: { ...session.metadata, 'pi-pipeliner': { active, updated: Date.now() } },
        })
      }
    } finally { this.polling = false }
  }

  async close() {
    this.closed = true
    clearInterval(this.timer)
    const entries = [...this.entries.values()]
    for (const entry of entries) entry.run.stop()
    await Promise.all(entries.map(e => e.task))
    await Promise.all(entries.map(e => this.cancelForm(e)))
  }
}
