import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, delimiter } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { OpenCode } from '@opencode/client'
import { Pipeliner } from '../src/rpc.ts'

const binary = process.env.OPENCODE_BIN

test('installed OpenCode loads the package, launches without a model, and wakes chat with its report', {
  skip: !binary, timeout: 90000,
}, async t => {
  const directory = mkdtempSync(join(tmpdir(), 'opencode-pipeliner-live-'))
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
      `data: ${JSON.stringify({ id: 'test', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: 'Pipeline report received.' }, finish_reason: null }] })}`,
      `data: ${JSON.stringify({ id: 'test', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}`,
      'data: [DONE]', '',
    ].join('\n\n'))
  })
  model.listen(0, '127.0.0.1')
  await once(model, 'listening')
  const address = model.address()
  assert.ok(address && typeof address !== 'string')
  const root = fileURLToPath(new URL('../', import.meta.url))
  writeFileSync(join(directory, 'pi'), '#!/bin/sh\nexec "$NODE" "$FAKE" "$@"\n', { mode: 0o700 })
  const config = {
    plugins: [root],
    model: 'test/model',
    providers: { test: {
      env: ['TEST_MODEL_KEY'],
      package: '@opencode/ai/providers/openai-compatible',
      settings: { baseURL: `http://127.0.0.1:${address.port}/v1` },
      models: { model: { name: 'Test' } },
    } },
  }
  writeFileSync(join(project, 'opencode.json'), JSON.stringify(config))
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
  let logs = ''
  child.stdout.on('data', data => { logs += data })
  child.stderr.on('data', data => { logs += data })
  t.after(async () => {
    child.kill('SIGTERM')
    await Promise.race([once(child, 'close'), delay(5000).then(() => { child.kill('SIGKILL') })])
    model.closeAllConnections()
    model.close()
    rmSync(directory, { recursive: true, force: true })
  })
  async function until<T>(read: () => Promise<T>, check: (value: T) => unknown) {
    for (let i = 0; i < 400; i++) {
      const value = await read()
      if (check(value)) return value
      await delay(50)
    }
    assert.fail('Timed out. ' + logs)
  }
  await until(async () => logs, s => /http:\/\/127\.0\.0\.1:\d+/.test(s))
  const baseUrl = logs.match(/http:\/\/127\.0\.0\.1:\d+/)![0]
  const headers = { Authorization: 'Basic ' + Buffer.from('opencode:integration-test').toString('base64') }
  const client = OpenCode.make({ baseUrl, headers })
  const location = { directory: project }
  const commands = await until(() => client.command.list({ location }), result => result.data.some(c => c.name === 'pipe'))
  assert.ok(commands.data.some(c => c.name === 'pipe'), JSON.stringify({
    plugins: await client.plugin.list({ location }), config: await client.config.get({ location }),
  }) + '\n' + logs)
  const session = await client.session.create({ location, title: 'Pipeline integration' })
  const rpc = client.rpc(Pipeliner)
  const runs = async () => (await rpc.list({ sessionID: session.id }, { location }) as { runs: Array<{ id: string; dialog: { id: string; method: string } | null }> }).runs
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

  const answers: Record<string, string | boolean>[] = [{ value: 'B' }, { confirmed: true }, { value: 'text' }]
  for (const answer of answers) {
    const forms = await until(() => client.session.form.list({ sessionID: session.id }), forms => forms.length > 0)
    await client.session.form.reply({ sessionID: session.id, formID: forms[0]!.id, answer })
    const formID = forms[0]!.id
    await until(() => client.session.form.list({ sessionID: session.id }), forms => !forms.some(f => f.id === formID))
  }
  await until(runs, runs => runs[0]?.dialog?.method === 'editor')
  assert.equal(requests.length, 0)
  await rpc.answer({ sessionID: session.id, runID: active[0]!.id, id: 'editor', value: '  edited\ntext\n' }, { location })
  await until(runs, runs => runs.length === 0)
  await until(async () => requests, requests => requests.some(body => body.includes('Report of /pipe demo')))
  await client.experimental.session.wait({ sessionID: session.id })
  const messages = await client.session.context({ sessionID: session.id })
  assert.match(JSON.stringify(messages), /Pipeline report received/)
  assert.match(JSON.stringify(messages), /edited/)
})
