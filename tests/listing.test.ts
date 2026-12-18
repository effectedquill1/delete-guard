import { expect, test } from 'claude-code/testing'

import { detectDeletes, isPlainForList } from '../hooks/detect'
import { argvFor, keptReason, listable, listedReason, matchesGlob, nothingThereReason } from '../hooks/list'
import { resolveTarget } from '../hooks/targets'
import { cardMarkdown, codeCell, escapeCell, headingMarkdown } from '../hooks/cards'
import type { ListedDelete } from '../types'

const place = { home: '/home/test', cwd: '/work/app', root: '/work/app' }

function listOf(command: string) {
  const ops = detectDeletes(command)
  return listable(
    ops,
    ops.map(op => op.targets.map(target => resolveTarget(target, op, place))),
  )
}

test('paths read where the shell would put them can go on the list', () => {
  for (const command of ['rm -rf build', 'cd build && rm -rf out', 'pushd /x; rm -rf y', 'S=/work/app/x; rm -rf "$S"', 'rm -rf build && make', 'echo hi; rm a', 'nohup rm -rf old']) {
    expect(isPlainForList(command), command).toBe(true)
  }
})

test('folder moves, expansions and other users it does not follow go to the dialog', () => {
  for (const command of [
    'cd; rm -rf y',
    'cd -; rm -rf y',
    'popd; rm -rf y',
    'cd -P x; rm y',
    'cd ~bob && rm x',
    'rm -rf {a,b}',
    'rm -rf a{1..3}',
    'rm -rf ~someuser',
    'sudo rm -rf /opt/x',
    'doas rm x',
    'env sudo rm x',
    'bash -c "cd; rm -rf y"',
    'rm -rf $(cat list)',
    'echo $(date); rm x',
    'cat <<EOF\nx\nEOF\nrm y',
    'eval "rm -rf x"',
  ]) {
    expect(isPlainForList(command), command).toBe(false)
  }
})

test('plain rm, rmdir and unlink of named paths can wait on the list', () => {
  expect(listOf('rm -rf build ~/old')).toEqual([
    { absolute: '/work/app/build', isGlob: false, how: 'rm -r', danger: null },
    { absolute: '/home/test/old', isGlob: false, how: 'rm -r', danger: null },
  ])
  expect(listOf('rmdir empty')?.[0]?.how).toBe('rmdir')
  expect(listOf('unlink a.txt')?.[0]?.how).toBe('unlink')
  expect(listOf('rm -f logs/*.log')?.[0]).toEqual({ absolute: '/work/app/logs/*.log', isGlob: true, how: 'rm', danger: null })
})

test('a delete whose paths it cannot name goes to the dialog', () => {
  for (const command of [
    'find . -name "*.o" -delete',
    'git clean -fdx',
    'xargs rm < list.txt',
    'ssh host rm -rf /srv/x',
    'rm -rf "$UNKNOWN/x"',
    'python3 -c "import os; os.remove(\'a\')"',
    'cd "$D" && rm -rf out',
    'rm -rf ~',
    'rm -rf /usr/lib/x',
    'rm -rf /work/app',
    'rm -f [!a]x',
  ]) {
    expect(listOf(command), command).toBeNull()
  }
})

test('each way of deleting is run as the command would have, names after --', () => {
  expect(argvFor('rm -r', '/w/-x')).toEqual(['rm', '-rf', '--', '/w/-x'])
  expect(argvFor('rm', '/w/a')).toEqual(['rm', '-f', '--', '/w/a'])
  expect(argvFor('rmdir', '/w/d')).toEqual(['rmdir', '--', '/w/d'])
  expect(argvFor('unlink', '/w/a')).toEqual(['unlink', '--', '/w/a'])
})

test('a wildcard skips dotfiles unless its pattern starts with a dot', () => {
  expect(matchesGlob('.env', /^.*$/, '*')).toBe(false)
  expect(matchesGlob('.env', /^\..*$/, '.*')).toBe(true)
  expect(matchesGlob('a.log', /^.*\.log$/, '*.log')).toBe(true)
})

test('Claude is told the paths are listed, to rerun the rest and not to stop', () => {
  const reason = listedReason(['build', 'dist'])
  expect(reason).toContain('these 2 paths')
  expect(reason).toContain('build, dist')
  expect(reason).toContain("don't stop to ask")
  expect(listedReason(['a', 'b', 'c', 'd', 'e', 'f', 'g'])).toContain('and 2 more')
})

test('Claude is told what the person kept, and that a missing path had nothing to delete', () => {
  expect(listedReason(['build'], ['dist'])).toContain('already chose to keep dist')
  expect(keptReason(['build'])).toContain('The user chose to keep build')
  expect(keptReason(['build'])).toContain('unless the user asks you to again')
  expect(nothingThereReason(['out'])).toContain('Nothing is at out, so there was nothing to delete')
  expect(nothingThereReason(['out'])).toContain('Nothing else in it ran either')
})

const ENTRY: ListedDelete = {
  id: '1',
  path: '/work/app/build',
  shown: 'build',
  how: 'rm -r',
  kind: 'dir',
  mtimeMs: 100,
  why: 'Remove the stale build output',
  info: 'folder · 34 MB · 42 items',
  danger: null,
  command: 'rm -rf build && make',
  at: 0,
  status: 'waiting',
}

test('a card is a one-column table: the path, what it is, why, and where it came from', () => {
  expect(cardMarkdown(ENTRY, '12:02')).toBe(
    [
      '| • build |',
      '|:--|',
      '| folder · 34 MB · 42 items |',
      '| **Why:** Remove the stale build output |',
      '| 12:02 · `rm -rf build && make` |',
    ].join('\n'),
  )
})

test('a risky card says why, and a card with no reason leaves the row out', () => {
  const card = cardMarkdown({ ...ENTRY, why: undefined, danger: 'git history', shown: '.git', note: 'changed since it was listed' }, '09:00')
  expect(card.split('\n')[0]).toBe('| ⚠ .git |')
  expect(card).not.toContain('Why:')
  expect(card).toContain('| **Risky:** git history |')
  expect(card).toContain('| **Note:** changed since it was listed |')
})

test('what Claude wrote cannot break the card: pipes, stars, newlines and backticks are kept as text', () => {
  expect(escapeCell('a | b *c* _d_\ne')).toBe('a \\| b \\*c\\* \\_d\\_ e')
  expect(codeCell('rm -rf x | tee log')).toBe('`rm -rf x \\| tee log`')
  expect(codeCell('rm `cat list`')).toBe('`` rm `cat list` ``')
  const card = cardMarkdown({ ...ENTRY, why: 'one | two\nthree' }, '12:02')
  expect(card.split('\n')).toHaveLength(5)
  expect(card).toContain('**Why:** one \\| two three')
})

test('the heading says how many wait and that Claude carries on', () => {
  expect(headingMarkdown(3)).toBe('**3 waiting to delete** · Claude keeps working')
})
