import { expect, test } from 'claude-code/testing'
import type { On } from 'claude-code'

// A terminal session in /work/app over a small pretend disk, in the default
// setting: a delete that needs a yes waits on the list, and the command is refused.

type Node = { kind: 'file' | 'dir'; size: number; mtimeMs: number }

type World = {
  disk: Map<string, Node>
  asked: unknown[]
  ran: string[]
  // What the list itself ran to delete, argv each.
  removed: string[][]
  opened: { id: string; title?: string }[]
  // The background each open asked for.
  backgrounds: unknown[]
  closed: string[]
  placed: boolean
  // Paths the session's rules keep it from looking at.
  refused: Set<string>
  // What `du` reports for any folder: bytes, then items.
  du: [string, string]
}

function world(paths: Record<string, 'file' | 'dir'>): World {
  const disk = new Map<string, Node>()
  for (const [path, kind] of Object.entries(paths)) disk.set(path, { kind, size: 2048, mtimeMs: 100 })
  return { disk, asked: [], ran: [], removed: [], opened: [], backgrounds: [], closed: [], placed: true, refused: new Set(), du: ['35651584', '42'] }
}

function session(on: On, w: World, options?: { surface?: 'terminal' | null }) {
  on('session.surface', () => ({ value: options?.surface === undefined ? 'terminal' : options.surface }))
  on('session.cwd', () => ({ value: '/work/app' }))
  on('session.root', () => ({ value: '/work/app' }))
  on('env.get', () => ({ value: '/home/test' }))
  on('clock.now', () => ({ value: 1_000 }))
  on('ui.toast', () => ({ value: undefined }))
  on('ui.log', () => ({ value: undefined }))
  on('fs.exists', ($, e) => ({ value: w.disk.has(e.path) || w.refused.has(e.path) }))
  on('fs.stat', ($, e) => {
    const node = w.disk.get(e.path)
    // How the engine answers a look the rules refused.
    if (node === undefined) return { value: { kind: 'other' as const, size: 0, mtimeMs: 0, isLink: true } }
    return { value: { kind: node.kind, size: node.size, mtimeMs: node.mtimeMs, isLink: false } }
  })
  on('fs.list', ($, e) => {
    const dir = e.path ?? '/work/app'
    const names = [...w.disk.entries()].filter(([path]) => path.slice(0, path.lastIndexOf('/')) === dir)
    return { value: names.map(([path, node]) => ({ name: path.slice(dir.length + 1), kind: node.kind, size: node.size, mtimeMs: node.mtimeMs, isLink: false })) }
  })
  on('process.run', ($, e) => {
    const [head] = e.argv
    if (head === 'du') {
      const stdout = `${e.argv.includes('--inodes') ? w.du[1] : w.du[0]}\t.\n`
      return { value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
    }
    w.removed.push([...e.argv])
    const path = e.argv[e.argv.length - 1] ?? ''
    for (const known of [...w.disk.keys()]) if (known === path || known.startsWith(`${path}/`)) w.disk.delete(known)
    return { value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('ui.open', ($, e) => {
    w.opened.push({ id: e.id, title: e.title })
    w.backgrounds.push(e.backgroundColor)
    return { value: w.placed ? { isPlaced: true as const } : { isPlaced: false as const, reason: 'too narrow' } }
  })
  on('ui.close', ($, e) => {
    w.closed.push(e.id)
    return { value: undefined }
  })
  on('ui.panes', () => {
    const last = w.opened[w.opened.length - 1]
    const isOpen = last !== undefined && w.closed.length === 0
    return {
      value: isOpen ? [{ id: 'delete-guard', title: last.title ?? '', isShown: w.placed, isFocused: false, isPlaced: w.placed }] : [],
    }
  })
  on('tool.check', () => ({ decision: 'ask' }))
  on('classic.PermissionRequest', () => ({ decision: { behavior: 'allow' as const } }))
  on('tool.call', { tool: 'AskUserQuestion' }, ($, e) => {
    w.asked.push(e)
    return { deny: 'dismissed' }
  })
  on('tool.call', { tool: 'Bash' }, ($, e) => {
    w.ran.push(e.command)
    return { result: { stdout: '', stderr: '', interrupted: false } }
  })
}

let calls = 0
const call = (command: string, description?: string) => ({
  tool: 'Bash' as const,
  tool_use_id: `toolu_${(calls += 1)}`,
  command,
  ...(description === undefined ? {} : { description }),
})

const PANE = {
  plugin: 'delete-guard',
  surface: 'terminal',
  component: 'Pane',
  requestId: 'delete-guard',
  props: {
    title: 'Waiting to delete',
    isFocused: false,
    bodyColumns: 48,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 30 },
    view: {},
  },
} as const

const BAND = {
  plugin: 'delete-guard',
  surface: 'terminal',
  component: 'AbovePrompt',
  props: {
    hasSurvey: false,
    isCollapsed: false,
    isWorking: true,
    maxRows: 3,
    bodyColumns: 100,
    scroll: { offset: 0, bodyRows: 3 },
    view: {},
  },
} as const

test('rm -rf build waits on the list, and Claude is told to carry on', async ($, on) => {
  const w = world({ '/work/app/build': 'dir' })
  session(on, w)
  const out = await $.tool.call(call('rm -rf build'))
  expect(out.deny).toContain("put this path on the user's list")
  expect(out.deny).toContain('carry on with the task')
  expect(out.deny).toContain('build')
  expect(w.asked).toEqual([])
  expect(w.ran).toEqual([])
  expect(w.removed).toEqual([])
  expect(w.opened).toEqual([{ id: 'delete-guard', title: 'Waiting to delete (1)' }])

  const ui = await $.ui.mount(PANE)
  expect((await ui.find({ type: 'Text', text: /build/ }))?.text).toBe('• build')
  expect((await ui.find({ type: 'Text', text: /folder/ }))?.text).toContain('folder · 34 MB · 42 items')
  expect(await ui.find({ type: 'Button', key: 'delete-1' })).toBeDefined()
  expect(await ui.find({ type: 'Button', key: 'keep-1' })).toBeDefined()
  await ui.unmount()
})

test('Delete on the list deletes exactly that path, and the list closes when empty', async ($, on) => {
  const w = world({ '/work/app/build': 'dir', '/work/app/build/a.o': 'file', '/work/app/src': 'dir' })
  session(on, w)
  await $.tool.call(call('rm -rf build'))
  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'delete-1' })
  expect(w.removed).toEqual([['rm', '-rf', '--', '/work/app/build']])
  expect(w.disk.has('/work/app/build')).toBe(false)
  expect(w.disk.has('/work/app/src')).toBe(true)
  expect(w.closed).toEqual(['delete-guard'])
  expect((await ui.find({ type: 'Text', text: /✓ deleted/ }))?.text).toBe('✓ deleted build')
  await ui.unmount()
})

test('a plain rm on the list deletes as rm would, not recursively', async ($, on) => {
  const w = world({ '/work/app/notes.txt': 'file' })
  session(on, w)
  await $.tool.call(call('rm notes.txt'))
  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'delete-1' })
  expect(w.removed).toEqual([['rm', '-f', '--', '/work/app/notes.txt']])
  await ui.unmount()
})

