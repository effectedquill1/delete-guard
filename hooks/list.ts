// The list beside the chat: which deletes can wait on it for the person,
// and how each path on it is deleted once they say so.

import type { DeleteHow, PathKind } from '../types'
import type { DeleteOp } from './detect'
import type { Resolved } from './targets'

// More paths than this, once wildcards are expanded, go to the dialog instead.
export const MAX_LISTED = 200

// Targets too big to sit on a list a click away: they go to the dialog.
export const TOO_BIG_FOR_LIST = new Set([
  'the whole filesystem',
  'your home folder',
  'the project root',
  'a folder that holds your home',
  'a folder that holds the project',
  'a system folder',
])

// A path the list can hold, before a wildcard in it is expanded.
export type Listable = { absolute: string; isGlob: boolean; how: DeleteHow; danger: string | null }

export function howOf(op: DeleteOp): DeleteHow | null {
  if (op.kind === 'rm') return op.isRecursive ? 'rm -r' : 'rm'
  if (op.kind === 'rmdir' || op.kind === 'unlink') return op.kind
  return null
}

// Every path the command deletes, when each is a local path it can name: a
// plain `rm`, `rmdir` or `unlink`, nothing from input, a variable it can't
// fill in, another machine or a container. Null sends the delete to the dialog.
export function listable(ops: DeleteOp[], byOp: Resolved[][]): Listable[] | null {
  const found: Listable[] = []
  for (const [i, op] of ops.entries()) {
    const how = howOf(op)
    const resolved = byOp[i] ?? []
    if (how === null || op.isOpaque || resolved.length === 0) return null
    for (const target of resolved) {
      if (target.absolute === null) return null
      if (target.danger !== null && TOO_BIG_FOR_LIST.has(target.danger)) return null
      // `[!a]` and `[^a]` are a shell's "not", a backslash an escape: not read here.
      if (target.isGlob && /\[[!^]|\\/.test(target.absolute.slice(target.absolute.lastIndexOf('/') + 1))) return null
      found.push({ absolute: target.absolute, isGlob: target.isGlob, how, danger: target.danger })
    }
  }
  return found
}

// The names a wildcard's last part matches as the shell would: `*` and `?`
// skip names that start with a dot unless the pattern does.
export function matchesGlob(name: string, pattern: RegExp, rawName: string): boolean {
  if (name.startsWith('.') && !rawName.startsWith('.')) return false
  return pattern.test(name)
}

// The command run for one approved path. `--` keeps a name that starts with
// `-` a name.
export function argvFor(how: DeleteHow, path: string): string[] {
  if (how === 'rm -r') return ['rm', '-rf', '--', path]
  if (how === 'rm') return ['rm', '-f', '--', path]
  if (how === 'rmdir') return ['rmdir', '--', path]
  return ['unlink', '--', path]
}

export function kindOf(stat: { kind: string; isLink: boolean }): PathKind {
  if (stat.isLink) return 'link'
  if (stat.kind === 'file' || stat.kind === 'dir') return stat.kind
  return 'other'
}

export function kindWord(kind: PathKind): string {
  return kind === 'dir' ? 'folder' : kind === 'link' ? 'symbolic link' : kind === 'file' ? 'file' : 'special file'
}

function named(shown: string[]): string {
  return shown.slice(0, 5).join(', ') + (shown.length > 5 ? ` and ${shown.length - 5} more` : '')
}

const RERUN = 'The whole command was refused, so nothing else in it ran either: run again whatever else it did, without the deletion, and carry on with the task. '

// What Claude is told when its command is refused and the paths wait on the list.
export function listedReason(shown: string[], kept: string[] = []): string {
  const count = shown.length === 1 ? 'this path' : `these ${shown.length} paths`
  return (
    `delete-guard put ${count} on the user's list of deletions to approve, instead of deleting now: ${named(shown)}. ` +
    RERUN +
    "Don't delete these paths another way, and don't stop to ask about them: the user deletes or keeps them from the list beside the chat. " +
    'If a later step needs them gone first, finish what you can and say so at the end.' +
    (kept.length > 0 ? ` The user already chose to keep ${named(kept)}: leave ${kept.length === 1 ? 'it' : 'them'} as ${kept.length === 1 ? 'it is' : 'they are'}.` : '')
  )
}

// Every path the command deletes was kept by the person on the list a moment ago.
export function keptReason(kept: string[]): string {
  return (
    `The user chose to keep ${named(kept)} when delete-guard listed ${kept.length === 1 ? 'it' : 'them'} for deletion. ` +
    RERUN +
    "Don't delete these paths, another way included, unless the user asks you to again."
  )
}

// Nothing is at any path the command deletes.
export function nothingThereReason(shown: string[]): string {
  return (
    `Nothing is at ${named(shown)}, so there was nothing to delete and delete-guard did not run the command. ` +
    RERUN.replace('The whole command was refused, so nothing', 'Nothing')
  )
}
