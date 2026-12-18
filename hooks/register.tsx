import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, RenderElement } from 'claude-code'

import type { GuardDecision, GuardLogEntry, GuardTarget, ListedDelete, PendingAsk } from '../types'
import { ALLOW, DENY, HEADER, MAX_SHOWN, isDestructiveMcp, logLine, previewOf, questionFor, summaryOf, truncate } from './ask'
import { detectDeletes, isPlainForList } from './detect'
import { cardMarkdown, headingMarkdown } from './cards'
import { MAX_LISTED, TOO_BIG_FOR_LIST, argvFor, keptReason, kindOf, kindWord, listable, listedReason, matchesGlob, nothingThereReason } from './list'
import type { Listable } from './list'
import { dangerOf, formatBytes, isAllowedWithoutAsking, parseAllowPaths, resolveTarget, shortPath, splitGlob } from './targets'
import type { Place, Resolved } from './targets'

const pending = atom({ plugin: 'delete-guard', key: 'pending' } as const, [] as PendingAsk[])
const log = atom({ plugin: 'delete-guard', key: 'log' } as const, [] as GuardLogEntry[])
// Change the tag when a listed entry's fields change: it declines what an
// earlier version stored, which outlives a reload.
const list = atom({ plugin: 'delete-guard', key: 'list' } as const, [] as ListedDelete[], { shape: 'list-1' })
const armed = atom({ plugin: 'delete-guard', key: 'armed' } as const, [] as string[])

const PANE = 'delete-guard'
// Folders measured with `du` when listed; past these, just "folder".
const SIZED = 10
// How long a Keep stands: the same path asked for again is refused, not relisted.
const KEEP_MS = 30 * 60_000

// `list`: a delete waits on the list beside the chat and Claude carries on;
// `dialog`: Claude Code stops and asks Allow or Deny there and then.
type Settings = { isEnabled: boolean; allowPaths: string; isGuardingMcp: boolean; whenAsking: 'list' | 'dialog'; usesPrismantis: boolean }

type Verdict = { kind: 'pass' } | { kind: 'allow' } | { kind: 'deny'; reason: string }

const PASS: Verdict = { kind: 'pass' }

const REENTRY_REFUSAL =
  'delete-guard could not ask about this delete (it came up while another check was running), so it did not run. Ask the user how to proceed.'
const FAILED_REFUSAL = 'delete-guard could not check this delete, so it did not run. Ask the user how to proceed.'

// Calls the person allowed in delete-guard's dialog, so Claude Code's own
// permission check beneath does not put the same question to them again.
const approved = new Set<string>()
let asks = 0
// Entries being deleted or kept right now: a second press waits its turn out.
const busy = new Set<string>()

function withCommas(n: number): string {
  return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
}

async function placeOf($: EngineInterface): Promise<Place> {
  const [home, cwd, root] = await Promise.all([$.env.get('HOME'), $.session.cwd(), $.session.root()])
  return { home: home ?? '/root', cwd, root }
}

async function folderSize($: EngineInterface, path: string): Promise<string> {
  const [bytes, items] = await Promise.all([
    $.process.run(['du', '-sb', '--', path], { timeoutMs: 2500 }).catch(() => null),
    $.process.run(['du', '-s', '--inodes', '--', path], { timeoutMs: 2500 }).catch(() => null),
  ])
  const size = Number.parseInt(bytes?.stdout ?? '', 10)
  const count = Number.parseInt(items?.stdout ?? '', 10)
  const parts = [Number.isFinite(size) ? formatBytes(size) : 'size unknown (large)']
  if (Number.isFinite(count)) parts.push(`${withCommas(count)} items`)
  return parts.join(' · ')
}

// What is at the target now: a file and its size, a folder and how much it
// holds, what a wildcard matches, or that nothing is there.
async function describe($: EngineInterface, target: Resolved, place: Place): Promise<GuardTarget> {
  if (target.absolute === null) {
    const info = target.danger === 'on another machine' ? 'remote' : target.shown === 'the trash' ? 'everything in it' : 'holds a variable'
    return { shown: target.shown, info, danger: target.danger }
  }
  const shown = shortPath(target.absolute, place)
  if (target.isGlob) {
    const glob = splitGlob(target.absolute)
    const entries = glob === null ? null : await $.fs.list(glob.dir).catch(() => null)
    const names = glob === null || entries === null ? null : entries.filter(entry => glob.pattern.test(entry.name)).map(entry => entry.name)
    const info =
      names === null ? 'wildcard' : `wildcard · matches ${names.length}${names.length > 0 ? ` (${names.slice(0, 3).join(', ')}${names.length > 3 ? ', …' : ''})` : ''}`
    return { shown, info, danger: target.danger }
  }
  const stat = await $.fs.stat(target.absolute).catch(() => null)
  if (stat === null) return { shown, info: 'does not exist', danger: target.danger }
  if (stat.isLink) return { shown, info: 'symbolic link', danger: target.danger }
  if (stat.kind === 'file') return { shown, info: `file · ${formatBytes(stat.size)}`, danger: target.danger }
  if (stat.kind === 'dir') return { shown, info: `folder · ${await folderSize($, target.absolute)}`, danger: target.danger }
  return { shown, info: 'special file', danger: target.danger }
}