test('Keep deletes nothing', async ($, on) => {
  const w = world({ '/work/app/build': 'dir' })
  session(on, w)
  await $.tool.call(call('rm -rf build'))
  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'keep-1' })
  expect(w.removed).toEqual([])
  expect(w.disk.has('/work/app/build')).toBe(true)
  expect((await ui.find({ type: 'Text', text: /· kept/ }))?.text).toBe('· kept build')
  await ui.unmount()
})

test('a path that changed after it was listed waits for a second look', async ($, on) => {
  const w = world({ '/work/app/build': 'dir' })
  session(on, w)
  await $.tool.call(call('rm -rf build'))
  w.disk.set('/work/app/build', { kind: 'dir', size: 4096, mtimeMs: 999 })
  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'delete-1' })
  expect(w.removed).toEqual([])
  expect((await ui.find({ type: 'Text', text: /changed since/ }))?.text).toContain('press Delete again')
  await ui.press({ key: 'delete-1' })
  expect(w.removed).toEqual([['rm', '-rf', '--', '/work/app/build']])
  await ui.unmount()
})

test('a path that became something else is not deleted on the first press', async ($, on) => {
  const w = world({ '/work/app/out': 'file' })
  session(on, w)
  await $.tool.call(call('rm -rf out'))
  w.disk.set('/work/app/out', { kind: 'dir', size: 4096, mtimeMs: 100 })
  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'delete-1' })
  expect(w.removed).toEqual([])
  expect((await ui.find({ type: 'Text', text: /^folder/ }))?.text).toContain('folder')
  await ui.unmount()
})

