import { expect, test } from 'claude-code/testing'
import type { On } from 'claude-code'

type Answer = 'Allow' | 'Deny' | 'dismiss'

// What the engine answers beneath the plugin in a terminal session in /work/app,
// with a fake build folder. Nothing touches the disk.
// `approved`: the tools whose ask the stand-in for Claude Code's own prompt approved.
type Seen = { asked: unknown[]; ran: string[]; logs: string[]; approved: string[] }

const fresh = (): Seen => ({ asked: [], ran: [], logs: [], approved: [] })

function session(on: On, answer: Answer, seen: Seen, options?: { surface?: 'terminal' | null; hold?: Promise<void>; onAsk?: () => void }) {
  on('session.surface', () => ({ value: options?.surface === undefined ? 'terminal' : options.surface }))
  on('session.cwd', () => ({ value: '/work/app' }))
  on('session.root', () => ({ value: '/work/app' }))
  on('env.get', () => ({ value: '/home/test' }))
  on('clock.now', () => ({ value: 1_000 }))
  on('ui.toast', () => ({ value: undefined }))
  on('ui.log', ($, e) => {
    seen.logs.push(e.text)
    return { value: undefined }
  })
  on('fs.exists', () => ({ value: true }))
  on('fs.stat', () => ({ value: { kind: 'dir' as const, size: 0, mtimeMs: 0, isLink: false } }))
  on('process.run', ($, e) => ({
    value: {
      exitCode: 0,
      stdout: e.argv.includes('--inodes') ? '42\t/work/app/build\n' : '35651584\t/work/app/build\n',
      stderr: '',
      isStdoutTruncated: false,
      isStderrTruncated: false,
    },
  }))
  on('tool.check', () => ({ decision: 'ask' }))
  // The testing kit refuses an ask nobody answers; this stands for the person
  // approving Claude Code's own prompt, so what is checked is delete-guard's dialog.
  on('classic.PermissionRequest', ($, e) => {
    seen.approved.push(e.tool_name)
    return { decision: { behavior: 'allow' as const } }
  })
  on('tool.call', { tool: 'AskUserQuestion' }, async ($, e) => {
    seen.asked.push(e)
    options?.onAsk?.()
    await options?.hold
    if (answer === 'dismiss') return { deny: 'dismissed' }
    const question = e.questions[0]?.question ?? ''
    return { result: { questions: e.questions, answers: { [question]: answer } } }
  })
  on('tool.call', { tool: 'Bash' }, ($, e) => {
    seen.ran.push(e.command)
    return { result: { stdout: '', stderr: '', interrupted: false } }
  })
}

const call = (command: string) => ({ tool: 'Bash' as const, tool_use_id: 'toolu_1', command })

// These ask in the dialog, as with the setting `whenAsking: dialog`; the list is in list.test.tsx.
const DIALOG = { options: { whenAsking: 'dialog' } }

test('rm -rf build is not run without a decision: Deny refuses it', DIALOG, async ($, on) => {
  const seen = fresh()
  session(on, 'Deny', seen)
  const out = await $.tool.call(call('rm -rf build'))
  expect(seen.asked).toHaveLength(1)
  expect(seen.ran).toEqual([])
  expect(out.deny).toContain('The user denied this deletion')
})

test('a dismissed dialog counts as Deny', DIALOG, async ($, on) => {
  const seen = fresh()
  session(on, 'dismiss', seen)
  const out = await $.tool.call(call('rm -rf build'))
  expect(seen.ran).toEqual([])
  expect(out.deny).toContain('denied')
})

test('Allow runs the command as written', DIALOG, async ($, on) => {
  const seen = fresh()
  session(on, 'Allow', seen)
  const out = await $.tool.call(call('rm -rf build'))
  expect(out.deny).toBeUndefined()
  expect(seen.ran).toEqual(['rm -rf build'])
  // delete-guard's own allow carried the call: Claude Code's prompt was not needed for it.
  expect(seen.approved.filter(tool => tool === 'Bash')).toEqual([])
})

test('the ask is the engine’s own question, Deny first', DIALOG, async ($, on) => {
  const seen = fresh()
  session(on, 'Deny', seen)
  await $.tool.call(call('rm -rf build'))
  const asked = seen.asked[0] as { questions: { question: string; header: string; options: { label: string }[] }[] }
  const question = asked.questions[0]
  expect(seen.logs).toEqual([])
  expect(question?.question).toBe('Allow deleting build?')
  expect(question?.header).toBe('Delete?')
  expect(question?.options.map(o => o.label)).toEqual(['Deny', 'Allow'])
})

test('commands that delete nothing pass without a question', async ($, on) => {
  const seen = fresh()
  session(on, 'Deny', seen)
  await $.tool.call(call('grep -r "rm -rf" .'))
  expect(seen.asked).toEqual([])
  expect(seen.ran).toEqual(['grep -r "rm -rf" .'])
})