async function record($: EngineInterface, tool: string, command: string, summary: string, decision: GuardDecision) {
  const at = await $.clock.now()
  await update($, log, entries => [...entries, { at, tool, command: truncate(command, 400), summary, decision }].slice(-200))
}

// The engine's own AskUserQuestion dialog (`$.ui.ask`; the host keeps a
// plugin from calling the tool directly), so it shows in every permission mode,
// auto mode included. The `ui.render` hook below adds the details. Deny comes
// first, and anything but a plain pick of Allow (a dismissal, typed text, an
// away-from-keyboard resolution) counts as Deny.
async function askPerson($: EngineInterface, ask: PendingAsk): Promise<boolean> {
  try {
    return (await $.ui.ask(ask.question, { options: [DENY, ALLOW], header: HEADER })) === ALLOW
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error)
    $.ui.log(`delete-guard: the question was not answered (${why}); the delete is refused`, { to: 'debug' })
    return false
  }
}

// The dialog's options with what each choice does and the preview of the
// targets; must still fit the AskUserQuestion schema, or the engine draws the
// plain question.
function detailed(questions: unknown[], ask: PendingAsk): unknown[] {
  const preview = previewOf(ask)
  return questions.map((question, i) => {
    if (i > 0 || typeof question !== 'object' || question === null) return question
    const { options } = question as { options?: { label: string }[] }
    return {
      ...question,
      options: (options ?? []).map(option => ({
        ...option,
        description:
          option.label === ALLOW ? 'Run it as written; deleted files cannot be brought back' : 'Keep everything; Claude is told you said no',
        preview,
      })),
    }
  })
}

async function decide($: EngineInterface, tool: string, ask: PendingAsk): Promise<Verdict> {
  const summary = summaryOf(ask)
  const surface = await $.session.surface().catch(() => null)
  if (surface === null) {
    // Nobody to ask (a headless run): Claude Code's own permissions decide.
    await record($, tool, ask.command, summary, 'unattended')
    return PASS
  }

  await update($, pending, asked => [...asked, ask])
  let isAllowed = false
  try {
    isAllowed = await askPerson($, ask)
  } finally {
    await update($, pending, asked => asked.filter(one => one.id !== ask.id))
  }

  await record($, tool, ask.command, summary, isAllowed ? 'allowed' : 'denied')
  $.ui.toast(`${isAllowed ? 'Allowed' : 'Denied'}: ${truncate(summary, 80)}`, { timeoutMs: 6000 })
  return isAllowed
    ? { kind: 'allow' }
    : {
        kind: 'deny',
        reason: `The user denied this deletion in delete-guard (${summary}). Do not retry it or delete these paths another way; ask the user how they want to proceed.`,
      }
}

// ── The list beside the chat ────────────────────────────────────────────────

type Stat = Awaited<ReturnType<EngineInterface['fs']['stat']>>

// What is at a path: its stat, `absent` when nothing is, `unknown` when it
// can't be looked at, which is never read as absent. `exists` answers false
// for a missing path and rejects when the look is refused; `stat` answers a
// refused look as a bare link of nothing, `{ other, 0, 0, isLink }`.
async function statOf($: EngineInterface, path: string): Promise<Stat | 'absent' | 'unknown'> {
  const isThere = await $.fs.exists(path).catch(() => null)
  if (isThere === false) return 'absent'
  if (isThere === null) return 'unknown'
  const stat = await $.fs.stat(path).catch(() => null)
  if (stat === null) return 'unknown'
  if (stat.kind === 'other' && stat.isLink && stat.size === 0 && stat.mtimeMs === 0) return 'unknown'
  return stat
}