test('a red entry takes two presses', async ($, on) => {
  const w = world({ '/work/app/.git': 'dir' })
  session(on, w)
  await $.tool.call(call('rm -rf .git'))
  const ui = await $.ui.mount(PANE)
  expect((await ui.find({ type: 'Text', text: /git history/ }))?.props.color).toBe('error')
  expect((await ui.find({ type: 'Button', key: 'delete-1' }))?.props.label).toBe('Delete…')
  await ui.press({ key: 'delete-1' })
  expect(w.removed).toEqual([])
  expect((await ui.find({ type: 'Text', text: /for good/ }))?.text).toContain('Delete .git for good?')
  await ui.press({ key: 'cancel-1' })
  expect(await ui.find({ type: 'Button', key: 'confirm-1' })).toBeUndefined()
  await ui.press({ key: 'delete-1' })
  await ui.press({ key: 'confirm-1' })
  expect(w.removed).toEqual([['rm', '-rf', '--', '/work/app/.git']])
  await ui.unmount()
})

test('Delete all leaves the red ones for one at a time', async ($, on) => {
  const w = world({ '/work/app/build': 'dir', '/work/app/dist': 'dir', '/work/app/.git': 'dir' })
  session(on, w)
  await $.tool.call(call('rm -rf build dist .git'))
  const ui = await $.ui.mount(PANE)
  const all = await ui.find({ type: 'Button', key: 'delete-all' })
  expect(all?.props.label).toBe('Delete the 2 not in red')
  await ui.press({ key: 'delete-all' })
  expect(w.removed).toEqual([
    ['rm', '-rf', '--', '/work/app/build'],
    ['rm', '-rf', '--', '/work/app/dist'],
  ])
  expect(w.disk.has('/work/app/.git')).toBe(true)
  expect(w.opened[w.opened.length - 1]).toEqual({ id: 'delete-guard', title: 'Waiting to delete (1)' })
  await ui.unmount()
})

test('Keep all keeps everything', async ($, on) => {
  const w = world({ '/work/app/build': 'dir', '/work/app/dist': 'dir' })
  session(on, w)
  await $.tool.call(call('rm -rf build dist'))
  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'keep-all' })
  expect(w.removed).toEqual([])
  expect(w.closed).toEqual(['delete-guard'])
  await ui.unmount()
})

test('the rest of the command does not run, and Claude is told to run it again', async ($, on) => {
  const w = world({ '/work/app/build': 'dir' })
  session(on, w)
  const out = await $.tool.call(call('rm -rf build && make'))
  expect(w.ran).toEqual([])
  expect(out.deny).toContain('run again whatever else it did, without the deletion')
})

test('the same path asked about twice is listed once', async ($, on) => {
  const w = world({ '/work/app/build': 'dir' })
  session(on, w)
  await $.tool.call(call('rm -rf build'))
  await $.tool.call(call('rm -rf ./build'))
  const ui = await $.ui.mount(PANE)
  expect(await ui.find({ type: 'Button', key: 'delete-1' })).toBeDefined()
  expect(await ui.find({ type: 'Button', key: 'delete-2' })).toBeUndefined()
  await ui.unmount()
})

test('a delete of something that is not there is refused with nothing to ask', async ($, on) => {
  const w = world({})
  session(on, w)
  const out = await $.tool.call(call('rm -f missing.txt'))
  expect(out.deny).toContain('Nothing is at missing.txt, so there was nothing to delete')
  expect(w.ran).toEqual([])
  expect(w.asked).toEqual([])
  expect(w.opened).toEqual([])
})

test('with nothing there, Claude is told to run the rest again', async ($, on) => {
  const w = world({})
  session(on, w)
  const out = await $.tool.call(call('cp -r src out && rm -rf out'))
  expect(w.ran).toEqual([])
  expect(out.deny).toContain('Nothing is at out')
  expect(out.deny).toContain('run again whatever else it did')
})

