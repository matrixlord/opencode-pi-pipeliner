import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, delimiter } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import type { Plugin } from '@opencode/plugin'
import { Manager } from '../src/manager.ts'

async function until(check: () => boolean) {
  for (let i = 0; i < 200; i++) {
    if (check()) return
    await delay(25)
  }
  assert.fail('Timed out')
}

function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'opencode-pipe-manager-'))
  const previous = { ...process.env }
  const windows = process.platform === 'win32'
  writeFileSync(join(directory, windows ? 'pi.cmd' : 'pi'), windows
    ? '@echo off\r\n"%NODE%" "%FAKE%" %*\r\n'
    : '#!/bin/sh\nexec "$NODE" "$FAKE" "$@"\n', { mode: 0o700 })
  Object.assign(process.env, {
    PATH: directory + delimiter + process.env.PATH, NODE: process.execPath,
    FAKE: fileURLToPath(new URL('fake-pi.ts', import.meta.url)), TEST_MODE: 'dialogs',
  })
  const stored = new Map<string, any>()
  const forms = new Map<string, any>()
  const messages = new Map<string, any>()
  let metadata: any = { other: 'preserved' }
  let nextForm = 0
  const ctx = {
    location: { directory },
    storage: {
      async get(key: string) { return stored.get(key) },
      async set(key: string, value: any) { stored.set(key, structuredClone(value)) },
      async remove(key: string) { stored.delete(key) },
      async scan({ prefix, after = '', limit }: any) {
        const keys = [...stored.keys()].filter(key => key.startsWith(prefix) && key > after).sort()
        return { entries: keys.slice(0, limit).map(key => ({ key, value: stored.get(key) })), next: keys.length > limit ? keys[limit - 1] : undefined }
      },
    },
    session: {
      async get() { return { location: { directory }, metadata } },
      async update(input: any) { metadata = input.metadata },
      async prompt(input: any) { messages.set(input.id, input) },
      form: {
        async create() {
          const form = { id: String(++nextForm), state: { status: 'pending' } }
          forms.set(form.id, form)
          return form
        },
        async get({ formID }: any) {
          if (!forms.has(formID)) throw { _tag: 'Form.NotFoundError', id: formID }
          return forms.get(formID)
        },
        async cancel({ formID }: any) { forms.delete(formID) },
      },
    },
  }
  const manager = new Manager(ctx as unknown as Plugin.Context, () => {})
  t.after(async () => {
    await manager.close()
    process.env = previous
    rmSync(directory, { recursive: true, force: true })
    assert.equal(messages.size, 0, 'Reports must never enter the OpenCode conversation')
  })
  const tick = () => (manager as unknown as { tick(): Promise<void> }).tick()
  return { manager, ctx, stored, forms, messages, tick, metadata: () => metadata }
}

test('completed runs clear active metadata without removing unrelated metadata', async t => {
  const f = fixture(t)
  const id = await f.manager.start('A', 'demo')
  await until(() => f.manager.get('A', id)?.state.dialog !== null)
  await f.tick()
  assert.equal(f.metadata()['pi-pipeliner'].active.length, 1)
  f.manager.get('A', id)!.stop()
  await until(() => f.manager.list('A').length === 0)
  await f.tick()
  assert.deepEqual(f.metadata()['pi-pipeliner'].active, [])
  assert.equal(f.metadata().other, 'preserved')
})

test('a failed recovered report retries without reloading the plugin', async t => {
  const f = fixture(t)
  const report = { sessionID: 'A', id: 'msg_pipe_recovered', text: 'Report of /pipe demo:\nCompleted' }
  f.stored.set('report/' + report.id, report)
  const scan = f.ctx.storage.scan
  let attempts = 0
  f.ctx.storage.scan = async input => {
    if (++attempts === 1) throw new Error('storage unavailable')
    return scan(input)
  }
  await assert.rejects(f.manager.recover(), /storage unavailable/)
  assert.equal(f.stored.size, 1)
  const now = Date.now()
  t.mock.method(Date, 'now', () => now + 31000)
  await f.tick()
  assert.deepEqual(f.manager.reports('A'), [{ id: report.id, text: report.text }])
  assert.equal(f.stored.size, 1)
})

