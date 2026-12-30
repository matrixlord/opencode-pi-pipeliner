import plugin from '@opencode/plugin'
import ui from '@opencode/ui'
import type { OwnedRun, Report, RunState } from '../src/types'

type Snapshot = { runs: RunState[]; reports: Report[]; owners?: string[] }

export default plugin.defineWindow(ctx => {
  const Server = ctx.GetService('Server')
  const Sessions = ctx.GetService('Sessions')
  const changed = ctx.CreateSignal()
  let runs: OwnedRun[] = []
  let reports: Report[] = []
  let issue = ''
  let activeKey = ''
  let refreshing = false
  let requested = false
  const editors = new Map<string, Map<string, Editor>>()
  const editorKey = (run: RunState) => run.id + ':' + run.dialog?.id

  function target() {
    const session = Sessions.Routed()
    return session ? {
      sessionID: session.id,
      options: { server: session.serverId, directory: session.directory },
      key: session.serverId + ':' + session.id,
    } : undefined
  }

  async function refresh() {
    requested = true
    const key = target()?.key ?? ''
    if (activeKey !== key) { runs = []; reports = []; issue = ''; activeKey = key; changed.Fire() }
    if (refreshing) return
    refreshing = true
    try {
      while (requested) {
        requested = false
        await refreshOnce()
      }
    } finally { refreshing = false }
  }

  async function refreshOnce() {
    const current = target()
    if (!current) return
    const response = await Server.RpcAsync<{ output: Snapshot }>('pi-pipeliner', 'list', { sessionID: current.sessionID }, current.options)
    if (target()?.key !== current.key) return
    if (response.ok && response.json) {
      const directories = [...new Set([current.options.directory, ...(response.json.output.owners ?? [])])]
      const snapshots = await Promise.all(directories.map(async directory => ({
        directory,
        response: directory === current.options.directory ? response
          : await Server.RpcAsync<{ output: Snapshot }>('pi-pipeliner', 'list', { sessionID: current.sessionID }, { ...current.options, directory }),
      })))
      if (target()?.key !== current.key) return
      runs = snapshots.flatMap(({ directory, response }) => response.ok && response.json
        ? response.json.output.runs.map(run => ({ ...run, ownerDirectory: directory })) : [])
      reports = [...new Map(snapshots.flatMap(({ response }) => response.ok && response.json
        ? (response.json.output.reports ?? []).map(report => [report.id, report] as const) : [])).values()]
      issue = snapshots.filter(({ response }) => !response.ok)
        .map(({ directory, response }) => directory + ': ' + (response.error ?? 'Cannot reach Pi Pipeliner')).join('\n')
      const drafts = editors.get(current.key) ?? new Map<string, Editor>()
      editors.set(current.key, drafts)
      const pending = new Set(runs.filter(run => run.dialog?.method === 'editor').map(editorKey))
      if (!issue) for (const id of drafts.keys()) if (!pending.has(id)) drafts.delete(id)
      for (const run of runs) {
        if (run.dialog?.method !== 'editor' || drafts.has(editorKey(run))) continue
        const editor = ctx.CreateEditor()
        editor.SetText(run.dialog.prefill ?? '')
        drafts.set(editorKey(run), editor)
      }
    } else issue = response.error ?? 'Cannot reach Pi Pipeliner'
    changed.Fire()
  }

  async function act(item: { id: string; ownerDirectory?: string }, method: string, extra: object = {}) {
    const current = target()
    if (!current) return
    const response = await Server.RpcAsync('pi-pipeliner', method, {
      sessionID: current.sessionID, [method === 'dismiss' ? 'reportID' : 'runID']: item.id, ...extra,
    }, { ...current.options, directory: item.ownerDirectory ?? current.options.directory })
    if (target()?.key !== current.key) return
    if (!response.ok) { issue = response.error ?? 'Pipeline action failed'; changed.Fire() }
    else await refresh()
  }

  Sessions.RoutedChanged.Connect(() => { void refresh() })
  Server.Connected.Connect(() => { void refresh() })
  Server.OnEvent<{ sessionID: string }>('rpc.pi-pipeliner.updated').Connect(event => {
    if (target()?.sessionID === event.data.sessionID) void refresh()
  })
  task.spawn(async () => {
    await refresh()
    while (!task.signal.aborted) {
      await task.wait(1)
      if (runs.length || reports.length || issue) await refresh()
    }
  })

  ctx.AddSlot({
    id: 'runs', at: 'composer.before',
    render: (view, props) => {
      if (!props.sessionId || props.sessionId !== target()?.sessionID) return null
      const drafts = editors.get(activeKey)
      const version = `${activeKey}:${changed.Version()}:${[...(drafts?.values() ?? [])].map(e => e.Version()).join(':')}`
      return view.Memo('runs', version, () => {
        if (!runs.length && !reports.length && !issue) return null
        return ui.col({ w: 'full', gap: 8, pad: 10, maxH: 320, scrollY: true }, [
          ...(issue ? [ui.text(issue, { color: 'status-danger' })] : []),
          ...runs.map(run => {
            const seconds = Math.max(0, Math.floor(((run.ended ?? Date.now()) - run.started) / 1000))
            const editor = run.dialog ? drafts?.get(editorKey(run)) : undefined
            return ui.col({ key: run.id, w: 'full', gap: 6 }, [
              ui.text(`${run.name} · ${run.status} · ${Math.floor(seconds / 60)}m ${seconds % 60}s`, { weight: 'semibold' }),
              ui.text('/pipe ' + run.args, { selectable: true }),
              ...[...run.messages, run.info, ...Object.values(run.widgets).map(lines => lines.join('\n'))]
                .filter(Boolean).map(text => ui.text(text, { selectable: true })),
              ...(run.questionError ? [ui.text(run.questionError, { color: 'status-danger' })] : []),
              ...(run.reportError ? [ui.text(run.reportError, { color: 'status-danger' })] : []),
              ...(editor && run.dialog ? [
                ui.text(run.dialog.title),
                ui.field({ editor, multiline: true, minH: 90, w: 'full' }),
                ui.row({ gap: 8 }, [
                  ui.button({ text: 'Submit', onPress: view.Handler(() => act(run, 'answer', { id: run.dialog!.id, value: editor.Text() })) }),
                  ui.button({ text: 'Cancel', onPress: view.Handler(() => act(run, 'answer', { id: run.dialog!.id, cancelled: true })) }),
                ]),
              ] : []),
              ...(!run.ended ? [ui.button({ text: 'Stop', onPress: view.Handler(() => act(run, 'stop')) })] : []),
              ...(run.ended && run.reportError ? [ui.button({ text: 'Retry saving report', onPress: view.Handler(() => act(run, 'retry')) })] : []),
            ])
          }),
          ...reports.map(report => ui.col({ key: report.id, w: 'full', gap: 6 }, [
            ui.text(report.text, { selectable: true }),
            ui.button({ text: 'Dismiss report', onPress: view.Handler(() => act(report, 'dismiss')) }),
          ])),
        ])
      })
    },
  })
})
