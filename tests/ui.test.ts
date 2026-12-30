import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'

function load(path: string, modules: Record<string, unknown>, globals: Record<string, unknown> = {}) {
  const { outputText } = ts.transpileModule(readFileSync(new URL(path, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023, jsx: ts.JsxEmit.React, jsxFactory: 'h' },
  })
  const exports: Record<string, any> = {}
  runInNewContext(outputText, { exports, require: (id: string) => {
    assert.ok(id in modules, id)
    return modules[id]
  }, ...globals })
  return exports.default
}

const settle = () => new Promise(resolve => setImmediate(resolve))
const state = (id: string) => ({
  id, name: id, status: 'Running', started: Date.now(), ended: null, messages: [], info: '', widgets: {},
  args: '--debug ' + id + '  example Ω\nsecond line',
  dialog: { id: 'editor', method: 'editor', title: 'Edit', prefill: '  original\n' },
})

test('desktop drafts survive conversation switches and stay isolated by run', async () => {
  let routed = { id: 'A', serverId: 'local', directory: '/project' }
  const runs: Record<string, ReturnType<typeof state>[]> = { A: [state('one'), state('two')], B: [] }
  const editors: Array<{ text: string; SetText(text: string): void; Text(): string; Version(): number }> = []
  let routeChanged!: () => void
  let render!: (view: any, props: any) => any
  const replies: any[] = []
  let delayed: Array<() => void> | undefined
  const signal = { Connect() {}, Fire() {}, Version: () => 0 }
  const ui = new Proxy({}, { get: (_, type) => (...args: any[]) => ({ type, args }) })
  const task = { signal: { aborted: true }, spawn: (fn: () => unknown) => { void fn() } }
  const setup = load('../gui/init.ts', {
    '@opencode/plugin': { default: { defineWindow: (fn: unknown) => fn } },
    '@opencode/ui': { default: ui },
  }, { task })
  setup({
    GetService: (name: string) => name === 'Sessions' ? {
      Routed: () => routed, RoutedChanged: { Connect(fn: () => void) { routeChanged = fn } },
    } : {
      Connected: signal, OnEvent: () => signal,
      async RpcAsync(_port: string, method: string, input: any) {
        if (method === 'list') {
          const response = { ok: true, json: { output: { runs: runs[input.sessionID] } } }
          if (delayed) return new Promise(resolve => delayed!.push(() => resolve(response)))
          return response
        }
        replies.push(input)
        return { ok: true, json: { output: { accepted: true } } }
      },
    },
    CreateSignal: () => signal,
    CreateEditor() {
      const editor = { text: '', SetText(text: string) { this.text = text }, Text() { return this.text }, Version: () => 0 }
      editors.push(editor)
      return editor
    },
    AddSlot(slot: any) { render = slot.render },
  })
  await settle()
  assert.equal(editors.length, 2)
  editors[0]!.SetText('  unsent\nmultiline\n')
  editors[1]!.SetText('separate draft')
  routed = { ...routed, id: 'B' }
  routeChanged()
  await settle()
  routed = { ...routed, id: 'A' }
  routeChanged()
  await settle()
  assert.equal(editors.length, 2)
  const tree = render({ Memo: (_key: string, _version: string, fn: () => unknown) => fn(), Handler: (fn: unknown) => fn }, { sessionId: 'A' })
  const buttons: any[] = []
  const texts: string[] = []
  function visit(value: any) {
    if (!value || typeof value !== 'object') return
    if (value.type === 'button') buttons.push(value.args[0])
    if (value.type === 'text') texts.push(value.args[0])
    for (const child of Object.values(value)) visit(child)
  }
  visit(tree)
  for (const run of runs.A!) assert.ok(texts.includes('/pipe ' + run.args), 'The complete command must remain visible')
  const submit = buttons.filter(button => button.text === 'Submit')
  await submit[0].onPress()
  await submit[1].onPress()
  assert.deepEqual(replies.map(r => [r.sessionID, r.runID, r.value]), [
    ['A', 'one', '  unsent\nmultiline\n'], ['A', 'two', 'separate draft'],
  ])
  runs.A = [state('three')]
  delayed = []
  routeChanged()
  routeChanged()
  await settle()
  delayed[0]!()
  await settle()
  const updated = render({ Memo: (_key: string, _version: string, fn: () => unknown) => fn(), Handler: (fn: unknown) => fn }, { sessionId: 'A' })
  assert.match(JSON.stringify(updated), /three/, 'Progress must render even while another refresh is pending')
})