const waitingOf = (entries: readonly ListedDelete[]) => entries.filter(entry => entry.status === 'waiting')

// When an entry was listed: the time, with the day once it is not today's.
function clockOf(at: number, now: number): string {
  const when = new Date(at)
  const time = `${String(when.getHours()).padStart(2, '0')}:${String(when.getMinutes()).padStart(2, '0')}`
  if (when.toDateString() === new Date(now).toDateString()) return time
  return `${when.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })} ${time}`
}

function titleOf(waiting: number): string {
  return waiting === 0 ? 'Nothing to delete' : `Waiting to delete (${waiting})`
}

// The paths as they would go, a wildcard expanded as the shell would, each
// described; what is not there is left out, as deleting it changes nothing.
// Null when a wildcard can't be read or there are too many to list.
async function entriesFor($: EngineInterface, items: Listable[], place: Place, command: string, why: string | undefined): Promise<Omit<ListedDelete, 'id'>[] | null> {
  const paths: (Listable & { danger: string | null })[] = []
  for (const item of items) {
    if (!item.isGlob) {
      paths.push(item)
      continue
    }
    const glob = splitGlob(item.absolute)
    const entries = glob === null ? null : await $.fs.list(glob.dir).catch(() => null)
    if (glob === null || entries === null) return null
    const rawName = item.absolute.slice(item.absolute.lastIndexOf('/') + 1)
    for (const entry of entries) {
      if (!matchesGlob(entry.name, glob.pattern, rawName)) continue
      const absolute = glob.dir === '/' ? `/${entry.name}` : `${glob.dir}/${entry.name}`
      const own = dangerOf(absolute, false, place)
      if (own !== null && TOO_BIG_FOR_LIST.has(own)) return null
      // A wildcard that takes everything (`*`), or anything in your home or
      // at the top, keeps its warning on every match; `*.log` names its own.
      const isSweeping = item.danger !== null && (/^\.?\*$/.test(rawName) || glob.dir === place.home || glob.dir === '/')
      paths.push({ absolute, isGlob: false, how: item.how, danger: own ?? (isSweeping ? item.danger : null) })
    }
    if (paths.length > MAX_LISTED) return null
  }
  if (paths.length > MAX_LISTED) return null

  const at = await $.clock.now()
  const unique = [...new Map(paths.map(path => [path.absolute, path])).values()]
  const stats = await Promise.all(unique.map(path => statOf($, path.absolute)))
  // A path it can't look at goes to the dialog with the rest.
  if (stats.includes('unknown')) return null
  const there = unique.flatMap((path, i) => {
    const stat = stats[i]
    return stat === undefined || stat === 'absent' || stat === 'unknown' ? [] : [{ path, stat, kind: kindOf(stat) }]
  })
  // Folder sizes take a `du` each: the first few, side by side, so Claude is not kept waiting.
  const sizes = await Promise.all(
    there.map(({ path, kind }, i) => (kind === 'dir' && i < SIZED ? folderSize($, path.absolute) : Promise.resolve(null))),
  )
  return there.map(({ path, stat, kind }, i) => ({
    path: path.absolute,
    shown: shortPath(path.absolute, place),
    how: path.how,
    kind,
    mtimeMs: stat.mtimeMs,
    info: kind === 'dir' ? `folder${sizes[i] === null ? '' : ` · ${sizes[i]}`}` : kind === 'file' ? `file · ${formatBytes(stat.size)}` : kindWord(kind),
    danger: path.danger,
    command: truncate(command, 300),
    ...(why === undefined || why.trim() === '' ? {} : { why: truncate(why.trim(), 300) }),
    at,
    status: 'waiting' as const,
  }))
}

// Adds what is not waiting already; keeps the last 20 finished ones to show.
async function addToList($: EngineInterface, found: Omit<ListedDelete, 'id'>[]) {
  await update($, list, entries => {
    const waitingPaths = new Set(waitingOf(entries).map(entry => entry.path))
    let next = entries.reduce((most, entry) => Math.max(most, Number.parseInt(entry.id, 10) || 0), 0)
    const added = found.filter(entry => !waitingPaths.has(entry.path)).map(entry => ({ ...entry, id: `${(next += 1)}` }))
    const finished = entries.filter(entry => entry.status !== 'waiting').slice(-20)
    return [...finished, ...waitingOf(entries), ...added]
  })
}

