import type { GuardTarget, PendingAsk } from '../types'

export const ALLOW = 'Allow'
export const DENY = 'Deny'
// The chip on the dialog; with the question text it tells delete-guard's asks apart.
export const HEADER = 'Delete?'

// The most targets the ask describes one by one; the rest are counted.
export const MAX_SHOWN = 12

export function truncate(text: string, length: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length <= length ? flat : `${flat.slice(0, length - 1)}…`
}

export function questionFor(ask: Pick<PendingAsk, 'targets' | 'hidden' | 'isOpaque' | 'isDangerous'>): string {
  const count = ask.targets.length + ask.hidden
  if (count === 0) return 'Allow this command to delete files it does not name?'
  const names = ask.targets.slice(0, 3).map(t => t.shown).join(', ')
  const more = count > 3 ? ` and ${count - 3} more` : ''
  const lead = ask.isDangerous ? 'Allow deleting (RISKY)' : 'Allow deleting'
  return truncate(`${lead} ${names}${more}?`, 160).replace(/…$/, '…?')
}

export function previewOf(ask: PendingAsk): string {
  const width = Math.min(40, Math.max(8, ...ask.targets.map(t => t.shown.length)))
  const lines = [`$ ${truncate(ask.command, 300)}`, '']
  for (const t of ask.targets) {
    const mark = t.danger === null ? '•' : '✖'
    const flag = t.danger === null ? '' : `  ← ${t.danger}`
    lines.push(`${mark} ${truncate(t.shown, 40).padEnd(width)}  ${t.info}${flag}`)
  }
  if (ask.hidden > 0) lines.push(`+ ${ask.hidden} more`)
  if (ask.isOpaque) lines.push('… plus paths the command reads from input or a script')
  return lines.join('\n')
}

export function summaryOf(ask: Pick<PendingAsk, 'targets' | 'hidden' | 'kinds'>): string {
  const count = ask.targets.length + ask.hidden
  const what = count === 0 ? 'unnamed paths' : count === 1 ? (ask.targets[0]?.shown ?? '1 item') : `${count} items`
  return `${ask.kinds.join(', ')}: ${what}`
}

const DESTRUCTIVE = /(^|[_-])(delete|remove|trash|purge|destroy|drop|rmdir|rm|erase|wipe|unlink)([_-]|$)/i

// An MCP tool whose own name (after `mcp__<server>__`) says it deletes.
export function isDestructiveMcp(tool: string): boolean {
  if (!tool.startsWith('mcp__')) return false
  const name = tool.split('__').slice(2).join('__')
  return DESTRUCTIVE.test(name)
}

export function logLine(entry: { at: number; decision: string; summary: string; command: string }): string {
  const at = new Date(entry.at)
  const time = `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`
  return `${time}  ${entry.decision.padEnd(10)}  ${truncate(entry.summary, 60)}  — ${truncate(entry.command, 70)}`
}
