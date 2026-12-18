import { hasVariable } from './detect'
import type { DeleteOp, Target } from './detect'

export type Place = { home: string; cwd: string; root: string }

// One target as the ask shows it.
export type Resolved = {
  // Absolute path, `host:path` for a remote one, or the target as written when
  // it can't be resolved (a variable, input the command does not show).
  shown: string
  absolute: string | null
  isGlob: boolean
  // Why deleting it deserves a second look, or null.
  danger: string | null
}

export function normalize(path: string): string {
  const parts: string[] = []
  for (const part of path.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') parts.pop()
    else parts.push(part)
  }
  return `/${parts.join('/')}`
}

export function expandHome(path: string, home: string): string {
  return path.replace(/^(~|\$HOME|\$\{HOME\})(?=\/|$)/, home)
}

export function resolveFrom(base: string, path: string, home: string): string {
  const expanded = expandHome(path, home)
  return normalize(expanded.startsWith('/') ? expanded : `${base}/${expanded}`)
}

// Where the op's paths are relative to: the session's directory, moved by any
// `cd` earlier in the same command; null when that `cd` went to a folder held
// in a variable, which can't be known here.
export function baseOf(op: DeleteOp, place: Place): string | null {
  if (op.cd === null) return place.cwd
  if (hasVariable(op.cd)) return null
  return resolveFrom(place.cwd, op.cd, place.home)
}

const SYSTEM_TREES = ['/etc', '/usr', '/bin', '/sbin', '/lib', '/lib32', '/lib64', '/boot', '/sys', '/proc', '/dev']
const SYSTEM_DIRS = ['/var', '/opt', '/home', '/root', '/srv', '/mnt', '/media', '/snap', '/run']
const HOME_KEEPERS = ['.ssh', '.gnupg', '.config', '.local', '.claude', '.mozilla', '.pki', 'Documents', 'Desktop', 'Pictures']

export function dangerOf(absolute: string, isGlob: boolean, place: Place): string | null {
  const parent = absolute.slice(0, absolute.lastIndexOf('/')) || '/'
  if (absolute === '/') return 'the whole filesystem'
  if (absolute === place.home) return 'your home folder'
  if (absolute === place.root || absolute === place.cwd) return 'the project root'
  if (place.home.startsWith(`${absolute}/`)) return 'a folder that holds your home'
  if (place.root.startsWith(`${absolute}/`)) return 'a folder that holds the project'
  if (SYSTEM_TREES.some(tree => absolute === tree || absolute.startsWith(`${tree}/`))) return 'a system folder'
  if (SYSTEM_DIRS.includes(absolute)) return 'a system folder'
  if (absolute.split('/').includes('.git')) return 'git history'
  if (HOME_KEEPERS.some(name => absolute === `${place.home}/${name}`)) return 'settings or keys in your home'
  if (isGlob && [place.home, place.root, place.cwd, '/'].includes(parent)) return 'a wildcard over a whole folder'
  return null
}

export function resolveTarget(target: Target, op: DeleteOp, place: Place): Resolved {
  if (target.remote !== null) {
    return { shown: `${target.remote}:${target.path}`, absolute: null, isGlob: target.isGlob, danger: 'on another machine' }
  }
  if (target.path.startsWith('trash:')) return { shown: 'the trash', absolute: null, isGlob: false, danger: 'empties the trash for good' }
  if (target.isVariable) return { shown: target.path, absolute: null, isGlob: target.isGlob, danger: null }
  const base = baseOf(op, place)
  if (base === null && !expandHome(target.path, place.home).startsWith('/')) {
    return { shown: `${op.cd}/${target.path}`, absolute: null, isGlob: target.isGlob, danger: null }
  }
  const absolute = resolveFrom(base ?? place.cwd, target.path, place.home)

  return { shown: absolute, absolute, isGlob: target.isGlob, danger: dangerOf(absolute, target.isGlob, place) }
}

// `/tmp/**`, `~/scratch/*.log`: `**` any depth, `*` and `?` within one segment.
export function globToRegExp(glob: string, home: string): RegExp {
  const source = expandHome(glob.trim(), home)
  let out = ''
  for (let i = 0; i < source.length; i += 1) {
    const c = source[i] ?? ''
    if (c === '*' && source[i + 1] === '*') {
      out += '.*'
      i += 1
    } else if (c === '*') {
      out += '[^/]*'
    } else if (c === '?') {
      out += '[^/]'
    } else {
      out += c.replace(/[.+^${}()|[\]\\]/g, '\\$&')
    }
  }
  return new RegExp(`^${out}$`)
}

export function parseAllowPaths(text: string, home: string): RegExp[] {
  return text
    .split(',')
    .map(part => part.trim())
    .filter(part => part !== '')
    .map(part => globToRegExp(part, home))
}

// Every target is a plain path under an allowed glob, and none is dangerous:
// nothing to ask about.
export function isAllowedWithoutAsking(op: DeleteOp, resolved: Resolved[], allow: RegExp[]): boolean {
  if (op.isOpaque || resolved.length === 0) return false
  return resolved.every(r => r.absolute !== null && r.danger === null && allow.some(re => re.test(r.absolute ?? '')))
}

export function formatBytes(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value >= 10 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`
}

export function shortPath(absolute: string, place: Place): string {
  if (absolute.startsWith(`${place.cwd}/`)) return absolute.slice(place.cwd.length + 1)
  if (absolute === place.home || absolute.startsWith(`${place.home}/`)) return `~${absolute.slice(place.home.length)}`
  return absolute
}

// A glob whose wildcards are all in its last segment: the folder to list and
// the pattern to match names against.
export function splitGlob(absolute: string): { dir: string; pattern: RegExp } | null {
  const cut = absolute.lastIndexOf('/')
  const dir = absolute.slice(0, cut) || '/'
  const name = absolute.slice(cut + 1)
  if (/[*?[]/.test(dir)) return null
  const source = name
    .split('')
    .map(c => (c === '*' ? '.*' : c === '?' ? '.' : c.replace(/[.+^${}()|\\]/g, '\\$&')))
    .join('')
  try {
    return { dir, pattern: new RegExp(`^${source}$`) }
  } catch {
    return null
  }
}