// Opens the list, or retitles it. Its body paints nothing of its own, so the
// terminal's background shows through as it does behind the chat; each open
// has to ask for that anew.
async function openList($: EngineInterface, waiting: number) {
  await $.ui.open({ id: PANE, title: titleOf(waiting), backgroundColor: 'transparent' }).catch(() => undefined)
}

// Opens the pane while something waits; closes it when nothing does.
async function showList($: EngineInterface) {
  const waiting = waitingOf(await read($, list)).length
  if (waiting === 0) {
    await $.ui.close({ id: PANE }).catch(() => undefined)
    return
  }
  await openList($, waiting)
}

// What the person chose for these entries. A path is deleted only as it was
// listed: if what is there now is another kind, or has changed since, it waits
// again with what is there now, for a second look.
async function settle($: EngineInterface, ids: string[], choice: 'delete' | 'keep') {
  const chosen = waitingOf(await read($, list)).filter(entry => ids.includes(entry.id) && !busy.has(entry.id))
  for (const entry of chosen) busy.add(entry.id)
  try {
    await settleNow($, chosen, choice)
  } finally {
    for (const entry of chosen) busy.delete(entry.id)
    await update($, armed, ready => ready.filter(id => !ids.includes(id)))
  }
}

async function arm($: EngineInterface, id: string, isReady: boolean) {
  await update($, armed, ready => (isReady ? [...ready.filter(one => one !== id), id] : ready.filter(one => one !== id)))
}

async function settleNow($: EngineInterface, chosen: ListedDelete[], choice: 'delete' | 'keep') {
  const outcomes = new Map<string, Partial<ListedDelete>>()
  const doneAt = await $.clock.now()
  for (const entry of chosen) {
    if (choice === 'keep') {
      outcomes.set(entry.id, { status: 'kept', doneAt })
      continue
    }
    const stat = await statOf($, entry.path)
    if (stat === 'absent') {
      outcomes.set(entry.id, { status: 'deleted', doneAt, note: 'was already gone' })
      continue
    }
    if (stat === 'unknown') {
      outcomes.set(entry.id, { status: 'failed', note: 'could not look at it, so it was not deleted' })
      continue
    }
    const kind = kindOf(stat)
    // A folder's own time moves only when its top level does: its size and
    // count, as measured when listed, catch a rebuild deeper down.
    const measured = kind === 'dir' && entry.kind === 'dir' && entry.info !== 'folder' ? `folder · ${await folderSize($, entry.path)}` : null
    if (kind !== entry.kind || stat.mtimeMs !== entry.mtimeMs || (measured !== null && measured !== entry.info)) {
      const info = measured ?? (kind === 'dir' ? `folder · ${await folderSize($, entry.path)}` : kind === 'file' ? `file · ${formatBytes(stat.size)}` : kindWord(kind))
      outcomes.set(entry.id, { kind, mtimeMs: stat.mtimeMs, info, note: 'changed since it was listed: check it, then press Delete again' })
      continue
    }
    const ran = await $.process.run(argvFor(entry.how, entry.path), { timeoutMs: 60_000 }).catch((error: unknown) => ({
      exitCode: -1,
      stdout: '',
      stderr: error instanceof Error ? error.message : String(error),
    }))
    outcomes.set(
      entry.id,
      ran.exitCode === 0 ? { status: 'deleted', doneAt, note: undefined } : { status: 'failed', doneAt, note: truncate(ran.stderr || `exit ${ran.exitCode}`, 120) },
    )
  }
  await update($, list, entries => entries.map(entry => ({ ...entry, ...(outcomes.get(entry.id) ?? {}) })))

  const after = await read($, list)
  const settled = after.filter(entry => outcomes.has(entry.id))
  for (const entry of settled) {
    if (entry.status === 'deleted' || entry.status === 'kept') await record($, 'list', entry.command, entry.shown, entry.status)
  }
  const count = (status: ListedDelete['status']) => settled.filter(entry => entry.status === status).length
  const parts = [
    count('deleted') > 0 ? `deleted ${count('deleted')}` : '',
    count('kept') > 0 ? `kept ${count('kept')}` : '',
    count('failed') > 0 ? `${count('failed')} failed` : '',
    settled.some(entry => entry.status === 'waiting') ? `${settled.filter(entry => entry.status === 'waiting').length} changed, still waiting` : '',
  ].filter(Boolean)
  if (parts.length > 0) $.ui.toast(`${parts.join(', ').replace(/^./, c => c.toUpperCase())}`, { timeoutMs: 5000 })
  await showList($)
}

