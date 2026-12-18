import { describe, expect, test } from 'claude-code/testing'

import { isDestructiveMcp, previewOf, questionFor } from '../hooks/ask'
import { detectDeletes } from '../hooks/detect'
import { dangerOf, globToRegExp, isAllowedWithoutAsking, parseAllowPaths, resolveTarget, splitGlob } from '../hooks/targets'

const kinds = (command: string) => detectDeletes(command).map(op => op.kind)
const paths = (command: string) => detectDeletes(command).flatMap(op => op.targets.map(t => t.path))

describe('finds deletions', () => {
  test('rm in its usual forms', () => {
    expect(paths('rm -rf build')).toEqual(['build'])
    expect(detectDeletes('rm -rf build')[0]?.isRecursive).toBe(true)
    expect(detectDeletes('rm notes.txt')[0]?.isRecursive).toBe(false)
    expect(paths('rm -f a.log b.log')).toEqual(['a.log', 'b.log'])
    expect(paths('rm -- -weird-name')).toEqual(['-weird-name'])
    expect(paths('rm "my file.txt"')).toEqual(['my file.txt'])
    expect(paths("rm 'it''s.txt'")).toEqual(['its.txt'])
  })

  test('through wrappers, paths and escapes', () => {
    for (const command of [
      'sudo rm -rf /var/log/app',
      'sudo -u www rm -rf /var/log/app',
      '/bin/rm -rf /var/log/app',
      '\\rm -rf /var/log/app',
      'command rm -rf /var/log/app',
      'env FOO=1 rm -rf /var/log/app',
      'FOO=1 rm -rf /var/log/app',
      'nohup rm -rf /var/log/app &',
      'timeout 10 rm -rf /var/log/app',
      'nice -n 5 rm -rf /var/log/app',
      'if true; then rm -rf /var/log/app; fi',
    ]) {
      expect(paths(command)).toEqual(['/var/log/app'])
    }
  })

  test('in chains, pipes and subshells', () => {
    expect(paths('npm test && rm -rf coverage')).toEqual(['coverage'])
    expect(paths('make || rm -f out; echo done')).toEqual(['out'])
    expect(paths('(cd /x && rm y)')).toEqual(['y'])
    expect(paths('echo $(rm -rf cache)')).toEqual(['cache'])
    expect(paths('echo `rm stale.pid`')).toEqual(['stale.pid'])
    expect(paths('rm a\nrm b')).toEqual(['a', 'b'])
  })

  test('remembers a cd earlier in the command', () => {
    const [op] = detectDeletes('cd dist && rm -rf *')
    expect(op?.cd).toBe('dist')
    expect(op?.targets[0]).toMatchObject({ path: '*', isGlob: true })
  })

  test('nested shells and eval', () => {
    expect(paths("bash -c 'rm -rf build'")).toEqual(['build'])
    expect(paths('sh -lc "rm x"')).toEqual(['x'])
    expect(paths('eval "rm -rf tmp"')).toEqual(['tmp'])
    expect(paths('cat <<EOF | bash\nrm -rf x\nEOF')).toEqual(['x'])
  })

  test('the other deleting commands', () => {
    expect(kinds('rmdir empty/')).toEqual(['rmdir'])
    expect(kinds('unlink old-link')).toEqual(['unlink'])
    expect(kinds('shred -u secret.key')).toEqual(['shred'])
    expect(kinds('shred -n 3 secret.key')).toEqual(['shred'])
    expect(kinds('srm -r private')).toEqual(['srm'])
    expect(kinds('trash-put a b')).toEqual(['trash-put'])
    expect(kinds('trash old')).toEqual(['trash'])
    expect(kinds('gio trash ~/x')).toEqual(['gio trash'])
    expect(kinds('trash-empty')).toEqual(['empty trash'])
    expect(paths('kioclient5 move ~/x ~/y trash:/')).toEqual(['~/x', '~/y'])
    expect(paths('mv junk.txt /dev/null')).toEqual(['junk.txt'])
  })

  test('find, xargs, git and rsync', () => {
    expect(detectDeletes("find . -name '*.pyc' -delete")[0]).toMatchObject({ kind: 'find -delete', targets: [{ path: '.' }] })
    expect(detectDeletes('find /tmp/x -type f -exec rm {} +')[0]?.kind).toBe('find -exec rm')
    expect(detectDeletes('find -name x -delete')[0]?.targets[0]?.path).toBe('.')
    expect(detectDeletes('ls *.log | xargs rm -f')[0]).toMatchObject({ kind: 'xargs rm', isOpaque: true })
    expect(detectDeletes('find . -print0 | xargs -0 -n 10 rm')[0]?.kind).toBe('xargs rm')
    expect(kinds('git clean -fdx')).toEqual(['git clean -fdx'])
    expect(paths('git -C repo clean -f -- build')).toEqual(['build'])
    expect(paths('git rm -r old/')).toEqual(['old/'])
    expect(paths('rsync -av --delete src/ backup/')).toEqual(['backup/'])
    expect(paths('rsync -a -e ssh --remove-source-files a b host:dst')).toEqual(['a', 'b'])
  })

  test('script one-liners', () => {
    expect(paths(`python3 -c "import shutil; shutil.rmtree('build')"`)).toEqual(['build'])
    expect(paths(`node -e "require('fs').rmSync('dist', {recursive: true})"`)).toEqual(['dist'])
    expect(paths(`perl -e 'unlink "x.txt"'`)).toEqual(['x.txt'])
    expect(paths(`python3 -c "from pathlib import Path; Path('a.db').unlink()"`)).toEqual(['a.db'])
    expect(detectDeletes(`python3 -c "import os; os.system('rm -rf cache')"`)).toHaveLength(1)
    expect(paths("python3 - <<'EOF'\nimport os\nos.remove('a.txt')\nEOF")).toEqual(['a.txt'])
  })

  test('remote and container deletions', () => {
    expect(detectDeletes("ssh -p 22 server 'rm -rf /srv/app'")[0]?.targets[0]).toMatchObject({ path: '/srv/app', remote: 'server' })
    expect(detectDeletes('docker exec odoo18 rm -rf /var/lib/odoo/x')[0]?.targets[0]?.remote).toBe('docker:odoo18')
  })

  test('variables', () => {
    expect(detectDeletes('for f in *.tmp; do rm "$f"; done')[0]?.targets[0]).toMatchObject({ path: '$f', isVariable: true })
    expect(detectDeletes('rm -rf "$HOME/old"')[0]?.targets[0]?.isVariable).toBe(false)
    expect(detectDeletes('rm -rf "$1/x"')[0]?.targets[0]?.isVariable).toBe(true)
    expect(detectDeletes('rm -rf "$@"')[0]?.targets[0]?.isVariable).toBe(true)
  })

  test('fills in a variable set earlier in the same command', () => {
    expect(paths('S=/tmp/x; rm "$S/two.txt"')).toEqual(['/tmp/x/two.txt'])
    expect(detectDeletes('S=/tmp/x; rm "$S/two.txt"')[0]?.targets[0]?.isVariable).toBe(false)
    expect(paths('set -e; C=/tmp/a; T=/tmp/b\nrm -rf "$C"; mkdir -p "$C/src"')).toEqual(['/tmp/a'])
    expect(paths('S=/tmp/x D=$S/y; rm -rf $D')).toEqual(['/tmp/x/y'])
    expect(paths('export D=/tmp/q && rm -f ${D}/f')).toEqual(['/tmp/q/f'])
    expect(paths('D=$HOME/scratch; rm -rf "$D/x"')).toEqual(['$HOME/scratch/x'])
    expect(paths('S=/tmp/x; mkdir -p $S && touch $S/a && rm $S/a')).toEqual(['/tmp/x/a'])
    expect(detectDeletes('D=/tmp/x; cd $D && rm -rf build')[0]?.cd).toBe('/tmp/x')
    // Set before a block and not changed in it: still known inside.
    expect(paths('S=/tmp/x; if [ -d "$S" ]; then rm -rf "$S/y"; fi')).toEqual(['/tmp/x/y'])
    expect(paths('S=/tmp/x; rm -rf "$(echo hi)" $S/y')).toEqual(['$(echo hi)', '/tmp/x/y'])
    // A script the inner shell gets as written, and one the outer shell filled in.
    expect(paths(`bash -c 'S=/tmp/x; rm -rf "$S/y"'`)).toEqual(['/tmp/x/y'])
    expect(paths('S=/tmp/a; bash -c "rm -rf $S/y"')).toEqual(['/tmp/a/y'])
    expect(paths('echo $(S=/tmp/x; rm -rf $S/y)')).toEqual(['/tmp/x/y'])
  })

  test('a process number or exit status is not a variable path', () => {
    expect(detectDeletes('rm -f /tmp/x.$$')[0]?.targets[0]?.isVariable).toBe(false)
    expect(detectDeletes('rm -f /tmp/run-$$-$?.log')[0]?.targets[0]?.isVariable).toBe(false)
  })

  test('leaves a variable unknown when the shell may hold something else', () => {
    for (const command of [
      'rm -rf "$S/y"',
      'S=/tmp/x rm -rf "$S/y"',
      'S=$(mktemp -d); rm -rf "$S/y"',
      'S=`mktemp -d`; rm -rf "$S/y"',
      'S=$OTHER/x; rm -rf "$S/y"',
      "S='/tmp/a b'; rm -rf $S/y",
      'S=/tmp/*; rm -rf $S/y',
      'true && S=/tmp/x; rm -rf "$S/y"',
      'false || S=/tmp/x; rm -rf "$S/y"',
      'echo hi | S=/tmp/x; rm -rf "$S/y"',
      'S=/tmp/x & rm -rf "$S/y"',
      '(S=/tmp/x); rm -rf "$S/y"',
      'S=/tmp/x; for f in a b; do rm -rf "$S/y"; S=/home/me; done',
      'S=/tmp/x; if true; then S=/home/me; fi; rm -rf "$S/y"',
      'S=/tmp/x; f() { S=/home/me; }; f; rm -rf "$S/y"',
      'S=/tmp/x; while read S; do :; done < list; rm -rf "$S/y"',
      'S=/tmp/x; read S; rm -rf "$S/y"',
      'S=/tmp/x; unset S; rm -rf "$S/y"',
      'S=/tmp/x; source ./env.sh; rm -rf "$S/y"',
      'S=/tmp/x; eval "$X"; rm -rf "$S/y"',
      'S=/tmp/x; declare -n S=OTHER; rm -rf "$S/y"',
      'S=/tmp/x; S+=/more; rm -rf "$S/y"',
      'IFS=/; S=/tmp/x; rm -rf $S/y',
      'S=/tmp/x; rm -rf $S[1]',
      'S=/tmp/x; rm -rf $S:h',
      'S=/tmp/x; rm -rf $SS/y',
      // The outer shell fills in $S before the inner script sets it.
      'bash -c "S=/tmp/x; rm -rf $S/y"',
      'eval "S=/tmp/x; rm -rf $S/y"',
      'sudo sh -c "D=/tmp/x; rm -rf $D/*"',
      'bash <<EOF\nS=/tmp/x\nrm -rf $S/y\nEOF',
      'ssh host "S=/tmp/x; rm -rf $S/y"',
    ]) {
      const targets = detectDeletes(command).flatMap(op => op.targets)
      expect(targets.length > 0 && targets.every(t => t.isVariable)).toBe(true)
    }
  })

  test('never fills in a $ the shell takes literally', () => {
    expect(detectDeletes("S=/tmp/x; rm -rf '$S/y'")[0]?.targets[0]).toMatchObject({ path: '$S/y', isVariable: true })
    expect(detectDeletes('S=/tmp/x; rm -rf \\$S/y')[0]?.targets[0]).toMatchObject({ path: '$S/y', isVariable: true })
    expect(detectDeletes('S=/tmp/x; rm -rf "\\$S/y"')[0]?.targets[0]).toMatchObject({ path: '$S/y', isVariable: true })
    expect(detectDeletes("S='$HOME'; rm -rf \"$S/y\"")[0]?.targets[0]?.isVariable).toBe(true)
  })

  test('script one-liners that call a program to delete', () => {
    expect(detectDeletes(`python3 -c "import subprocess; subprocess.run(['rm', '-rf', 'build'])"`)).toHaveLength(1)
    expect(detectDeletes(`python3 -c "import subprocess; cmd = ['rm', '-rf', d]; subprocess.run(cmd)"`)).toHaveLength(1)
    expect(detectDeletes(`python3 -c "import subprocess; subprocess.run(['sudo', 'rm', '-rf', d])"`)).toHaveLength(1)
    expect(detectDeletes(`node -e "require('child_process').spawnSync('rm', ['-rf', 'x'])"`)).toHaveLength(1)
    expect(paths(`php -r "unlink('a.txt');"`)).toEqual(['a.txt'])
    expect(paths(`perl -e 'rmdir "old"'`)).toEqual(['old'])
    expect(paths(`perl -e 'unlink "a.txt", "b.txt"'`)).toEqual(['a.txt'])
    expect(paths(`python3 -c "import os; os.remove('a.txt')"`)).toEqual(['a.txt'])
    expect(paths(`ruby -e "require 'fileutils'; FileUtils.rm_rf 'tmp'"`)).toEqual(['tmp'])
  })

  test('a shell rm inside a script counts when the script runs commands', () => {
    expect(detectDeletes(`python3 -c "import os; os.system('rm -rf cache')"`)).toHaveLength(1)
    expect(detectDeletes(`node -e "require('child_process').execSync('rm -rf dist')"`)).toHaveLength(1)
    expect(detectDeletes("perl -e 'print `rm -rf cache`'")).toHaveLength(1)
    expect(detectDeletes('ruby -e "%x(rm -rf cache)"')).toHaveLength(1)
    expect(detectDeletes("python3 - <<'EOF'\nimport subprocess\nsubprocess.run('rm -rf build', shell=True)\nEOF")).toHaveLength(1)
  })

  test('a bare rm in a script is not a call: no made-up target', () => {
    const ops = detectDeletes(`python3 -c "import os; os.system('rm \\\`cat list\\\`')"`)
    expect(ops.flatMap(op => op.targets.map(t => t.path))).toEqual([])
  })
})

