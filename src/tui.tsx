import { Plugin } from '@opencode/plugin/tui'
import { createEffect, createSignal, For, onCleanup, Show } from 'solid-js'
import type { TextareaRenderable } from '@opentui/core'
import { Pipeliner } from './rpc.ts'
import { elapsed, type OwnedRun, type Report, type RunState } from './types.ts'

type Snapshot = { runs: RunState[]; reports: Report[]; owners?: string[] }

export default Plugin.define({
  id: 'pi-pipeliner',
  setup(ctx) {
    const rpc = ctx.client.rpc(Pipeliner)
    const error = (reason: unknown) => ctx.ui.toast.show({ message: String(reason), variant: 'error' })

    function Runs(props: { sessionID: string }) {
      const [runs, setRuns] = createSignal<OwnedRun[]>([])
      const [reports, setReports] = createSignal<Report[]>([])
      const [issue, setIssue] = createSignal('')
      let disposed = false
      let refreshing = false
      let requested = false
      const options = () => ({ location: ctx.data.session.get(props.sessionID)?.location ?? ctx.location ?? ctx.data.location.default() })
      async function refresh() {
        requested = true
        if (refreshing) return
        refreshing = true
        try {
          while (requested && !disposed) {
            requested = false
            await refreshOnce()
          }
        } finally { refreshing = false }
      }
      async function refreshOnce() {
        const sessionID = props.sessionID
        try {
          const current = options()
          const result = await rpc.list({ sessionID }, current) as Snapshot
          const directories = [...new Set([current.location.directory, ...(result.owners ?? [])])]
          const failures: string[] = []
          const snapshots = await Promise.all(directories.map(async directory => {
            try {
              const output = directory === current.location.directory ? result
                : await rpc.list({ sessionID }, { location: { directory } }) as Snapshot
              return { directory, output }
            } catch (reason) { failures.push(directory + ': ' + String(reason)); return undefined }
          }))
          if (disposed || sessionID !== props.sessionID) return
          setRuns(snapshots.flatMap(snapshot => snapshot
            ? snapshot.output.runs.map(run => ({ ...run, ownerDirectory: snapshot.directory })) : []))
          setReports([...new Map(snapshots.flatMap(snapshot => snapshot
            ? (snapshot.output.reports ?? []).map(report => [report.id, report] as const) : [])).values()])
          setIssue(failures.join('\n'))
        } catch (reason) {
          if (!disposed && sessionID === props.sessionID) setIssue(String(reason))
        }
      }
      createEffect(() => { props.sessionID; setRuns([]); setReports([]); void refresh() })
      const unsubscribe = rpc.events.on('updated', event => {
        if ((event.data as { sessionID: string }).sessionID === props.sessionID) void refresh()
      })
      const timer = setInterval(() => { if (runs().length || reports().length || issue()) void refresh() }, 1000)
      onCleanup(() => { disposed = true; clearInterval(timer); unsubscribe() })

      const ownerOptions = (run: OwnedRun) => ({ location: { directory: run.ownerDirectory } })

      async function stop(run: OwnedRun) {
        await rpc.stop({ sessionID: props.sessionID, runID: run.id }, ownerOptions(run)).catch(error)
        await refresh()
      }

      async function dismiss(report: Report) {
        await rpc.dismiss({ sessionID: props.sessionID, reportID: report.id }, options()).catch(error)
        await refresh()
      }

      function viewReport(report: Report) {
        ctx.ui.dialog.show(() => {
          ctx.keymap.layer(() => ({
            mode: 'modal', commands: [{ bind: 'escape', run: () => ctx.ui.dialog.clear() }],
          }))
          return <box flexDirection="column" padding={1} gap={1}>
            <scrollbox height={20} focused><text>{report.text}</text></scrollbox>
            <text>Esc: Close</text>
          </box>
        })
        ctx.ui.dialog.set({ size: 'large' })
      }

      function edit(run: OwnedRun) {
        const dialog = run.dialog
        if (dialog?.method !== 'editor') return
        const sessionID = props.sessionID
        const requestOptions = ownerOptions(run)
        let field: TextareaRenderable | undefined
        let submitted = false
        let sending = false
        const send = async (value?: string) => {
          if (submitted || sending) return
          sending = true
          try {
            const result = await rpc.answer({
              sessionID, runID: run.id, id: dialog.id,
              ...(value === undefined ? { cancelled: true } : { value }),
            }, requestOptions) as { accepted: boolean }
            if (submitted) return
            if (!result.accepted) throw new Error('This pipeline question is no longer available.')
            submitted = true
            ctx.ui.dialog.clear()
            await refresh()
          } catch (reason) { error(reason) }
          finally { sending = false }
        }
        ctx.ui.dialog.show(() => {
          ctx.keymap.layer(() => ({
            mode: 'modal',
            commands: [
              { bind: 'ctrl+s', run: () => { void send(field?.plainText ?? '') } },
              { bind: 'escape', run: () => { ctx.ui.dialog.clear() } },
            ],
          }))
          return <box flexDirection="column" padding={1} gap={1}>
            <text>{dialog.title}</text>
            <textarea ref={value => { field = value }} initialValue={dialog.prefill ?? ''} focused height={10} />
            <text>Ctrl+S: Submit · Esc: Cancel</text>
          </box>
        }, () => {
          if (submitted) return
          submitted = true
          void rpc.answer({ sessionID, runID: run.id, id: dialog.id, cancelled: true }, requestOptions).catch(error)
        })
        ctx.ui.dialog.set({ size: 'large' })
      }

      ctx.keymap.layer(() => ({
        commands: [{
          id: 'pi-pipeliner.manage', title: 'Manage pipelines', group: 'Pipeliner', palette: true,
          enabled: () => runs().length > 0 || reports().length > 0,
          run: async () => {
            const runID = await ctx.ui.dialog.select({
              title: 'Pipelines',
              options: [
                ...runs().map(run => ({ title: `${run.name}: ${run.status}`, value: run.id })),
                ...reports().map(report => ({ title: report.text.split('\n')[0]!, value: report.id })),
              ],
            })
            const report = reports().find(report => report.id === runID)
            if (report) {
              const action = await ctx.ui.dialog.select({
                title: report.text.split('\n')[0]!,
                options: [{ title: 'View report', value: 'view' }, { title: 'Dismiss report', value: 'dismiss' }],
              })
              if (action === 'view') viewReport(report)
              if (action === 'dismiss') await dismiss(report)
              return
            }
            const run = runs().find(r => r.id === runID)
            if (!run) return
            const action = await ctx.ui.dialog.select({
              title: run.name,
              options: [
                ...(!run.ended ? [{ title: 'Stop', value: 'stop' }] : []),
                ...(run.dialog?.method === 'editor' ? [{ title: 'Answer', value: 'answer' }] : []),
                ...(run.ended && run.reportError ? [{ title: 'Retry saving report', value: 'retry' }] : []),
              ],
            })
            if (action === 'stop') await stop(run)
            if (action === 'answer') edit(run)
            if (action === 'retry') await rpc.retry({ sessionID: props.sessionID, runID: run.id }, ownerOptions(run)).catch(error)
          },
        }],
      }))

      return <box flexDirection="column">
        <Show when={issue()}><text>{issue()}</text></Show>
        <For each={runs()}>{run => <box flexDirection="column" paddingBottom={1}>
          <text>{run.name} · {run.status} · {elapsed(run.started, run.ended)}</text>
          <text>{'/pipe ' + run.args}</text>
          <Show when={run.messages.length}><text>{run.messages.join('\n\n')}</text></Show>
          <Show when={run.info}><text>{run.info}</text></Show>
          <For each={Object.values(run.widgets)}>{lines => <text>{lines.join('\n')}</text>}</For>
          <Show when={run.questionError}><text>{run.questionError}</text></Show>
          <Show when={run.reportError}><text>{run.reportError}</text></Show>
          <box flexDirection="row" gap={2}>
            <Show when={!run.ended}><text onMouseDown={() => { void stop(run) }}>[Stop]</text></Show>
            <Show when={run.dialog?.method === 'editor'}><text onMouseDown={() => edit(run)}>[Answer]</text></Show>
            <Show when={run.ended && run.reportError}>
              <text onMouseDown={() => { void rpc.retry({ sessionID: props.sessionID, runID: run.id }, ownerOptions(run)).catch(error) }}>[Retry saving report]</text>
            </Show>
            <text>Command palette: Manage pipelines</text>
          </box>
        </box>}</For>
        <Show when={reports().length}><scrollbox maxHeight={12}>
          <For each={reports()}>{report => <box flexDirection="column" paddingBottom={1}>
            <text>{report.text}</text>
            <box flexDirection="row" gap={2}>
              <text onMouseDown={() => viewReport(report)}>[View report]</text>
              <text onMouseDown={() => { void dismiss(report) }}>[Dismiss report]</text>
              <text>Command palette: Manage pipelines</text>
            </box>
          </box>}</For>
        </scrollbox></Show>
      </box>
    }

    ctx.ui.slot({ append: 'session.composer.top', render: props => <Runs sessionID={props.sessionID} /> })
  },
})
