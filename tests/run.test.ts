import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync, readFileSync, renameSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, delimiter } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { spawn, execFileSync } from 'node:child_process'
import { Run } from '../src/run.ts'
import { piCommand, taskkill } from '../src/platform.ts'
import type { RunState } from '../src/types.ts'

export function fixture(t: TestContext, mode: string) {
  const directory = mkdtempSync(join(tmpdir(), 'opencode-pipe-'))
  const fake = fileURLToPath(new URL('fake-pi.ts', import.meta.url))
  const windows = process.platform === 'win32'
  writeFileSync(join(directory, windows ? 'pi.cmd' : 'pi'), windows
    ? '@echo off\r\n"%NODE%" "%FAKE%" %*\r\n'
    : '#!/bin/sh\nexec "$NODE" "$FAKE" "$@"\n', { mode: 0o700 })
  const env = {
    PATH: directory + delimiter + process.env.PATH, NODE: process.execPath, FAKE: fake,
    TEST_MODE: mode, TEST_PID: join(directory, 'pid'), TEST_REQUEST: join(directory, 'request'),
  }
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  return { directory, env }
}

function run(t: TestContext, mode: string, args = 'example') {
  const { directory, env } = fixture(t, mode)
  const run = new Run(args, directory, undefined, {
    env, startupTimeout: mode === 'startup-hang' ? 1000 : 30000, shutdownTimeout: 100, killTimeout: 50,
  })
  t.after(async () => { run.stop(); await run.done })
  run.start()
  return run
}

async function until(run: Run, predicate: (state: RunState) => unknown) {
  for (let i = 0; i < 400; i++) {
    if (predicate(run.state)) return run.state
    await delay(10)
  }
  assert.fail('Timed out: ' + JSON.stringify(run.state))
}

test('preserves arguments, Unicode and long reports; coalesces info and retains warnings', async t => {
  const args = '--debug demo "$x"\n' + 'Δ'.repeat(50000)
  const state = await run(t, 'ok', args).done
  assert.equal(state.name, 'demo')
  assert.equal(state.status, 'Completed')
  assert.deepEqual(state.messages, ['Warning: Keep', '/pipe ' + args + '\nα\u2028β\u2029γ'])
})

for (const [mode, pattern] of [
  ['missing', /no \/pipe extension/], ['early', /exit code 7/], ['malformed', /Invalid pi RPC/],
  ['failure', /Parse failed/], ['rpc-error', /Rejected/], ['disconnect', /closed the RPC connection/],
  ['startup-hang', /startup timeout/], ['wrong-project', /trusted projects/],
] as const) {
  test('reports ' + mode, async t => {
    const state = await run(t, mode).done
    assert.equal(state.status, 'Failed')
    assert.match(state.messages.join('\n'), pattern)
  })
}

test('a report survives a hanging shutdown', async t => {
  const state = await run(t, 'hang').done
  assert.equal(state.status, 'Completed')
  assert.deepEqual(state.messages, ['Report'])
})

test('empty reports remain empty', async t => {
  assert.deepEqual((await run(t, 'empty').done).messages, [])
})

test('one-run trust approval preserves arguments; duplicate approval is refused', async t => {
  const item = run(t, 'trust', '--debug demo "text"')
  await until(item, s => s.status === 'Awaiting approval')
  assert.equal(item.decide(true), true)
  assert.equal(item.decide(true), false)
  assert.equal((await item.done).status, 'Completed')
  assert.match(item.state.messages.join('\n'), /\/pipe --debug demo "text"/)
})

test('trust cancellation never retries', async t => {
  const item = run(t, 'trust')
  await until(item, s => s.status === 'Awaiting approval')
  item.decide(false)
  assert.equal((await item.done).status, 'Stopped')
  assert.equal(item.decide(true), false)
})

test('trust is asked only once', async t => {
  const item = run(t, 'denied')
  await until(item, s => s.status === 'Awaiting approval')
  item.decide(true)
  assert.equal((await item.done).status, 'Failed')
  assert.match(item.state.messages.join('\n'), /trusted projects/)
})