describe('leaves alone what does not delete', () => {
  for (const command of [
    'grep rm file.txt',
    'grep -r "rm -rf" .',
    'echo "rm -rf /"',
    "printf 'rm -rf x\\n'",
    'npm run format',
    'git rm --cached secrets.env',
    'man rm',
    'which rm',
    'command -v rm',
    "alias rm='rm -i'",
    'docker rm container1',
    "find . -name '*.log'",
    'rsync -av a/ b/',
    'mv a b',
    'cat rm.txt',
    'ls -la # then rm -rf everything',
    'cat <<EOF > note.md\nrm -rf x\nEOF',
    'trash-list',
    'git clean -nd',
    'git clean -fdn',
    `python3 -c "print('hello')"`,
    // Scripts that only mention a deleting name, in quotes.
    `python3 -c "for w in ['rm/', 'delete', 'unlink', 'remove']: print(w)"`,
    `python3 -c "x = 'rmdir'"`,
    `node -e "console.log(\\"unlink\\")"`,
    // Scripts that write example commands as text, and run none.
    `python3 -c "print('to clean up, run: rm -rf build')"`,
    "python3 - <<'EOF'\nimport re\np='tests/x.test.ts'\ns=open(p).read()\ns+=\"expect(codeCell('rm `cat list`')).toBe('x')\\nexpect(card).toContain('rm -rf build && make')\"\nopen(p,'w').write(s)\nEOF",
    `node -e "console.log('rm -rf node_modules to start over')"`,
    // The read-only script that stopped a session for four minutes.
    "python3 -I -c \"\nimport json\nd=json.load(open('/home/me/notes/queue.json'))\nitems=d if isinstance(d,list) else d.get('queue',d.get('items',[]))\nfor it in items:\n    s=json.dumps(it, ensure_ascii=False)\n    if any(w in s.lower() for w in ['rm/','delete','unlink','remove']):\n        print(s[:900]); print('---')\n\"",
    'ls 2>/dev/null',
    'echo hi > rm',
    'kubectl delete pod x',
  ]) {
    test(command.replace(/\n/g, '⏎'), () => {
      expect(detectDeletes(command)).toEqual([])
    })
  }
})

