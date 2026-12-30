import { Plugin } from '@opencode/plugin'
import { Manager } from './manager.ts'
import { Pipeliner } from './rpc.ts'
import type { Reply } from './types.ts'

export default Plugin.define({
  id: 'pi-pipeliner',
  async setup(ctx) {
    let emit = (_sessionID: string) => {}
    const manager = new Manager(ctx, sessionID => emit(sessionID))
    const registration = await ctx.rpc.register(Pipeliner, {
      list: async input => {
        const { sessionID } = input as { sessionID: string }
        await manager.recover()
        return { runs: manager.list(sessionID), reports: manager.reports(sessionID), owners: await manager.owners(sessionID) }
      },
      dismiss: async input => {
        const { sessionID, reportID } = input as { sessionID: string; reportID: string }
        return { accepted: await manager.dismiss(sessionID, reportID) }
      },
      stop: async input => {
        const { sessionID, runID } = input as { sessionID: string; runID: string }
        return { accepted: manager.get(sessionID, runID)?.stop() ?? false }
      },
      answer: async input => {
        const { sessionID, runID, ...reply } = input as { sessionID: string; runID: string } & Reply
        return { accepted: manager.get(sessionID, runID)?.answer(reply) ?? false }
      },
      retry: async input => {
        const { sessionID, runID } = input as { sessionID: string; runID: string }
        return { accepted: await manager.retry(sessionID, runID) }
      },
    })
    let dirty = new Set<string>()
    const timer = setInterval(() => {
      const sessions = dirty
      dirty = new Set()
      for (const sessionID of sessions) void registration.events.emit('updated', { sessionID }).catch(console.error)
    }, 250)
    emit = sessionID => { dirty.add(sessionID) }
    await ctx.command.transform(editor => {
      editor.add({
        name: 'pipe', description: 'Run a Pipeliner pipeline: [--debug] <pipeline-name> [text]',
        execute: async ({ sessionID, prompt }) => { await manager.start(sessionID, prompt.text) },
      })
    })
    void manager.recover().catch(console.error)
    return async () => {
      clearInterval(timer)
      await manager.close()
    }
  },
})
