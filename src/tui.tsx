import { Plugin } from '@opencode/plugin/tui'
import { createEffect, createSignal, For, onCleanup, Show } from 'solid-js'
import type { TextareaRenderable } from '@opentui/core'
import { Pipeliner } from './rpc.ts'
import { elapsed, type RunState } from './types.ts'

export default Plugin.define({
  id: 'pi-pipeliner',
  setup(ctx) {
    const rpc = ctx.client.rpc(Pipeliner)
    const error = (reason: unknown) => ctx.ui.toast.show({ message: String(reason), variant: 'error' })

    function Runs(props: { sessionID: string }) {
      const [runs, setRuns] = createSignal<RunState[]>([])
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
          const result = await rpc.list({ sessionID }, options()) as { runs: RunState[] }
          if (disposed || sessionID !== props.sessionID) return
          setRuns(result.runs)
          setIssue('')
        } catch (reason) {
          if (!disposed && sessionID === props.sessionID) setIssue(String(reason))
        }
      }
      createEffect(() => { props.sessionID; setRuns([]); void refresh() })
      const unsubscribe = rpc.events.on('updated', event => {
        if ((event.data as { sessionID: string }).sessionID === props.sessionID) void refresh()
      })
      const timer = setInterval(() => { if (runs().length || issue()) void refresh() }, 1000)
      onCleanup(() => { disposed = true; clearInterval(timer); unsubscribe() })

      async function stop(run: RunState) {
        await rpc.stop({ sessionID: props.sessionID, runID: run.id }, options()).catch(error)
        await refresh()
      }

      function edit(run: RunState) {
        const dialog = run.dialog
        if (dialog?.method !== 'editor') return
        const sessionID = props.sessionID
        const requestOptions = options()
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
          enabled: () => runs().length > 0,
          run: async () => {
            const runID = await ctx.ui.dialog.select({
              title: 'Pipelines',
              options: runs().map(run => ({ title: `${run.name}: ${run.status}`, value: run.id })),
            })
            const run = runs().find(r => r.id === runID)
            if (!run) return
            const action = await ctx.ui.dialog.select({
              title: run.name,
              options: [
                ...(!run.ended ? [{ title: 'Stop', value: 'stop' }] : []),
                ...(run.dialog?.method === 'editor' ? [{ title: 'Answer', value: 'answer' }] : []),
                ...(run.ended && run.deliveryError ? [{ title: 'Retry report delivery', value: 'retry' }] : []),
              ],
            })
            if (action === 'stop') await stop(run)
            if (action === 'answer') edit(run)
            if (action === 'retry') await rpc.retry({ sessionID: props.sessionID, runID: run.id }, options()).catch(error)
          },
        }],
      }))

      return <box flexDirection="column">
        <Show when={issue()}><text>{issue()}</text></Show>
        <For each={runs()}>{run => <box flexDirection="column" paddingBottom={1}>
          <text>{run.name} · {run.status} · {elapsed(run.started, run.ended)}</text>
          <Show when={run.messages.length}><text>{run.messages.join('\n\n')}</text></Show>
          <Show when={run.info}><text>{run.info}</text></Show>
          <For each={Object.values(run.widgets)}>{lines => <text>{lines.join('\n')}</text>}</For>
          <Show when={run.questionError}><text>{run.questionError}</text></Show>
          <Show when={run.deliveryError}><text>{run.deliveryError}</text></Show>
          <box flexDirection="row" gap={2}>
            <Show when={!run.ended}><text onMouseDown={() => { void stop(run) }}>[Stop]</text></Show>
            <Show when={run.dialog?.method === 'editor'}><text onMouseDown={() => edit(run)}>[Answer]</text></Show>
            <Show when={run.ended && run.deliveryError}>
              <text onMouseDown={() => { void rpc.retry({ sessionID: props.sessionID, runID: run.id }, options()).catch(error) }}>[Retry report]</text>
            </Show>
            <text>Command palette: Manage pipelines</text>
          </box>
        </box>}</For>
      </box>
    }

    ctx.ui.slot({ append: 'session.composer.top', render: props => <Runs sessionID={props.sessionID} /> })
  },
})