describe('targets', () => {
  const place = { home: '/home/me', cwd: '/home/me/proj', root: '/home/me/proj' }

  test('resolves against the cwd, a cd and home', () => {
    const [op] = detectDeletes('cd dist && rm -rf ../build ~/x "$HOME/y"')
    const resolved = op === undefined ? [] : op.targets.map(t => resolveTarget(t, op, place).absolute)
    expect(resolved).toEqual(['/home/me/proj/build', '/home/me/x', '/home/me/y'])
  })

  test('flags what deserves a second look', () => {
    expect(dangerOf('/', false, place)).toBe('the whole filesystem')
    expect(dangerOf('/home/me', false, place)).toBe('your home folder')
    expect(dangerOf('/home/me/proj', false, place)).toBe('the project root')
    expect(dangerOf('/home', false, place)).toBe('a folder that holds your home')
    expect(dangerOf('/etc/hosts', false, place)).toBe('a system folder')
    expect(dangerOf('/home/me/proj/.git', false, place)).toBe('git history')
    expect(dangerOf('/home/me/.ssh', false, place)).toBe('settings or keys in your home')
    expect(dangerOf('/home/me/*', true, place)).toBe('a wildcard over a whole folder')
    expect(dangerOf('/home/me/proj/build', false, place)).toBe(null)
    expect(dangerOf('/home/me/proj/*.log', true, place)).toBe('a wildcard over a whole folder')
    expect(dangerOf('/home/me/proj/build/*.o', true, place)).toBe(null)
  })

  test('allowPaths globs', () => {
    expect(globToRegExp('/tmp/**', '/h').test('/tmp/a/b')).toBe(true)
    expect(globToRegExp('/tmp/**', '/h').test('/tmpfoo')).toBe(false)
    expect(globToRegExp('~/scratch/*.log', '/h').test('/h/scratch/x.log')).toBe(true)
    expect(globToRegExp('~/scratch/*.log', '/h').test('/h/scratch/a/x.log')).toBe(false)
    const allow = parseAllowPaths('/tmp/**, ~/scratch/**', '/home/me')
    const [op] = detectDeletes('rm -rf /tmp/build ~/scratch/x')
    const resolved = op === undefined ? [] : op.targets.map(t => resolveTarget(t, op, place))
    expect(op !== undefined && isAllowedWithoutAsking(op, resolved, allow)).toBe(true)
    const [opaque] = detectDeletes('ls | xargs rm')
    expect(opaque !== undefined && isAllowedWithoutAsking(opaque, [], allow)).toBe(false)
  })

  const allowedSilently = (command: string) => {
    const allow = parseAllowPaths('/tmp/**', place.home)
    const ops = detectDeletes(command)
    return ops.length > 0 && ops.every(op => isAllowedWithoutAsking(op, op.targets.map(t => resolveTarget(t, op, place)), allow))
  }

  test('a delete into /tmp through a variable runs without asking', () => {
    expect(allowedSilently('S=/tmp/scratch/dg-test; rm "$S/two.txt"')).toBe(true)
    expect(allowedSilently('D=/tmp/x; cd $D && rm -rf build')).toBe(true)
    expect(allowedSilently('S=/tmp/x; rm -rf "$S/../../home/me"')).toBe(false)
    expect(allowedSilently('S=/home/me/proj; rm -rf "$S/build"')).toBe(false)
    expect(allowedSilently('true && S=/tmp/x; rm -rf "$S/y"')).toBe(false)
    expect(allowedSilently('rm -rf "$S/y"')).toBe(false)
  })

  test('a cd into a folder held in a variable leaves relative paths unknown', () => {
    const [op] = detectDeletes('cd "$D" && rm -rf build /tmp/abs')
    const resolved = op === undefined ? [] : op.targets.map(t => resolveTarget(t, op, place))
    expect(resolved.map(r => r.absolute)).toEqual([null, '/tmp/abs'])
    expect(resolved[0]?.shown).toBe('$D/build')
    expect(allowedSilently('cd "$D" && rm -rf build')).toBe(false)
  })

  test('splits a glob into its folder and name pattern', () => {
    const glob = splitGlob('/home/me/proj/*.log')
    expect(glob?.dir).toBe('/home/me/proj')
    expect(glob?.pattern.test('a.log')).toBe(true)
    expect(glob?.pattern.test('a.txt')).toBe(false)
    expect(splitGlob('/home/*/x')).toBe(null)
  })
})