test('a moved project cannot be approved', async t => {
  const item = run(t, 'trust')
  await until(item, s => s.status === 'Awaiting approval')
  renameSync(item.state.directory, item.state.directory + '-moved')
  t.after(() => rmSync(item.state.directory + '-moved', { recursive: true, force: true }))
  item.decide(true)
  assert.equal((await item.done).status, 'Failed')
  assert.match(item.state.messages.join('\n'), /folder changed/)
})

test('dialog replies are validated, consumed once and preserve multiline whitespace', async t => {
  const item = run(t, 'dialogs')
  await until(item, s => s.dialog?.id === 'select')
  assert.equal(item.answer({ id: 'select', value: 'C' }), false)
  const replies = [
    { id: 'select', value: 'B' }, { id: 'confirm', confirmed: false },
    { id: 'input', cancelled: true as const }, { id: 'editor', value: '  x\n  y\n' },
  ]
  for (const reply of replies) {
    await until(item, s => s.dialog?.id === reply.id)
    assert.equal(item.answer(reply), true)
    assert.equal(item.answer(reply), false)
  }
  const state = await item.done
  assert.equal(state.status, 'Completed')
  assert.deepEqual(JSON.parse(state.messages[0]!), replies.map(r => ({ type: 'extension_ui_response', ...r })))
})

test('expired questions cannot consume later answers', async t => {
  const item = run(t, 'timeout')
  await until(item, s => s.dialog?.id === 'next')
  assert.equal(item.answer({ id: 'expired', value: 'late' }), false)
  item.answer({ id: 'next', confirmed: true })
  assert.equal((await item.done).status, 'Completed')
})

test('Stop works before pi responds', async t => {
  const item = run(t, 'startup-hang')
  item.stop()
  assert.equal((await item.done).status, 'Stopped')
})

test('Stop kills its process tree without stopping another run', async t => {
  const a = run(t, 'tree')
  const b = run(t, 'hold')
  await Promise.all([until(a, s => s.info === 'Working'), until(b, s => s.info === 'Working')])
  const pid = Number(readFileSync(join(a.state.directory, 'pid'), 'utf8'))
  a.stop()
  assert.equal((await a.done).status, 'Stopped')
  await delay(30)
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
  assert.equal(b.state.status, 'Running')
})

test('headless runner waits, prints the report and needs no OpenCode model', async t => {
  const { directory, env } = fixture(t, 'ok')
  const child = spawn(process.execPath, [fileURLToPath(new URL('../src/cli.ts', import.meta.url)), 'demo', 'hello'], {
    cwd: directory, env: { ...process.env, ...env },
  })
  let output = ''
  child.stdout.on('data', data => { output += data })
  const code = await new Promise(resolve => child.on('close', resolve))
  assert.equal(code, 0)
  assert.match(output, /\/pipe demo hello/)
})

test('Windows uses a fixed command and one process tree', () => {
  assert.deepEqual(piCommand(false, 'win32')[1], ['/d', '/s', '/c', 'pi --mode rpc'])
  assert.deepEqual(piCommand(true, 'win32')[1], ['/d', '/s', '/c', 'pi --mode rpc --approve'])
  assert.deepEqual(taskkill(123)[1], ['/PID', '123', '/T', '/F'])
})

test('npm-installed headless command runs from node_modules', { timeout: 120000 }, t => {
  const { directory, env } = fixture(t, 'ok')
  const root = fileURLToPath(new URL('../', import.meta.url))
  const packed = JSON.parse(execFileSync('npm', ['pack', '--json', '--pack-destination', directory], {
    cwd: root, encoding: 'utf8',
  }))
  execFileSync('npm', ['install', '--prefix', directory, '--ignore-scripts', '--no-audit', '--no-fund',
    join(directory, packed[0].filename)], { encoding: 'utf8' })
  const output = execFileSync('npm', ['exec', '--offline', '--prefix', directory, '--', 'opencode-pipe', 'demo', 'hello'], {
    cwd: directory, env: { ...process.env, ...env }, encoding: 'utf8',
  })
  assert.match(output, /\/pipe demo hello/)
})