test('failed form cancellation remains retryable after saving the report', async t => {
  const f = fixture(t)
  const id = await f.manager.start('A', 'demo')
  await until(() => f.forms.size === 1)
  const cancel = f.ctx.session.form.cancel
  let attempts = 0
  f.ctx.session.form.cancel = async input => {
    if (++attempts === 1) throw new Error('cancel unavailable')
    return cancel(input)
  }
  f.manager.get('A', id)!.stop()
  await until(() => f.manager.reports('A').length === 1)
  await f.tick()
  assert.equal(f.forms.size, 0)
  assert.ok(attempts >= 2)
  assert.equal(f.manager.list('A').length, 0)
})

test('successful question recovery clears its error', async t => {
  const f = fixture(t)
  const create = f.ctx.session.form.create
  let attempts = 0
  f.ctx.session.form.create = async () => {
    if (++attempts === 1) throw new Error('form unavailable')
    return create()
  }
  const id = await f.manager.start('A', 'demo')
  await until(() => f.forms.size === 1)
  assert.equal(f.manager.get('A', id)!.state.reportError, undefined)
  assert.equal((f.manager.get('A', id)!.state as any).questionError, undefined)
})

test('reports survive reloads, remain session-isolated, and failed dismissal can retry', async t => {
  const f = fixture(t)
  const report = { sessionID: 'A', id: 'msg_pipe_retry', text: 'Report of /pipe demo:\nCompleted' }
  f.stored.set('report/' + report.id, report)
  await f.manager.recover()
  await f.manager.recover()
  assert.equal(f.manager.reports('A').length, 1)
  assert.deepEqual(f.manager.reports('B'), [])
  assert.equal(await f.manager.dismiss('B', report.id), false)
  const reloaded = new Manager(f.ctx as unknown as Plugin.Context, () => {})
  t.after(() => reloaded.close())
  await reloaded.recover()
  assert.deepEqual(reloaded.reports('A'), [{ id: report.id, text: report.text }])
  const remove = f.ctx.storage.remove
  let attempts = 0
  f.ctx.storage.remove = async key => {
    if (++attempts === 1) throw new Error('storage unavailable')
    return remove(key)
  }
  await assert.rejects(f.manager.dismiss('A', report.id), /storage unavailable/)
  assert.equal(f.manager.reports('A').length, 1)
  assert.equal(await f.manager.dismiss('A', report.id), true)
  await f.manager.recover()
  assert.deepEqual(f.manager.reports('A'), [])
  assert.equal(f.stored.size, 0)
  await reloaded.recover()
  assert.deepEqual(reloaded.reports('A'), [], 'Another location must discard dismissed reports')
})

test('automatic report recovery also clears the finished run and its error', async t => {
  const f = fixture(t)
  process.env.TEST_MODE = 'ok'
  const set = f.ctx.storage.set
  let unavailable = true
  f.ctx.storage.set = async (key, value) => {
    if (unavailable && key.startsWith('report/')) throw new Error('storage unavailable')
    return set(key, value)
  }
  const id = await f.manager.start('A', 'demo')
  await until(() => !!f.manager.get('A', id)?.state.reportError)
  assert.equal(f.manager.list('B').length, 0)
  assert.equal(await f.manager.retry('B', id), false)
  unavailable = false
  const now = Date.now()
  t.mock.method(Date, 'now', () => now + 31000)
  await f.tick()
  assert.equal(f.manager.reports('A').length, 1)
  assert.equal(f.manager.list('A').length, 0)
  assert.equal(f.stored.size, 1)
})

test('paginated recovery preserves reports on scan failure and cannot undo concurrent dismissal', async t => {
  const f = fixture(t)
  for (let i = 0; i < 101; i++) {
    const report = { sessionID: 'A', id: 'report-' + i, text: 'Report ' + i }
    f.stored.set('report/' + report.id, report)
  }
  await f.manager.recover()
  assert.equal(f.manager.reports('A').length, 101)
  const scan = f.ctx.storage.scan
  f.ctx.storage.scan = async input => {
    if (input.after) throw new Error('second page unavailable')
    return scan(input)
  }
  await assert.rejects(f.manager.recover(), /second page unavailable/)
  assert.equal(f.manager.reports('A').length, 101)
  f.ctx.storage.scan = scan
  await Promise.all([f.manager.recover(), f.manager.dismiss('A', 'report-0')])
  await f.manager.recover()
  assert.equal(f.manager.reports('A').length, 100)
  assert.ok(f.manager.reports('A').every(report => report.id !== 'report-0'))
})