test('terminal editor submits in modal mode and preserves whitespace', async () => {
  const layers: any[] = []
  const rows: Array<(run: any) => any> = []
  const replies: any[] = []
  const locations: string[] = []
  let slot: any
  let textarea: any
  let node: any
  let failed = false
  let rejected = false
  let onClose: (() => void) | undefined
  let cleared = 0
  const errors: any[] = []
  const h = (type: any, props: any, ...children: any[]): any => {
    props ??= {}
    if (typeof type === 'function') return type({ ...props, children: children[0] })
    if (type === 'textarea') {
      textarea = { plainText: props.initialValue }
      props.ref(textarea)
    }
    return { type, props, children }
  }
  const setup = load('../src/tui.tsx', {
    '@opencode/plugin/tui': { Plugin: { define: (value: unknown) => value } },
    'solid-js': {
      createSignal: (initial: any) => { let value = initial; return [() => value, (next: any) => { value = next }] },
      createEffect: (fn: () => void) => fn(), onCleanup() {},
      For: (props: any) => { rows.push(props.children); return null }, Show: () => null,
    },
    './rpc.ts': { Pipeliner: {} }, './types.ts': { elapsed: () => '' },
  }, { h, setInterval: () => 0, clearInterval() {} }).setup
  setup({
    client: { rpc: () => ({
      list: async (_input: unknown, options: any) => options.location.directory === '/moved'
        ? { runs: [], reports: [], owners: ['/project'] } : { runs: [state('one')], reports: [] },
      answer: async (input: unknown, options: any) => {
        replies.push(input)
        locations.push(options.location.directory)
        if (rejected) return { accepted: false }
        if (!failed) { failed = true; throw new Error('offline') }
        return { accepted: true }
      },
      events: { on: () => () => {} },
    }) },
    data: { session: { get: () => ({ location: { directory: '/moved' } }) } },
    ui: {
      slot(value: any) { slot = value },
      toast: { show: (error: unknown) => errors.push(error) },
      dialog: {
        select: async (options: any) => options.title === 'Pipelines' ? 'one' : 'answer',
        show(fn: () => unknown, close: () => void) { node = fn(); onClose = close },
        set() {}, clear() { cleared++; onClose?.() },
      },
    },
    keymap: { layer(fn: () => unknown) { layers.push(fn()) } },
  })
  slot.render({ sessionID: 'A' })
  await settle()
  const row = rows[0]!({ ...state('one'), ownerDirectory: '/project' })
  assert.ok(row.children.some((node: any) => node?.type === 'text' && node.children[0] === '/pipe ' + state('one').args),
    'The complete command must remain visible')
  await layers.find(layer => layer.commands[0].id === 'pi-pipeliner.manage').commands[0].run()
  assert.ok(node)
  textarea.plainText = '  edited\ntext\n'
  const binding = layers.filter(layer => (layer.mode ?? 'base') === 'modal')
    .flatMap(layer => layer.commands).find(command => command.bind === 'ctrl+s')
  assert.ok(binding, 'Ctrl+S must be reachable while OpenCode is in modal mode')
  await binding.run()
  await settle()
  assert.equal(replies.length, 1)
  assert.match(errors[0].message, /offline/)
  assert.equal(cleared, 0, 'Failed submission must leave the editor open')
  await binding.run()
  await settle()
  assert.equal(replies.length, 2)
  assert.equal(cleared, 1)
  assert.equal(replies[0].value, '  edited\ntext\n')
  assert.equal(replies[1].value, '  edited\ntext\n')
  assert.deepEqual(locations, ['/project', '/project'])
  rejected = true
  await layers.find(layer => layer.commands[0].id === 'pi-pipeliner.manage').commands[0].run()
  const stale = layers.findLast(layer => layer.mode === 'modal')
  await stale.commands.find((command: any) => command.bind === 'ctrl+s').run()
  await settle()
  assert.equal(cleared, 1)
  await stale.commands.find((command: any) => command.bind === 'escape').run()
  await settle()
  assert.equal(cleared, 2, 'Escape must dismiss an editor even when the server rejects its answer')
})

