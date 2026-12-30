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
  function visit(value: any) {
    if (!value || typeof value !== 'object') return
    if (value.type === 'button') buttons.push(value.args[0])
    for (const child of Object.values(value)) visit(child)
  }
  visit(tree)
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
  const replies: any[] = []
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
      For: () => null, Show: () => null,
    },
    './rpc.ts': { Pipeliner: {} }, './types.ts': { elapsed: () => '' },
  }, { h, setInterval: () => 0, clearInterval() {} }).setup
  setup({
    client: { rpc: () => ({
      list: async () => ({ runs: [state('one')] }),
      answer: async (input: unknown) => {
        replies.push(input)
        if (rejected) return { accepted: false }
        if (!failed) { failed = true; throw new Error('offline') }
        return { accepted: true }
      },
      events: { on: () => () => {} },
    }) },
    data: { session: { get: () => ({ location: { directory: '/project' } }) } },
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