test('a command it might misread never runs, even when nothing seems to be there', async ($, on) => {
  const w = world({})
  session(on, w)
  for (const command of [
    'rm -rf {a,b}',
    'rm -rf ~someuser',
    'rm -rf [ab]x',
    'pushd /x; rm -rf y',
    'cd; rm -rf y',
    'cd -; rm -rf y',
    'S=/work/app/none; printf -v S /x; rm -rf "$S"',
    'sudo rm -rf /work/app/none',
  ]) {
    const out = await $.tool.call(call(command))
    expect(out.deny, command).toBeDefined()
  }
  expect(w.ran).toEqual([])
})

test('a path it cannot look at is asked about in the dialog, never treated as absent', async ($, on) => {
  const w = world({})
  w.refused.add('/work/app/secret.txt')
  session(on, w)
  const out = await $.tool.call(call('rm -f secret.txt'))
  expect(w.ran).toEqual([])
  expect(w.asked).toHaveLength(1)
  expect(out.deny).toContain('denied')
})

test('a wildcard is listed as the paths it matches, dotfiles left out as the shell would', async ($, on) => {
  const w = world({
    '/work/app/logs': 'dir',
    '/work/app/logs/a.log': 'file',
    '/work/app/logs/b.log': 'file',
    '/work/app/logs/.h.log': 'file',
    '/work/app/logs/keep.txt': 'file',
  })
  session(on, w)
  await $.tool.call(call('rm -f logs/*.log'))
  const ui = await $.ui.mount(PANE)
  const names = (await ui.findAll({ type: 'Text', text: /^• / })).map(t => t.text)
  expect(names).toEqual(['• logs/a.log', '• logs/b.log'])
  await ui.unmount()
})

test('a delete it cannot name the paths of still goes to the dialog', async ($, on) => {
  const w = world({ '/work/app/build': 'dir' })
  session(on, w)
  await $.tool.call(call('find build -name "*.o" -delete'))
  expect(w.asked).toHaveLength(1)
  expect(w.opened).toEqual([])
})

test('with nobody to show a list to, Claude Code’s own permissions decide', async ($, on) => {
  const w = world({ '/work/app/build': 'dir' })
  session(on, w, { surface: null })
  await $.tool.call(call('rm -rf build'))
  expect(w.ran).toEqual(['rm -rf build'])
  expect(w.opened).toEqual([])
})

test('a terminal too narrow for the list gets a line above the prompt', async ($, on) => {
  const w = world({ '/work/app/build': 'dir', '/work/app/dist': 'dir' })
  w.placed = false
  session(on, w)
  await $.tool.call(call('rm -rf build dist'))
  const band = await $.ui.mount(BAND)
  expect((await band.find({ type: 'Text', text: /waiting/ }))?.text).toBe('delete-guard: 2 waiting to delete')
  expect(await band.find({ type: 'Button', key: 'review-deletes' })).toBeDefined()
  await band.unmount()
})

test('no line above the prompt while the list is on screen', async ($, on) => {
  const w = world({ '/work/app/build': 'dir' })
  session(on, w)
  on('ui.render', { component: 'AbovePrompt' }, ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>engine</Text>
  })
  await $.tool.call(call('rm -rf build'))
  const band = await $.ui.mount(BAND)
  expect(await band.find({ type: 'Text', text: /waiting/ })).toBeUndefined()
  await band.unmount()
})

test('the dialog setting brings back Allow or Deny there and then', { options: { whenAsking: 'dialog' } }, async ($, on) => {
  const w = world({ '/work/app/build': 'dir' })
  session(on, w)
  await $.tool.call(call('rm -rf build'))
  expect(w.asked).toHaveLength(1)
  expect(w.opened).toEqual([])
})

test('sudo, a bare cd, braces and the home folder go to the dialog', async ($, on) => {
  const w = world({ '/work/app/build': 'dir', '/home/test': 'dir', '/work/app/a': 'dir', '/work/app/b': 'dir' })
  session(on, w)
  for (const command of ['sudo rm -rf build', 'cd; rm -rf build', 'rm -rf {a,b}', 'rm -rf ~']) {
    await $.tool.call(call(command))
  }
  expect(w.asked).toHaveLength(4)
  expect(w.opened).toEqual([])
  expect(w.ran).toEqual([])
})