test('desktop routes controls to both run owners after a session moves', async () => {
  const signal = { Connect() {}, Fire() {}, Version: () => 0 }
  const ui = new Proxy({}, { get: (_, type) => (...args: any[]) => ({ type, args }) })
  const actions: any[] = []
  const editors: any[] = []
  let offline = false
  let refresh!: () => void
  let render!: (view: any, props: any) => any
  const setup = load('../gui/init.ts', {
    '@opencode/plugin': { default: { defineWindow: (fn: unknown) => fn } },
    '@opencode/ui': { default: ui },
  }, { task: { signal: { aborted: true }, spawn: (fn: () => unknown) => { void fn() } } })
  setup({
    GetService: (name: string) => name === 'Sessions' ? {
      Routed: () => ({ id: 'A', serverId: 'local', directory: '/moved' }),
      RoutedChanged: { Connect(fn: () => void) { refresh = fn } },
    } : {
      Connected: signal, OnEvent: () => signal,
      async RpcAsync(_port: string, method: string, input: any, options: any) {
        if (offline && options.directory === '/original') return { ok: false, error: 'offline' }
        if (method === 'list') return { ok: true, json: { output: {
          runs: [options.directory === '/original' ? state('/original') : { ...state('/moved'), dialog: null }],
          reports: [], owners: ['/original', '/moved'],
        } } }
        assert.equal(method, 'stop')
        actions.push({ ...input, directory: options.directory })
        return { ok: true, json: { output: { accepted: true } } }
      },
    },
    CreateSignal: () => signal,
    CreateEditor() {
      const editor = { text: '', SetText(text: string) { this.text = text }, Text() { return this.text }, Version: () => 0 }
      editors.push(editor)
      return editor
    },
    AddSlot(slot: any) { render = slot.render },
  })
  await settle()
  const tree = render({ Memo: (_key: string, _version: string, fn: () => unknown) => fn(), Handler: (fn: unknown) => fn }, { sessionId: 'A' })
  const buttons: any[] = []
  function visit(value: any) {
    if (!value || typeof value !== 'object') return
    if (value.type === 'button') buttons.push(value.args[0])
    for (const child of Object.values(value)) visit(child)
  }
  visit(tree)
  const stops = buttons.filter(button => button.text === 'Stop')
  assert.equal(stops.length, 2)
  for (const button of stops) await button.onPress()
  assert.deepEqual(actions, [
    { sessionID: 'A', runID: '/moved', directory: '/moved' },
    { sessionID: 'A', runID: '/original', directory: '/original' },
  ])
  editors[0].SetText('unsent original-owner draft')
  offline = true
  refresh()
  await settle()
  offline = false
  refresh()
  await settle()
  assert.equal(editors.length, 1, 'A temporary owner failure must not discard its editor')
  assert.equal(editors[0].Text(), 'unsent original-owner draft')
})

test('desktop displays complete raw reports, isolates sessions, and dismisses through plugin RPC', async () => {
  let routed = { id: 'A', serverId: 'local', directory: '/project' }
  const report = { id: 'report-one', text: 'Report of /pipe demo:\n' + '  raw output\n'.repeat(100) + 'last line' }
  const reports: Record<string, typeof report[]> = { A: [report], B: [] }
  let routeChanged!: () => void
  let render!: (view: any, props: any) => any
  const actions: any[] = []
  const signal = { Connect() {}, Fire() {}, Version: () => 0 }
  const ui = new Proxy({}, { get: (_, type) => (...args: any[]) => ({ type, args }) })
  const setup = load('../gui/init.ts', {
    '@opencode/plugin': { default: { defineWindow: (fn: unknown) => fn } },
    '@opencode/ui': { default: ui },
  }, { task: { signal: { aborted: true }, spawn: (fn: () => unknown) => { void fn() } } })
  setup({
    GetService: (name: string) => name === 'Sessions' ? {
      Routed: () => routed, RoutedChanged: { Connect(fn: () => void) { routeChanged = fn } },
    } : {
      Connected: signal, OnEvent: () => signal,
      async RpcAsync(_port: string, method: string, input: any) {
        if (method === 'list') return { ok: true, json: { output: { runs: [], reports: reports[input.sessionID] } } }
        assert.equal(method, 'dismiss')
        actions.push(input)
        reports[input.sessionID] = reports[input.sessionID]!.filter(report => report.id !== input.reportID)
        return { ok: true, json: { output: { accepted: true } } }
      },
    },
    CreateSignal: () => signal,
    AddSlot(slot: any) { render = slot.render },
  })
  const view = { Memo: (_key: string, _version: string, fn: () => unknown) => fn(), Handler: (fn: unknown) => fn }
  const nodes = (tree: any, type: string): any[] => {
    if (!tree || typeof tree !== 'object') return []
    return [...(tree.type === type ? [tree] : []), ...Object.values(tree).flatMap(value => nodes(value, type))]
  }
  await settle()
  let tree = render(view, { sessionId: 'A' })
  assert.ok(nodes(tree, 'text').some(node => node.args[0] === report.text))
  assert.ok(nodes(tree, 'col').some(node => node.args[0].scrollY && node.args[0].maxH))
  routed = { ...routed, id: 'B' }
  routeChanged()
  assert.equal(render(view, { sessionId: 'B' }), null)
  await settle()
  assert.equal(render(view, { sessionId: 'B' }), null)
  routed = { ...routed, id: 'A' }
  routeChanged()
  await settle()
  tree = render(view, { sessionId: 'A' })
  await nodes(tree, 'button').find(node => node.args[0].text === 'Dismiss report').args[0].onPress()
  assert.deepEqual(JSON.parse(JSON.stringify(actions)), [{ sessionID: 'A', reportID: report.id }])
  assert.equal(render(view, { sessionId: 'A' }), null)
})

