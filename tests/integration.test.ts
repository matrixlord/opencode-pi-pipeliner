import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { spawn, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, delimiter } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { OpenCode, isFormAlreadySettledError } from '@opencode/client'
import { Pipeliner } from '../src/rpc.ts'
import type { OwnedRun, Report, RunState } from '../src/types.ts'

const binary = process.env.OPENCODE_BIN

test('installed package displays reports without model calls or chat context', {
  skip: !binary, timeout: 90000,
}, async t => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'opencode-pipeliner-live-')))
  const project = join(directory, 'project')
  mkdirSync(project)
  let requests: string[] = []
  const model = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    requests.push(body)
    if (!req.url?.endsWith('/chat/completions')) { res.writeHead(404); res.end(); return }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end([
      `data: ${JSON.stringify({ id: 'test', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: 'OK' }, finish_reason: null }] })}`,
      `data: ${JSON.stringify({ id: 'test', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}`,
      'data: [DONE]', '',
    ].join('\n\n'))
  })
  let stop = async () => {}
  t.after(async () => {
    await stop()
    model.closeAllConnections()
    model.close()
    rmSync(directory, { recursive: true, force: true })
  })
  model.listen(0, '127.0.0.1')
  await once(model, 'listening')
  const address = model.address()
  assert.ok(address && typeof address !== 'string')
  const root = fileURLToPath(new URL('../', import.meta.url))
  const packed = JSON.parse(execFileSync('npm', ['pack', '--json', '--pack-destination', directory], {
    cwd: root, encoding: 'utf8',
  }))
  execFileSync('npm', ['install', '--prefix', directory, '--ignore-scripts', '--no-audit', '--no-fund',
    join(directory, packed[0].filename)], { encoding: 'utf8' })
  writeFileSync(join(directory, 'pi'), '#!/bin/sh\nexec "$NODE" "$FAKE" "$@"\n', { mode: 0o700 })
  const config = {
    plugins: [join(directory, 'node_modules', 'opencode-pi-pipeliner')],
    model: 'test/model',
    providers: { test: {
      env: ['TEST_MODEL_KEY'],
      package: '@opencode/ai/providers/openai-compatible',
      settings: { baseURL: `http://127.0.0.1:${address.port}/v1` },
      models: { model: { name: 'Test' } },
    } },
  }
  writeFileSync(join(project, 'opencode.json'), JSON.stringify(config))
  let logs = ''
  function start() {
    logs = ''
    const child = spawn(binary!, ['serve', '--hostname', '127.0.0.1', '--port', '0'], {
      cwd: project,
      env: {
        ...process.env, HOME: directory, XDG_CONFIG_HOME: join(directory, 'config'),
        XDG_DATA_HOME: join(directory, 'data'), XDG_CACHE_HOME: join(directory, 'cache'),
        XDG_STATE_HOME: join(directory, 'state'), OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
        PATH: directory + delimiter + process.env.PATH,
        NODE: process.execPath, FAKE: fileURLToPath(new URL('fake-pi.ts', import.meta.url)),
        TEST_MODE: 'dialogs', TEST_MODEL_KEY: 'test', OPENCODE_PASSWORD: 'integration-test',
      },
    })
    child.stdout.on('data', data => { logs += data })
    child.stderr.on('data', data => { logs += data })
    stop = async () => {
      if (child.exitCode !== null || child.signalCode !== null) return
      const exited = once(child, 'close')
      child.kill('SIGTERM')
      const timer = setTimeout(() => { child.kill('SIGKILL') }, 5000)
      try { await exited } finally { clearTimeout(timer) }
    }
  }
  start()
  async function until<T>(read: () => Promise<T>, check: (value: T) => unknown) {
    let last: T | undefined
    for (let i = 0; i < 400; i++) {
      const value = await read()
      if (check(value)) return value
      last = value
      await delay(50)
    }
    assert.fail('Timed out. Last value: ' + JSON.stringify(last) + '\n' + logs)
  }
  await until(async () => logs, s => /http:\/\/127\.0\.0\.1:\d+/.test(s))
  let baseUrl = logs.match(/http:\/\/127\.0\.0\.1:\d+/)![0]
  const headers = { Authorization: 'Basic ' + Buffer.from('opencode:integration-test').toString('base64') }
  let client = OpenCode.make({ baseUrl, headers })
  let location = { directory: project }
  const commands = await until(() => client.command.list({ location }), result => result.data.some(c => c.name === 'pipe'))
  assert.ok(commands.data.some(c => c.name === 'pipe'), JSON.stringify({
    plugins: await client.plugin.list({ location }), config: await client.config.get({ location }),
  }) + '\n' + logs)
  const session = await client.session.create({ location, title: 'Pipeline integration' })
  let rpc = client.rpc(Pipeliner)
  type Snapshot = { runs: RunState[]; reports: Report[]; owners: string[] }
  const runs = async (): Promise<OwnedRun[]> => {
    const current = await rpc.list({ sessionID: session.id }, { location }) as Snapshot
    const directories = [...new Set([location.directory, ...current.owners])]
    return (await Promise.all(directories.map(async directory => {
      const snapshot = directory === location.directory ? current
        : await rpc.list({ sessionID: session.id }, { location: { directory } }) as Snapshot
      return snapshot.runs.map(run => ({ ...run, ownerDirectory: directory }))
    }))).flat()
  }
  await client.session.command({ sessionID: session.id, name: 'pipe', text: 'demo' })
  const active = await until(runs, runs => runs.length === 1)
  assert.equal(requests.length, 0)
  const raw = await fetch(`${baseUrl}/api/rpc/pi-pipeliner/list`, {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json', 'x-opencode-directory': encodeURIComponent(project) },
    body: JSON.stringify({ input: { sessionID: session.id } }),
  })
  assert.equal(raw.status, 200)
  const rawBody = await raw.json()
  assert.ok(rawBody.output?.runs, JSON.stringify(rawBody))
  const initialForms = await until(() => client.session.form.list({ sessionID: session.id }), forms => forms.length > 0)
  const movedDirectory = join(directory, 'moved')
  mkdirSync(movedDirectory)
  await client.session.move({ sessionID: session.id, directory: movedDirectory })
  await until(() => client.session.get({ sessionID: session.id }), value => value.location.directory === movedDirectory)
  location = { directory: movedDirectory }
  await until(() => client.command.list({ location }), result => result.data.some(command => command.name === 'pipe'))
  await until(() => client.session.form.list({ sessionID: session.id }),
    forms => forms.length === 1 && forms[0]!.id !== initialForms[0]!.id)
  const movedRuns = await runs()
  assert.equal(movedRuns[0]!.ownerDirectory, project)
  const baselineMessages = await client.session.context({ sessionID: session.id })
  assert.ok(baselineMessages.every(message => message.type !== 'user' && message.type !== 'assistant' && message.type !== 'synthetic'))

  const answers: Record<string, string | boolean>[] = [{ value: 'B' }, { confirmed: true }, { value: 'text' }]
  for (const answer of answers) {
    const forms = await until(() => client.session.form.list({ sessionID: session.id }), forms => forms.length > 0)
    await client.session.form.reply({ sessionID: session.id, formID: forms[0]!.id, answer })
    const formID = forms[0]!.id
    await assert.rejects(client.session.form.cancel({ sessionID: session.id, formID }),
      error => isFormAlreadySettledError(error) && error.id === formID)
    await until(() => client.session.form.list({ sessionID: session.id }), forms => !forms.some(f => f.id === formID))
  }
  await until(runs, runs => runs[0]?.dialog?.method === 'editor')
  assert.equal(requests.length, 0)
  await client.session.command({ sessionID: session.id, name: 'pipe', text: 'demo' })
  const concurrent = await until(runs, runs => runs.length === 2)
  const second = concurrent.find(run => run.ownerDirectory === movedDirectory)!
  assert.ok(second)
  assert.equal((await rpc.stop({ sessionID: session.id, runID: active[0]!.id }, { location }) as { accepted: boolean }).accepted, false)
  assert.equal((await rpc.stop({ sessionID: session.id, runID: second.id }, { location }) as { accepted: boolean }).accepted, true)
  await until(runs, runs => runs.length === 1 && runs[0]!.id === active[0]!.id)
  await rpc.dismiss({ sessionID: session.id, reportID: 'msg_pipe_' + second.id.replaceAll('-', '') }, { location })
  await rpc.answer({ sessionID: session.id, runID: active[0]!.id, id: 'editor', value: '  edited\ntext\n' },
    { location: { directory: movedRuns[0]!.ownerDirectory } })
  await until(runs, runs => runs.length === 0)
  await client.experimental.session.wait({ sessionID: session.id })
  assert.equal(requests.length, 0, 'Completing a pipeline must not call the OpenCode model')
  const messages = await client.session.context({ sessionID: session.id })
  assert.deepEqual(messages, baselineMessages, 'Pipeline reports must not enter chat context')
  const { reports } = await rpc.list({ sessionID: session.id }, { location }) as { reports: Array<{ id: string; text: string }> }
  assert.equal(reports.length, 1)
  assert.equal(reports[0]!.id, 'msg_pipe_' + active[0]!.id.replaceAll('-', ''))
  assert.match(reports[0]!.text, /^Report of \/pipe demo:\n/)
  assert.match(reports[0]!.text, /edited/)
  await until(() => client.session.get({ sessionID: session.id }),
    session => (session.metadata?.['pi-pipeliner'] as { active?: unknown[] } | undefined)?.active?.length === 0)
  await stop()
  start()
  await until(async () => logs, s => /http:\/\/127\.0\.0\.1:\d+/.test(s))
  baseUrl = logs.match(/http:\/\/127\.0\.0\.1:\d+/)![0]
  client = OpenCode.make({ baseUrl, headers })
  rpc = client.rpc(Pipeliner)
  await until(() => client.command.list({ location }), result => result.data.some(command => command.name === 'pipe'))
  const recovered = await until(
    async () => await rpc.list({ sessionID: session.id }, { location }) as { reports: typeof reports },
    result => result.reports.length === 1,
  )
  assert.deepEqual(recovered.reports, reports, 'Raw reports must survive a server restart')
  assert.equal(requests.length, 0, 'Recovering reports must not invoke the model')
  assert.deepEqual(await client.session.context({ sessionID: session.id }), baselineMessages)
  const other = await client.session.create({ location, title: 'Other session' })
  assert.deepEqual((await rpc.list({ sessionID: other.id }, { location }) as { reports: unknown[] }).reports, [])
  assert.equal((await rpc.dismiss({ sessionID: other.id, reportID: reports[0]!.id }, { location }) as { accepted: boolean }).accepted, false)
  await client.session.prompt({ sessionID: session.id, text: 'Reply OK.' })
  await client.experimental.session.wait({ sessionID: session.id })
  assert.ok(requests.length > 0, 'The model request counter must observe ordinary prompts')
  assert.ok(requests.every(body => !body.includes('Report of /pipe') && !body.includes('edited')),
    'Reports must not enter subsequent model requests')
  assert.equal((await rpc.dismiss({ sessionID: session.id, reportID: reports[0]!.id }, { location }) as { accepted: boolean }).accepted, true)
  assert.deepEqual((await rpc.list({ sessionID: session.id }, { location }) as { reports: unknown[] }).reports, [])
})