test('a delete under allowPaths runs without asking', async ($, on) => {
  const seen = fresh()
  session(on, 'Deny', seen)
  await $.tool.call(call('rm -rf /tmp/scratch/build'))
  expect(seen.asked).toEqual([])
  expect(seen.ran).toEqual(['rm -rf /tmp/scratch/build'])
})

test('allowPaths never covers a risky target', DIALOG, async ($, on) => {
  const seen = fresh()
  session(on, 'Deny', seen)
  await $.tool.call(call('rm -rf /tmp/x ~'))
  expect(seen.asked).toHaveLength(1)
  expect(seen.ran).toEqual([])
})

test('with nobody to ask, Claude Code’s own permissions decide', DIALOG, async ($, on) => {
  const seen = fresh()
  session(on, 'Deny', seen, { surface: null })
  await $.tool.call(call('rm -rf build'))
  expect(seen.asked).toEqual([])
  expect(seen.ran).toEqual(['rm -rf build'])
})

test('the dialog shows the targets in colour above the engine’s own', DIALOG, async ($, on) => {
  const seen = fresh()
  let release = () => {}
  const hold = new Promise<void>(resolve => {
    release = resolve
  })
  let onAsk = () => {}
  const isAsking = new Promise<void>(resolve => {
    onAsk = resolve
  })
  session(on, 'Deny', seen, { hold, onAsk: () => onAsk() })
  // The engine's own dialog, which the plugin's tree must keep; it sees the props the plugin handed on.
  let drawnQuestions: unknown[] = []
  on('ui.render', { component: 'AskUserQuestion' }, ($, e) => {
    drawnQuestions = e.props.questions
    return { type: 'engine' as const, ref: 0 }
  })
  const running = $.tool.call(call('rm -rf ~ build'))
  await isAsking
  const asked = seen.asked[0] as { questions: unknown[] }
  const ui = await $.ui.mount({
    plugin: 'delete-guard',
    surface: 'terminal',
    component: 'AskUserQuestion',
    props: { tool: 'AskUserQuestion', questions: asked.questions },
  })
  expect((await ui.find({ type: 'Text', text: /risky delete/ }))?.props.color).toBe('error')
  expect((await ui.findAll({ type: 'Text', text: /your home folder/ })).some(t => t.props.color === 'error')).toBe(true)
  expect(JSON.stringify(await ui.drawn())).toContain('"type":"engine"')
  const options = (drawnQuestions[0] as { options: { label: string; description?: string; preview?: string }[] }).options
  expect(options.map(o => o.label)).toEqual(['Deny', 'Allow'])
  expect(options[1]?.description).toContain('cannot be brought back')
  expect(options[1]?.preview).toContain('$ rm -rf ~ build')
  expect(options[1]?.preview).toContain('✖ ~')
  expect(options[1]?.preview).toContain('folder · 34 MB · 42 items')
  release()
  await running
  expect(seen.ran).toEqual([])
})

test('a delete into /tmp through a variable set on the same line runs without asking', async ($, on) => {
  const seen = fresh()
  session(on, 'Deny', seen)
  const command = 'S=/tmp/scratch/dg-test; rm "$S/two.txt"'
  const out = await $.tool.call(call(command))
  expect(seen.asked).toEqual([])
  expect(out.deny).toBeUndefined()
  expect(seen.ran).toEqual([command])
})

test('a variable it cannot be sure of is still asked about, in the dialog even by default', async ($, on) => {
  const seen = fresh()
  session(on, 'Deny', seen)
  await $.tool.call(call('true && S=/tmp/x; rm -rf "$S/y"'))
  expect(seen.asked).toHaveLength(1)
  expect(seen.ran).toEqual([])
})

test('a variable that points outside /tmp is still asked about', DIALOG, async ($, on) => {
  const seen = fresh()
  session(on, 'Deny', seen)
  await $.tool.call(call('S=/work/app/build; rm -rf "$S"'))
  expect(seen.asked).toHaveLength(1)
  expect(seen.ran).toEqual([])
})

test('a script that only mentions unlink runs without asking', async ($, on) => {
  const seen = fresh()
  session(on, 'Deny', seen)
  const command = `python3 -c "for w in ['rm/', 'delete', 'unlink', 'remove']: print(w)"`
  await $.tool.call(call(command))
  expect(seen.asked).toEqual([])
  expect(seen.ran).toEqual([command])
})

test('a script whose variable the outer shell fills in first is still asked about, in the dialog even by default', async ($, on) => {
  const seen = fresh()
  session(on, 'Deny', seen)
  await $.tool.call(call('bash -c "S=/tmp/x; rm -rf $S/y"'))
  expect(seen.asked).toHaveLength(1)
  expect(seen.ran).toEqual([])
})
