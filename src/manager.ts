import type { Plugin } from '@opencode/plugin'
import { Run } from './run.ts'
import { reportText, type Report, type RunState } from './types.ts'

type Context = Plugin.Context
type Entry = {
  sessionID: string
  run: Run
  form?: { id: string; question: string }
  questionTask?: Promise<void>
  saved?: boolean
  releasing?: boolean
  task: Promise<void>
}
type SavedReport = Report & { sessionID: string }
type Owner = Pick<RunState, 'id' | 'name' | 'started' | 'status' | 'ended'> & { sessionID: string; directory: string }
const prefix = 'report/'
const ownerKey = (sessionID: string, runID = '') => 'active/' + sessionID + '/' + runID

export class Manager {
  private entries = new Map<string, Entry>()
  private closed = false
  private polling?: Promise<void>
  private timer: ReturnType<typeof setInterval>
  private lastCheckpoint = 0
  private lastRecovery = 0
  private dirty = new Set<string>()
  private savedReports = new Map<string, SavedReport>()
  private stored = Promise.resolve()
  private ctx: Context
  private notify: (sessionID: string) => void

  constructor(ctx: Context, notify: (sessionID: string) => void) {
    this.ctx = ctx
    this.notify = notify
    this.timer = setInterval(() => { void this.tick().catch(console.error) }, 350)
  }

  async recover() {
    await this.store(async () => {
      this.lastRecovery = Date.now()
      const reports = await this.scan<SavedReport>(prefix)
      const ids = new Set(reports.map(report => report.id))
      for (const [id, report] of this.savedReports) {
        if (ids.has(id)) continue
        this.savedReports.delete(id)
        this.notify(report.sessionID)
      }
      for (const report of reports) this.remember(report)
      for (const owner of await this.scan<Owner>('active/')) {
        if (owner.directory !== this.ctx.location.directory || this.entries.has(owner.id)) continue
        await this.ctx.storage.remove(ownerKey(owner.sessionID, owner.id))
        this.dirty.add(owner.sessionID)
      }
    })
    for (const entry of this.entries.values()) {
      if (entry.run.state.reportError) await this.retry(entry.sessionID, entry.run.state.id).catch(console.error)
    }
  }

  async start(sessionID: string, args: string) {
    if (this.closed) throw new Error('Pi Pipeliner is unloading')
    const session = await this.ctx.session.get({ sessionID })
    if (this.ctx.location.workspaceID) throw new Error('Pi Pipeliner requires a local project directory.')
    if (this.closed) throw new Error('Pi Pipeliner is unloading')
    const run = new Run(args, session.location.directory, () => this.notify(sessionID))
    const entry: Entry = { sessionID, run, task: Promise.resolve() }
    entry.task = run.done.then(async state => {
      this.dirty.add(sessionID)
      await this.syncQuestion(entry)
      const text = reportText(state)
      if (text) {
        const pending = { sessionID, id: 'msg_pipe_' + state.id.replaceAll('-', ''), text: `Report of /pipe ${state.args}:\n${text}` }
        try {
          await this.save(pending)
        } catch (error) {
          run.state.reportError = 'Could not save report: ' + String(error)
          this.notify(sessionID)
          return
        }
      }
      entry.saved = true
      this.release(entry)
    }).catch(error => {
      run.state.reportError = String(error)
      this.notify(sessionID)
    })
    await this.store(async () => {
      if (this.closed) throw new Error('Pi Pipeliner is unloading')
      await this.ctx.storage.set(ownerKey(sessionID, run.state.id), this.owner(entry))
      if (this.closed) {
        await this.ctx.storage.remove(ownerKey(sessionID, run.state.id))
        throw new Error('Pi Pipeliner is unloading')
      }
      this.entries.set(run.state.id, entry)
      this.dirty.add(sessionID)
      run.start()
    })
    return run.state.id
  }

  list(sessionID: string): RunState[] {
    return [...this.entries.values()].filter(e => e.sessionID === sessionID).map(e => structuredClone(e.run.state))
  }

  reports(sessionID: string): Report[] {
    return [...this.savedReports.values()].filter(report => report.sessionID === sessionID)
      .map(({ id, text }) => ({ id, text }))
  }

  owners(sessionID: string) {
    return this.store(async () => [...new Set((await this.scan<Owner>(ownerKey(sessionID))).map(owner => owner.directory))])
  }

  dismiss(sessionID: string, reportID: string) {
    return this.store(async () => {
      const report = await this.ctx.storage.get(prefix + reportID) as SavedReport | undefined
      if (report?.sessionID !== sessionID) return false
      await this.ctx.storage.remove(prefix + reportID)
      this.savedReports.delete(reportID)
      this.notify(sessionID)
      return true
    })
  }

  get(sessionID: string, runID: string) {
    const entry = this.entries.get(runID)
    return entry?.sessionID === sessionID ? entry.run : undefined
  }

  async retry(sessionID: string, runID: string) {
    const run = this.get(sessionID, runID)
    if (!run?.state.ended || !run.state.reportError) return false
    const pending = {
      sessionID, id: 'msg_pipe_' + runID.replaceAll('-', ''),
      text: `Report of /pipe ${run.state.args}:\n${reportText(run.state)}`,
    }
    await this.save(pending)
    return true
  }

  private store<T>(action: () => Promise<T>): Promise<T> {
    const task = this.stored.then(action)
    this.stored = task.then(() => {}, () => {})
    return task
  }