test('owner registration failure prevents starting an untracked run', async t => {
  const f = fixture(t)
  f.ctx.storage.set = async () => { throw new Error('owner storage unavailable') }
  await assert.rejects(f.manager.start('A', 'demo'), /owner storage unavailable/)
  assert.deepEqual(f.manager.list('A'), [])
  assert.deepEqual(await f.manager.owners('A'), [])
  assert.equal(f.forms.size, 0)
})

test('owner removal retries and recovery removes only orphaned owners in this location', async t => {
  const f = fixture(t)
  process.env.TEST_MODE = 'ok'
  const remove = f.ctx.storage.remove
  let failed = false
  f.ctx.storage.remove = async key => {
    if (!failed && key.startsWith('active/')) { failed = true; throw new Error('owner removal unavailable') }
    return remove(key)
  }
  await f.manager.start('A', 'demo')
  assert.deepEqual(await f.manager.owners('A'), [f.ctx.location.directory])
  await until(() => f.manager.list('A').length === 0)
  assert.equal(failed, true)
  assert.deepEqual(await f.manager.owners('A'), [])
  f.stored.set('active/A/orphan', { id: 'orphan', sessionID: 'A', directory: f.ctx.location.directory })
  f.stored.set('active/A/elsewhere', { id: 'elsewhere', sessionID: 'A', directory: '/another-project' })
  await f.manager.recover()
  assert.deepEqual(await f.manager.owners('A'), ['/another-project'])
  assert.equal(f.manager.reports('A').length, 1)
})

test('a form created during completion is canceled and a failed cancellation retries', async t => {
  let entered = false
  let resume!: () => void
  const gate = new Promise<void>(resolve => { resume = resolve })
  t.after(() => resume())
  const f = fixture(t)
  const create = f.ctx.session.form.create
  f.ctx.session.form.create = async () => {
    entered = true
    await gate
    return create()
  }
  const cancel = f.ctx.session.form.cancel
  let attempts = 0
  f.ctx.session.form.cancel = async input => {
    if (++attempts === 1) throw new Error('cancel unavailable')
    return cancel(input)
  }
  const id = await f.manager.start('A', 'demo')
  await until(() => entered)
  const run = f.manager.get('A', id)!
  run.stop()
  await run.done
  resume()
  await until(() => f.manager.reports('A').length === 1)
  await f.tick()
  assert.equal(f.forms.size, 0)
  assert.ok(attempts >= 2)
  assert.equal(f.manager.list('A').length, 0)
})

test('a native form removed by a session move is recreated for the pending question', async t => {
  const f = fixture(t)
  const id = await f.manager.start('A', 'demo')
  await until(() => f.forms.size === 1)
  const previous = [...f.forms.keys()][0]
  f.forms.clear()
  await f.tick()
  assert.equal(f.forms.size, 1)
  assert.notEqual([...f.forms.keys()][0], previous)
  assert.equal(f.manager.get('A', id)!.state.dialog?.id, 'select')
  assert.equal(f.manager.get('A', id)!.state.questionError, undefined)
})

for (const _tag of ['Form.AlreadySettledError', 'Form.NotFoundError']) {
  test(_tag + ' does not block the next question or retain a finished run', async t => {
    const f = fixture(t)
    const id = await f.manager.start('A', 'demo')
    await until(() => f.forms.size === 1)
    f.ctx.session.form.cancel = async ({ formID }) => {
      f.forms.delete(formID)
      throw { _tag, id: formID, message: 'Form no longer pending' }
    }
    assert.equal(f.manager.get('A', id)!.answer({ id: 'select', value: 'A' }), true)
    await f.tick()
    assert.equal(f.forms.size, 1, 'The next question must replace the settled form')
    assert.equal(f.manager.list('A')[0]!.questionError, undefined)
    f.manager.get('A', id)!.stop()
    await until(() => f.manager.reports('A').length === 1)
    await f.tick()
    assert.equal(f.forms.size, 0)
    assert.equal(f.manager.list('A').length, 0)
  })
}
