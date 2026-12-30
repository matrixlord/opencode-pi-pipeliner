import { Rpc } from '@opencode/plugin/rpc'

const session = { type: 'string' } as const
const input = (properties: Record<string, object>, required = Object.keys(properties)) => ({
  type: 'object' as const, properties, required, additionalProperties: false,
})
const result = { type: 'object' } as const

export const Pipeliner = Rpc.define({
  id: 'pi-pipeliner',
  methods: {
    list: { input: input({ sessionID: session }), output: result },
    dismiss: { input: input({ sessionID: session, reportID: session }), output: result },
    stop: { input: input({ sessionID: session, runID: session }), output: result },
    answer: {
      input: input({
        sessionID: session, runID: session, id: session,
        value: session, confirmed: { type: 'boolean' }, cancelled: { type: 'boolean' },
      }, ['sessionID', 'runID', 'id']),
      output: result,
    },
    retry: { input: input({ sessionID: session, runID: session }), output: result },
  },
  events: {
    updated: { schema: input({ sessionID: session }) },
  },
})