// Puts the delete on the list and refuses the command, or says it can't
// (null), for the dialog to ask.
async function listIt(
  $: EngineInterface,
  ops: ReturnType<typeof detectDeletes>,
  byOp: Resolved[][],
  place: Place,
  command: string,
  why: string | undefined,
): Promise<Verdict | null> {
  if (!isPlainForList(command)) return null
  const items = listable(ops, byOp)
  if (items === null) return null
  // Nobody to show a list to (a headless run): the dialog's path lets Claude Code's own permissions decide.
  if ((await $.session.surface().catch(() => null)) === null) return null
  const found = await entriesFor($, items, place, command, why)
  if (found === null) return null
  const kinds = [...new Set(ops.map(op => op.kind))]
  const summaryFor = (shown: string[]) => summaryOf({ targets: shown.map(one => ({ shown: one, info: '', danger: null })), hidden: 0, kinds })

  if (found.length === 0) {
    // Running it would delete nothing; refusing costs Claude nothing and
    // never runs a delete this has misread.
    const shown = [...new Set(items.map(item => shortPath(item.absolute, place)))]
    await record($, 'Bash', command, summaryFor(shown), 'absent')
    return { kind: 'deny', reason: nothingThereReason(shown) }
  }

  const now = await $.clock.now()
  const keptPaths = new Set(
    (await read($, list)).filter(entry => entry.status === 'kept' && now - (entry.doneAt ?? entry.at) < KEEP_MS).map(entry => entry.path),
  )
  const kept = found.filter(entry => keptPaths.has(entry.path)).map(entry => entry.shown)
  const fresh = found.filter(entry => !keptPaths.has(entry.path))
  if (fresh.length === 0) {
    await record($, 'Bash', command, summaryFor(kept), 'kept')
    return { kind: 'deny', reason: keptReason(kept) }
  }

  const summary = summaryFor(fresh.map(entry => entry.shown))
  await addToList($, fresh)
  await record($, 'Bash', command, summary, 'listed')
  await showList($)
  const names = fresh.map(entry => entry.shown)
  $.ui.toast(`Waiting for your OK: ${truncate(names.slice(0, 3).join(', ') + (names.length > 3 ? ` and ${names.length - 3} more` : ''), 80)}`, {
    timeoutMs: 5000,
  })
  return { kind: 'deny', reason: listedReason(fresh.map(entry => entry.shown), kept) }
}

async function judgeBash($: EngineInterface, command: string, settings: Settings, why?: string): Promise<Verdict> {
  const ops = detectDeletes(command)
  if (ops.length === 0) return PASS

  const place = await placeOf($)
  const byOp = ops.map(op => op.targets.map(target => resolveTarget(target, op, place)))
  const kinds = [...new Set(ops.map(op => op.kind))]
  const allow = parseAllowPaths(settings.allowPaths, place.home)
  if (ops.every((op, i) => isAllowedWithoutAsking(op, byOp[i] ?? [], allow))) {
    const shown = byOp.flat().map(r => ({ shown: r.shown, info: '', danger: null }))
    await record($, 'Bash', command, summaryOf({ targets: shown, hidden: 0, kinds }), 'passed')
    return PASS
  }

  // Claude Code would refuse it anyway (a deny rule): no need to ask.
  const check = await $.tool.check({ tool: 'Bash', input: { command } }).catch(() => null)
  if (check?.decision === 'deny') return PASS

  if (settings.whenAsking === 'list') {
    const listed = await listIt($, ops, byOp, place, command, why)
    if (listed !== null) return listed
  }

  const resolved = byOp.flat()
  const targets = await Promise.all(resolved.slice(0, MAX_SHOWN).map(target => describe($, target, place)))
  asks += 1
  const draft = {
    id: `${asks}`,
    command,
    kinds,
    targets,
    hidden: Math.max(0, resolved.length - MAX_SHOWN),
    isOpaque: ops.some(op => op.isOpaque),
    isDangerous: resolved.some(target => target.danger !== null),
  }
  return decide($, 'Bash', { ...draft, question: questionFor(draft) })
}

async function judgeMcp($: EngineInterface, tool: string, input: Record<string, unknown>): Promise<Verdict> {
  const args = Object.fromEntries(
    Object.entries(input).filter(([key]) => !['tool', 'tool_use_id', 'agentId', 'requestMeta'].includes(key)),
  )
  const shownArgs = truncate(JSON.stringify(args), 160)
  asks += 1
  const draft = {
    id: `${asks}`,
    command: `${tool} ${shownArgs}`,
    kinds: ['mcp'],
    targets: [{ shown: tool.split('__').slice(1).join(' · '), info: shownArgs, danger: 'an MCP tool that deletes' }],
    hidden: 0,
    isOpaque: false,
    isDangerous: true,
  }
  return decide($, tool, { ...draft, question: truncate(`Allow ${tool.split('__').slice(1).join(' ')} to delete?`, 120) })
}