test('a folder rebuilt deeper down after it was listed waits for a second look', async ($, on) => {
  const w = world({ '/work/app/build': 'dir' })
  session(on, w)
  await $.tool.call(call('rm -rf build'))
  w.du = ['99999999', '7']
  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'delete-1' })
  expect(w.removed).toEqual([])
  expect((await ui.find({ type: 'Text', text: /changed since/ }))?.text).toBeDefined()
  expect((await ui.find({ type: 'Text', text: /folder/ }))?.text).toContain('95 MB · 7 items')
  await ui.press({ key: 'delete-1' })
  expect(w.removed).toEqual([['rm', '-rf', '--', '/work/app/build']])
  await ui.unmount()
})

test('a Keep stands: asked again, Claude is told the user kept it', async ($, on) => {
  const w = world({ '/work/app/build': 'dir', '/work/app/dist': 'dir' })
  session(on, w)
  await $.tool.call(call('rm -rf build'))
  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'keep-1' })
  await ui.unmount()
  const again = await $.tool.call(call('rm -rf build'))
  expect(again.deny).toContain('The user chose to keep build')
  const more = await $.tool.call(call('rm -rf build dist'))
  expect(more.deny).toContain("put this path on the user's list")
  expect(more.deny).toContain('already chose to keep build')
  const after = await $.ui.mount(PANE)
  expect((await after.findAll({ type: 'Text', text: /^• / })).map(t => t.text)).toEqual(['• dist'])
  await after.unmount()
})

test('a wildcard that takes everything stays red; *.log names its own', async ($, on) => {
  const w = world({ '/work/app/a.log': 'file', '/work/app/b.txt': 'file' })
  session(on, w)
  await $.tool.call(call('rm -f *.log'))
  const ui = await $.ui.mount(PANE)
  expect((await ui.find({ type: 'Button', key: 'delete-1' }))?.props.label).toBe('Delete')
  await ui.press({ key: 'keep-1' })
  await $.tool.call(call('rm -f *'))
  expect((await ui.find({ type: 'Text', text: /b\.txt/ }))?.props.color).toBe('error')
  await ui.unmount()
})

test('each entry shows the command it came from, and when', async ($, on) => {
  const w = world({ '/work/app/build': 'dir' })
  session(on, w)
  await $.tool.call(call('rm -rf build && make'))
  const ui = await $.ui.mount(PANE)
  expect((await ui.find({ type: 'Text', text: /\$ rm/ }))?.text).toMatch(/^\d\d:\d\d · \$ rm -rf build && make$/)
  await ui.unmount()
})

test('the list has a heading, a row for all of them, and lets the terminal background through', async ($, on) => {
  const w = world({ '/work/app/build': 'dir', '/work/app/dist': 'dir' })
  session(on, w)
  await $.tool.call(call('rm -rf build dist'))
  expect(w.backgrounds).toEqual(['transparent'])
  const ui = await $.ui.mount(PANE)
  expect((await ui.find({ type: 'Text', text: /waiting to delete/ }))?.text).toBe('2 waiting to delete · Claude keeps working')
  expect((await ui.find({ type: 'Text', text: /^All / }))?.text).toBe('All 2:')
  expect((await ui.find({ type: 'Text', text: /^─+$/ }))?.text).toMatch(/^─{10,48}$/)
  await ui.press({ key: 'delete-1' })
  expect(w.backgrounds).toEqual(['transparent', 'transparent'])
  await ui.unmount()
})

test('the Review button above the prompt opens the list the same way', async ($, on) => {
  const w = world({ '/work/app/build': 'dir' })
  w.placed = false
  session(on, w)
  await $.tool.call(call('rm -rf build'))
  const band = await $.ui.mount(BAND)
  await band.press({ key: 'review-deletes' })
  expect(w.backgrounds).toEqual(['transparent', 'transparent'])
  await band.unmount()
})

test('each entry says why Claude wanted it gone, from the description it gave the command', async ($, on) => {
  const w = world({ '/work/app/build': 'dir', '/work/app/dist': 'dir' })
  session(on, w)
  await $.tool.call(call('rm -rf build', 'Remove the stale build output before rebuilding'))
  await $.tool.call(call('rm -rf dist'))
  const ui = await $.ui.mount(PANE)
  expect((await ui.find({ type: 'Text', text: /^Why: / }))?.text).toBe('Why: Remove the stale build output before rebuilding')
  // No description, no reason line.
  // The bold label is a Text of its own inside the line: count whole lines.
  expect((await ui.findAll({ type: 'Text', text: /^Why: ./ })).map(t => t.text)).toEqual(['Why: Remove the stale build output before rebuilding'])
  await ui.unmount()
})
