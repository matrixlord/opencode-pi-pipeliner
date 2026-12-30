import { win32 } from 'node:path'

export function piCommand(approved: boolean, platform = process.platform): [string, string[]] {
  const args = ['--mode', 'rpc', ...(approved ? ['--approve'] : [])]
  if (platform !== 'win32') return ['pi', args]
  return [win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe'),
    ['/d', '/s', '/c', 'pi ' + args.join(' ')]]
}

export function taskkill(pid: number): [string, string[]] {
  return [win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe'),
    ['/PID', String(pid), '/T', '/F']]
}