async function commandText($: EngineInterface, args: string, settings: Settings): Promise<string> {
  const [verb] = args.trim().split(/\s+/)
  if (verb === 'test') {
    const command = args.trim().slice(4).trim()
    if (command === '') return 'Usage: /delete-guard test <command>'
    const ops = detectDeletes(command)
    if (ops.length === 0) return `No deletion found in: ${command}`
    const place = await placeOf($)
    const allow = parseAllowPaths(settings.allowPaths, place.home)
    const byOp = ops.map(op => op.targets.map(target => resolveTarget(target, op, place)))
    const canList = settings.whenAsking === 'list' && listable(ops, byOp) !== null
    const lines = ops.map((op, i) => {
      const resolved = byOp[i] ?? []
      const paths = resolved.map(r => `${r.shown}${r.danger === null ? '' : ` (${r.danger})`}`).join(', ')
      const verdict = isAllowedWithoutAsking(op, resolved, allow) ? 'runs without asking (allowPaths)' : canList ? 'goes on your list' : 'asks you in a dialog'
      return `• ${op.kind}${op.isRecursive ? ' (recursive)' : ''}: ${paths || 'paths from input or a script'} → ${verdict}`
    })
    return [`Found ${ops.length} deletion${ops.length === 1 ? '' : 's'} in: ${command}`, ...lines].join('\n')
  }
  if (verb === 'log') {
    const { value } = await $.state.get({ plugin: 'delete-guard', key: 'log' })
    const entries = value ?? []
    const state = settings.isEnabled ? 'on' : 'off (turn it on in /config)'
    const header = `delete-guard is ${state}; deletes under ${settings.allowPaths || 'nothing'} run without asking${settings.isGuardingMcp ? '; MCP tools that delete are guarded too' : ''}.`
    if (entries.length === 0) return `${header}\nNo deletes guarded this session yet.`
    return [header, ...entries.slice(-30).map(logLine)].join('\n')
  }
  if (verb !== undefined && verb !== '') {
    return 'Usage: /delete-guard (the list waiting for you), /delete-guard log, or /delete-guard test <command>'
  }
  const waiting = waitingOf(await read($, list))
  if (waiting.length === 0) return 'Nothing is waiting to be deleted. (/delete-guard log shows what was guarded.)'
  await openList($, waiting.length)
  return [
    `${waiting.length} waiting to delete; the list is open beside the chat:`,
    ...waiting.map(entry => `${entry.danger === null ? '•' : '✖'} ${entry.shown}  (${entry.info}${entry.danger === null ? '' : ` · ${entry.danger}`})`),
  ].join('\n')
}