describe('the ask', () => {
  const ask = {
    id: '1',
    question: '',
    command: 'rm -rf ~ build',
    kinds: ['rm'],
    targets: [
      { shown: '~', info: 'folder · 1.2 GB', danger: 'your home folder' },
      { shown: 'build', info: 'folder · 34 MB', danger: null },
    ],
    hidden: 0,
    isOpaque: false,
    isDangerous: true,
  }

  test('a question that names the targets and says it is risky', () => {
    expect(questionFor(ask)).toBe('Allow deleting (RISKY) ~, build?')
    expect(questionFor({ ...ask, targets: [], isOpaque: true })).toBe('Allow this command to delete files it does not name?')
  })

  test('a preview that marks the risky ones', () => {
    const preview = previewOf(ask)
    expect(preview).toContain('$ rm -rf ~ build')
    expect(preview).toContain('✖ ~')
    expect(preview).toContain('← your home folder')
    expect(preview).toContain('• build')
  })

  test('MCP tools that delete, by name', () => {
    expect(isDestructiveMcp('mcp__fs__delete_file')).toBe(true)
    expect(isDestructiveMcp('mcp__claude_ai_Gmail__trash_message')).toBe(true)
    expect(isDestructiveMcp('mcp__stitch__delete_project')).toBe(true)
    expect(isDestructiveMcp('mcp__x__remove-item')).toBe(true)
    expect(isDestructiveMcp('mcp__claude_ai_Notion__notion-search')).toBe(false)
    expect(isDestructiveMcp('mcp__x__list_drops')).toBe(false)
    expect(isDestructiveMcp('Bash')).toBe(false)
  })
})