  private async scan<T>(prefix: string): Promise<T[]> {
    const values: T[] = []
    let after: string | undefined
    do {
      const page = await this.ctx.storage.scan({ prefix, after, limit: 100 })
      for (const entry of page.entries) values.push(entry.value as unknown as T)
      after = page.next
    } while (after)
    return values
  }

  private owner(entry: Entry): Owner {
    const { id, name, started, status, ended } = entry.run.state
    return { id, name, started, status, ended, sessionID: entry.sessionID, directory: this.ctx.location.directory }
  }

  private save(report: SavedReport) {
    return this.store(async () => {
      await this.ctx.storage.set(prefix + report.id, report)
      this.remember(report)
    })
  }

  private remember(report: SavedReport) {
    const previous = this.savedReports.get(report.id)
    this.savedReports.set(report.id, report)
    const entry = [...this.entries.values()].find(entry =>
      entry.sessionID === report.sessionID && 'msg_pipe_' + entry.run.state.id.replaceAll('-', '') === report.id)
    if (entry) {
      entry.saved = true
      delete entry.run.state.reportError
      this.release(entry)
    }
    if (previous?.text !== report.text || previous?.sessionID !== report.sessionID) this.notify(report.sessionID)
  }

  private async cancelForm(entry: Entry) {
    const form = entry.form
    if (!form) return
    await this.ctx.session.form.cancel({
      sessionID: entry.sessionID, formID: form.id, message: 'Pipeline question ended.',
    }).catch(error => {
      if (typeof error !== 'object' || error === null || !('id' in error) || error.id !== form.id
        || !('_tag' in error) || !['Form.AlreadySettledError', 'Form.NotFoundError'].includes(String(error._tag))) throw error
    })
    if (entry.form === form) entry.form = undefined
  }

  private release(entry: Entry) {
    if (!entry.run.state.ended || !entry.saved || entry.form || entry.questionTask || entry.releasing) return
    entry.releasing = true
    void this.store(async () => {
      await this.ctx.storage.remove(ownerKey(entry.sessionID, entry.run.state.id))
      this.entries.delete(entry.run.state.id)
      this.notify(entry.sessionID)
    }).catch(error => {
      entry.releasing = false
      console.error(error)
    })
  }

  private syncQuestion(entry: Entry) {
    if (entry.questionTask) return entry.questionTask
    const task = this.questions(entry).then(() => {
      if (entry.run.state.questionError) {
        delete entry.run.state.questionError
        this.notify(entry.sessionID)
      }
    }).catch(error => {
      entry.run.state.questionError = 'Question failed: ' + String(error)
      this.notify(entry.sessionID)
    }).finally(() => {
      entry.questionTask = undefined
      this.release(entry)
    })
    entry.questionTask = task
    return task
  }

  private async questions(entry: Entry): Promise<void> {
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
    const detail = await this.ctx.session.form.get({ sessionID, formID: form.id }).catch(error => {
      if (typeof error !== 'object' || error === null || !('id' in error) || error.id !== form.id
        || !('_tag' in error) || error._tag !== 'Form.NotFoundError') throw error
      return undefined
    })
    if (!detail) {
      if (entry.form === form) entry.form = undefined
      return this.questions(entry)
    }
    if (entry.form !== form || detail.state.status === 'pending') return
    entry.form = undefined
    if (trust) run.decide(detail.state.status === 'answered' && detail.state.answer.value === 'trust')
    else if (detail.state.status === 'cancelled') run.answer({ id: key, cancelled: true })
    else if (dialog!.method === 'confirm') run.answer({ id: key, confirmed: detail.state.answer.confirmed === true })
    else run.answer({ id: key, value: String(detail.state.answer.value ?? '') })
  }

  private tick() {
    if (this.polling) return this.polling
    if (this.closed) return Promise.resolve()
    const task = (async () => {
      await Promise.all([...this.entries.values()].map(entry => this.syncQuestion(entry)))
      await this.checkpoint()
      if (Date.now() - this.lastRecovery >= 30000) await this.recover()
    })()
    this.polling = task
    void task.finally(() => { this.polling = undefined }).catch(() => {})
    return task
  }

  private async checkpoint() {
    const sessions = new Set(this.dirty)
    this.dirty.clear()
    if (Date.now() - this.lastCheckpoint >= 30000) {
      this.lastCheckpoint = Date.now()
      for (const entry of this.entries.values()) if (!entry.run.state.ended) sessions.add(entry.sessionID)
    }
    for (const sessionID of sessions) {
      try {
        const session = await this.ctx.session.get({ sessionID })
        const active = await this.store(async () => {
          for (const entry of this.entries.values()) {
            if (entry.sessionID === sessionID) await this.ctx.storage.set(ownerKey(sessionID, entry.run.state.id), this.owner(entry))
          }
          return (await this.scan<Owner>(ownerKey(sessionID))).filter(owner => !owner.ended).map(owner => ({
            id: owner.id, name: owner.name, started: owner.started, status: owner.status,
          }))
        })
        await this.ctx.session.update({
          sessionID,
          metadata: { ...session.metadata, 'pi-pipeliner': { active, updated: Date.now() } },
        })
      } catch (error) {
        this.dirty.add(sessionID)
        console.error(error)
      }
    }
  }

  async close() {
    this.closed = true
    clearInterval(this.timer)
    const entries = [...this.entries.values()]
    for (const entry of entries) entry.run.stop()
    await Promise.all(entries.map(e => e.task))
    await this.polling?.catch(console.error)
    await Promise.all(entries.map(e => this.syncQuestion(e)))
    await this.checkpoint()
    await this.stored
  }
}