export const register: Register = (on, options) => {
  const settings: Settings = {
    isEnabled: options.enabled !== false,
    allowPaths: typeof options.allowPaths === 'string' ? options.allowPaths : '/tmp/**',
    isGuardingMcp: options.guardMcp === true,
    whenAsking: options.whenAsking === 'dialog' ? 'dialog' : 'list',
    usesPrismantis: options.prismantis !== false,
  }

  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'delete-guard',
      description: 'Show the files and folders waiting for you to delete, the log of guarded deletes, or test a command',
      argumentHint: '[log | test <command>]',
      immediate: true,
    })
    return next(e)
  })

  on('command.run', { command: 'delete-guard' }, async ($, e) => ({ text: await commandText($, e.args, settings) }))

  // A guard: it judges before the call runs, and a failure refuses the call.
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    if (!settings.isEnabled) return next(e)
    const verdict = await judgeBash($, e.command, settings, e.description)
    if (verdict.kind === 'deny') return { deny: verdict.reason }
    if (verdict.kind === 'pass') return next(e)
    approved.add(e.tool_use_id)
    try {
      return await next(e)
    } finally {
      approved.delete(e.tool_use_id)
    }
  }).catch(($, e, next) => {
    const command = (e as { command?: unknown }).command
    const isDelete = typeof command === 'string' && detectDeletes(command).length > 0
    if (next.error.kind === 're-entry') return isDelete ? { deny: REENTRY_REFUSAL } : next(e)
    return next.called ? next(e) : isDelete ? { deny: FAILED_REFUSAL } : next(e)
  })

  if (settings.isGuardingMcp) {
    on('tool.call', async ($, e, next) => {
      const tool = String(e.tool)
      if (!settings.isEnabled || !isDestructiveMcp(tool)) return next(e)
      const verdict = await judgeMcp($, tool, e as unknown as Record<string, unknown>)
      if (verdict.kind === 'deny') return { deny: verdict.reason }
      if (verdict.kind === 'pass') return next(e)
      approved.add(e.tool_use_id)
      try {
        return await next(e)
      } finally {
        approved.delete(e.tool_use_id)
      }
    }).catch(($, e, next) => {
      const isGuarded = isDestructiveMcp(String(e.tool))
      if (next.error.kind === 're-entry') return isGuarded ? { deny: REENTRY_REFUSAL } : next(e)
      return next.called ? next(e) : isGuarded ? { deny: FAILED_REFUSAL } : next(e)
    })
  }

  // Only loosens an `ask` for a call the person just allowed; a deny stands.
  on('tool.check', async ($, e, next) => {
    const verdict = await next(e)
    if (verdict.decision === 'ask' && e.tool_use_id !== undefined && approved.has(e.tool_use_id)) {
      return { ...verdict, decision: 'allow', reason: 'delete-guard: the user allowed this delete' }
    }
    return verdict
  })

  // The list: a heading, each path with what it is, where it came from and
  // its Delete and Keep, a blank row between; then the row for all of them.
  // Delete all leaves the red ones, which go one by one.
  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Button, Text } = $.ui.resolve(e)
    const entries = await read($, list)
    const ready = await read($, armed)
    const now = await $.clock.now()
    const waiting = waitingOf(entries)
    const plain = waiting.filter(entry => entry.danger === null)
    const finished = entries.filter(entry => entry.status !== 'waiting').slice(-5)
    const rule = '─'.repeat(Math.max(10, Math.min(e.props.bodyColumns - 2, 48)))
    // Drawn by prismantis as cards in the person's theme, like the rest of the
    // screen, when it is installed and on; otherwise the plain rows below.
    const draw = async (text: string): Promise<RenderElement | undefined> => {
      if (!settings.usesPrismantis) return undefined
      try {
        return await $.prismantis.markdown({ surface: e.surface, text, columns: e.props.bodyColumns })
      } catch {
        return undefined
      }
    }
    const heading = waiting.length === 0 ? undefined : await draw(headingMarkdown(waiting.length))
    const cards = await Promise.all(waiting.map(entry => draw(cardMarkdown(entry, clockOf(entry.at, now)))))

    return (
      <Box flexDirection="column" gap="md">
        {waiting.length === 0 ? (
          <Text dimColor>Nothing is waiting to be deleted.</Text>
        ) : (
          heading ?? (
            <Text bold>
              {waiting.length} waiting to delete <Text dimColor>· Claude keeps working</Text>
            </Text>
          )
        )}
        {waiting.map((entry, i) => {
          const card = cards[i]
          return (
            <Box flexDirection="column">
              {card ?? (
                <Text wrap="truncate-middle" bold color={entry.danger === null ? 'text' : 'error'}>
                  {entry.danger === null ? '• ' : '✖ '}
                  {entry.shown}
                </Text>
              )}
              <Box flexDirection="column" paddingLeft={card === undefined ? 2 : 0}>
                {card === undefined && (
                  <Box flexDirection="column">
                    <Text dimColor wrap="truncate-end">
                      {entry.info}
                    </Text>
                    {entry.why !== undefined && (
                      <Text wrap="wrap">
                        <Text bold>Why: </Text>
                        {entry.why}
                      </Text>
                    )}
                    <Text dimColor wrap="truncate-end">
                      {clockOf(entry.at, now)} · $ {entry.command}
                    </Text>
                    {entry.danger !== null && (
                      <Text color="error" wrap="truncate-end">
                        ← {entry.danger}
                      </Text>
                    )}
                    {entry.note !== undefined && (
                      <Text color="warning" wrap="wrap">
                        {entry.note}
                      </Text>
                    )}
                  </Box>
                )}
                {entry.danger !== null && ready.includes(entry.id) ? (
                  <Box flexDirection="column">
                    <Text color="error" bold wrap="wrap">
                      Delete {entry.shown} for good?
                    </Text>
                    <Box gap="sm">
                      <Button key={`confirm-${entry.id}`} label="Yes, delete" onPress={() => settle($, [entry.id], 'delete')} />
                      <Button key={`cancel-${entry.id}`} label="Cancel" onPress={() => arm($, entry.id, false)} />
                    </Box>
                  </Box>
                ) : (
                  <Box gap="sm">
                    {entry.danger === null ? (
                      <Button key={`delete-${entry.id}`} label="Delete" onPress={() => settle($, [entry.id], 'delete')} />
                    ) : (
                      <Button key={`delete-${entry.id}`} label="Delete…" onPress={() => arm($, entry.id, true)} />
                    )}
                    <Button key={`keep-${entry.id}`} label="Keep" onPress={() => settle($, [entry.id], 'keep')} />
                  </Box>
                )}
              </Box>
            </Box>
          )
        })}
        {waiting.length > 1 && (
          <Box flexDirection="column">
            <Text dimColor>{rule}</Text>
            <Box gap="sm">
              <Text dimColor>All {waiting.length}:</Text>
              {plain.length > 0 && (
                <Button
                  key="delete-all"
                  label={plain.length === waiting.length ? 'Delete all' : `Delete the ${plain.length} not in red`}
                  onPress={() => settle($, plain.map(entry => entry.id), 'delete')}
                />
              )}
              <Button key="keep-all" label="Keep all" hotkey="k" onPress={() => settle($, waiting.map(entry => entry.id), 'keep')} />
            </Box>
            {plain.length < waiting.length && <Text dimColor>The red ones go one at a time, with a second press.</Text>}
          </Box>
        )}
        {finished.length > 0 && (
          <Box flexDirection="column">
            <Text dimColor>{rule}</Text>
            <Text dimColor>Done</Text>
            {finished.map(entry => (
              <Text dimColor wrap="truncate-middle">
                {entry.status === 'deleted' ? '✓ deleted ' : entry.status === 'kept' ? '· kept ' : '✖ failed '}
                {entry.shown}
                {entry.note !== undefined && entry.status === 'failed' ? ` (${entry.note})` : ''}
              </Text>
            ))}
          </Box>
        )}
      </Box>
    )
  })

  // One line above the prompt while something waits and the list is not on
  // screen (a terminal too narrow for a pane nobody asked for).
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e)
    const waiting = waitingOf(await read($, list)).length
    if (waiting === 0) return next(e)
    const panes = await $.ui.panes().catch(() => [])
    if (panes.some(pane => pane.id === PANE && pane.isPlaced && pane.isShown)) return next(e)
    const { Box, Button, Text } = $.ui.resolve(e)

    return (
      <Box gap="sm">
        <Text color="warning">
          delete-guard: {waiting} waiting to delete
        </Text>
        <Button key="review-deletes" label="Review" onPress={() => openList($, waiting)} />
      </Box>
    )
  })

  // The targets in colour above the engine's own dialog, which still takes the answer.
  on('ui.render', { component: 'AskUserQuestion' }, async ($, e, next) => {
    const first = e.props.questions[0] as { question?: unknown; header?: unknown } | undefined
    const ask = first?.header === HEADER ? (await read($, pending)).find(one => one.question === first.question) : undefined
    if (ask === undefined) return next(e)
    const dialog = await next({ ...e, props: { ...e.props, questions: detailed(e.props.questions, ask) } })
    const { Box, Text } = $.ui.resolve(e)
    const color = ask.isDangerous ? 'error' : 'warning'

    return (
      <Box flexDirection="column">
        <Box flexDirection="column" borderStyle="round" borderColor={color} paddingX={1}>
          <Text bold color={color}>
            {ask.isDangerous ? '⚠ delete-guard: risky delete' : 'delete-guard: this would delete'}
          </Text>
          <Text dimColor wrap="truncate-end">
            $ {truncate(ask.command, 400)}
          </Text>
          {ask.targets.map(target => (
            <Text wrap="truncate-end">
              <Text color={target.danger === null ? 'text' : 'error'} bold={target.danger !== null}>
                {target.danger === null ? '• ' : '✖ '}
                {target.shown}
              </Text>
              <Text dimColor>  {target.info}</Text>
              {target.danger !== null && <Text color="error">  ← {target.danger}</Text>}
            </Text>
          ))}
          {ask.hidden > 0 && <Text dimColor>+ {ask.hidden} more</Text>}
          {ask.isOpaque && <Text color="warning">… plus paths the command reads from input or a script</Text>}
        </Box>
        {dialog}
      </Box>
    )
  })
}
