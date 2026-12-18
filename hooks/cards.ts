// The list's entries as Markdown, for prismantis to draw as cards in the
// person's theme, the way it draws the rest of the screen.

import type { ListedDelete } from '../types'
import { truncate } from './ask'

// Text in a table cell, read as it is: no emphasis, links or columns of its own.
export function escapeCell(text: string): string {
  return text.replace(/\s*\r?\n\s*/g, ' ').replace(/[\\`*_[\]<>|~#]/g, '\\$&')
}

// A command as code in a cell: fenced past any backticks it holds, its pipes
// escaped for the table (GFM reads `\|` as `|` inside code in a cell).
export function codeCell(text: string): string {
  const flat = text.replace(/\s*\r?\n\s*/g, ' ').replace(/\|/g, '\\|')
  const longest = Math.max(0, ...(flat.match(/`+/g) ?? []).map(run => run.length))
  const fence = '`'.repeat(longest + 1)
  const pad = longest > 0 || flat.startsWith('`') || flat.endsWith('`') ? ' ' : ''
  return `${fence}${pad}${flat}${pad}${fence}`
}

export function headingMarkdown(waiting: number): string {
  return `**${waiting} waiting to delete** · Claude keeps working`
}

// One card: the path as its title, then what it is, why Claude wants it gone,
// any warning or note, and the command it came from with the time.
export function cardMarkdown(entry: ListedDelete, time: string): string {
  const title = `${entry.danger === null ? '•' : '⚠'} ${escapeCell(entry.shown)}`
  const rows = [
    escapeCell(entry.info),
    ...(entry.why === undefined || entry.why.trim() === '' ? [] : [`**Why:** ${escapeCell(truncate(entry.why.trim(), 200))}`]),
    ...(entry.danger === null ? [] : [`**Risky:** ${escapeCell(entry.danger)}`]),
    ...(entry.note === undefined ? [] : [`**Note:** ${escapeCell(entry.note)}`]),
    `${escapeCell(time)} · ${codeCell(truncate(entry.command, 120))}`,
  ]
  return [`| ${title} |`, '|:--|', ...rows.map(row => `| ${row} |`)].join('\n')
}
