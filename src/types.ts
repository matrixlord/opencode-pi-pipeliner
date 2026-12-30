export type Dialog = {
  id: string
  title: string
  timeout?: number
} & (
  | { method: 'confirm'; message: string }
  | { method: 'select'; options: string[] }
  | { method: 'input'; placeholder?: string }
  | { method: 'editor'; prefill?: string }
)

export type Answer = { cancelled: true } | { value: string } | { confirmed: boolean }
export type Reply = { id: string } & Answer
export type Status = 'Running' | 'Finishing' | 'Stopping' | 'Awaiting approval' | 'Completed' | 'Failed' | 'Stopped'
export type RunState = {
  id: string
  name: string
  args: string
  directory: string
  status: Status
  started: number
  ended: number | null
  messages: string[]
  info: string
  widgets: Record<string, string[]>
  dialog: Dialog | null
  questionError?: string
  reportError?: string
}

export type Report = { id: string; text: string }
export type OwnedRun = RunState & { ownerDirectory: string }

export function pipelineName(args: string) {
  const name = args.trim().replace(/^--debug(?:\s+|$)/, '').split(/\s/)[0]
  if (!name) throw new Error('Usage: /pipe [--debug] <pipeline-name> [text]')
  return name
}

export function reportText(state: RunState) {
  return state.messages.join('\n\n')
}

export function elapsed(started: number, ended: number | null) {
  const seconds = Math.max(0, Math.floor(((ended ?? Date.now()) - started) / 1000))
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map(n => String(n).padStart(2, '0')).join(':')
}