test('terminal reports support keyboard viewing and dismissal without chat actions', async () => {
  const report = { id: 'report-one', text: 'Report of /pipe demo:\n' + '  raw output\n'.repeat(100) + 'last line' }
  let reports = [report]
  let slot: any
  let node: any
  let action = 'view'
  let cleared = 0
  const layers: any[] = []
  const actions: any[] = []
  let poll!: () => void
  let updated!: (event: any) => void
  const h = (type: any, props: any, ...children: any[]): any =>
    typeof type === 'function' ? type({ ...props, children: children[0] }) : { type, props, children }
  const setup = load('../src/tui.tsx', {
    '@opencode/plugin/tui': { Plugin: { define: (value: unknown) => value } },
    'solid-js': {
      createSignal: (initial: any) => { let value = initial; return [() => value, (next: any) => { value = next }] },
      createEffect: (fn: () => void) => fn(), onCleanup() {}, For: () => null, Show: () => null,
    },
    './rpc.ts': { Pipeliner: {} }, './types.ts': { elapsed: () => '' },
  }, { h, setInterval: (fn: () => void) => { poll = fn; return 0 }, clearInterval() {} }).setup
  setup({
    client: { rpc: () => ({
      list: async () => ({ runs: [], reports }),
      dismiss: async (input: any) => {
        actions.push(input)
        reports = reports.filter(report => report.id !== input.reportID)
        return { accepted: true }
      },
      events: { on: (_name: string, fn: (event: any) => void) => { updated = fn; return () => {} } },
    }) },
    data: { session: { get: () => ({ location: { directory: '/project' } }) } },
    ui: {
      slot(value: any) { slot = value },
      toast: { show: (error: unknown) => assert.fail(JSON.stringify(error)) },
      dialog: {
        select: async (options: any) => options.title === 'Pipelines' ? report.id : action,
        show(fn: () => unknown) { node = fn() },
        set() {}, clear() { cleared++ },
      },
    },
    keymap: { layer(fn: () => unknown) { layers.push(fn()) } },
  })
  slot.render({ sessionID: 'A' })
  await settle()
  const manage = layers.find(layer => layer.commands[0].id === 'pi-pipeliner.manage').commands[0]
  assert.equal(manage.enabled(), true)
  await manage.run()
  assert.equal(node.children[0].type, 'scrollbox')
  assert.equal(node.children[0].children[0].children[0], report.text)
  await layers.find(layer => layer.mode === 'modal').commands[0].run()
  assert.equal(cleared, 1)
  reports = []
  poll()
  await settle()
  assert.equal(manage.enabled(), false, 'Polling must recover a missed report dismissal event')
  reports = [report]
  updated({ data: { sessionID: 'A' } })
  await settle()
  assert.equal(manage.enabled(), true)
  action = 'dismiss'
  await manage.run()
  assert.deepEqual(JSON.parse(JSON.stringify(actions)), [{ sessionID: 'A', reportID: report.id }])
  assert.equal(manage.enabled(), false)
})
