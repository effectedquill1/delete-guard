// Finds the deletions a shell command would make, without running anything.
// Best effort by design: it reads the command the way a careful person would
// (quotes, chains, wrappers like sudo, nested `bash -c`), and errs toward
// reporting a deletion when one is plausible.

export type Target = {
  // As written in the command, quotes removed.
  path: string
  isGlob: boolean
  // Holds a shell variable other than $HOME, so it can't be resolved here.
  isVariable: boolean
  // The host for a deletion run over ssh, the container for docker exec.
  remote: string | null
}

export type DeleteOp = {
  // What deletes: `rm`, `find -delete`, `git clean`, `python -c`, ...
  kind: string
  // The simple command it came from, as words joined by spaces.
  command: string
  targets: Target[]
  isRecursive: boolean
  // The paths come from somewhere the command does not show (stdin, a script).
  isOpaque: boolean
  // The directory a `cd` earlier in the same command moved to, as written.
  cd: string | null
}

// `hasLiteralDollar`: a `$` in it came from single quotes or a backslash, so the
// shell will not expand it and no variable may be filled in. `hasExpansion`: the
// shell expands something in it (a `$` outside single quotes, a backtick) before
// the command sees it, so a script it holds runs with those parts already replaced.
type Word = { text: string; hasGlob: boolean; hasLiteralDollar?: boolean; hasExpansion?: boolean }
type Token = { kind: 'word'; word: Word } | { kind: 'op'; text: string }

type Tokens = { tokens: Token[]; nested: string[]; heredocs: string[] }

const OPS = ['&&', '||', '|&', ';;', ';', '|', '&', '(', ')', '\n']

// Splits `src` into words and operators the way a POSIX shell does, closely
// enough: quotes, escapes, comments, redirections, here-documents. The bodies of
// `$(...)` and backticks come back in `nested`, here-document bodies in `heredocs`.
export function tokenize(src: string): Tokens {
  const tokens: Token[] = []
  const nested: string[] = []
  const heredocs: string[] = []
  const pendingHeredocs: { delimiter: string; isDashed: boolean }[] = []
  let text = ''
  let hasWord = false
  let hasGlob = false
  let hasLiteralDollar = false
  let hasExpansion = false
  let isRedirectTarget = false
  let i = 0

  const endWord = () => {
    if (!hasWord) return
    if (isRedirectTarget) isRedirectTarget = false
    else {
      const word: Word = { text, hasGlob }
      if (hasLiteralDollar) word.hasLiteralDollar = true
      if (hasExpansion) word.hasExpansion = true
      tokens.push({ kind: 'word', word })
    }
    text = ''
    hasWord = false
    hasGlob = false
    hasLiteralDollar = false
    hasExpansion = false
  }

  // Reads a $( ... ) or ` ... ` body starting after its opener; returns the index after its closer.
  const readSubstitution = (start: number, closer: ')' | '`'): number => {
    let depth = 1
    let j = start
    let quote: string | null = null
    while (j < src.length) {
      const c = src[j]
      if (quote !== null) {
        if (c === '\\' && quote === '"') j += 1
        else if (c === quote) quote = null
      } else if (c === '\\') {
        j += 1
      } else if (c === "'" || c === '"') {
        quote = c
      } else if (closer === ')' && c === '(') {
        depth += 1
      } else if (c === closer) {
        depth -= 1
        if (depth === 0) break
      }
      j += 1
    }
    nested.push(src.slice(start, j))
    return j + 1
  }

  while (i < src.length) {
    const c = src[i] ?? ''

    if (c === '\\') {
      if (src[i + 1] === '\n') {
        i += 2
        continue
      }
      text += src[i + 1] ?? ''
      if (src[i + 1] === '$') hasLiteralDollar = true
      hasWord = true
      i += 2
      continue
    }

    if (c === "'") {
      const end = src.indexOf("'", i + 1)
      const quoted = src.slice(i + 1, end === -1 ? src.length : end)
      text += quoted
      if (quoted.includes('$')) hasLiteralDollar = true
      hasWord = true
      i = end === -1 ? src.length : end + 1
      continue
    }

    if (c === '$' && src[i + 1] === "'") {
      const end = src.indexOf("'", i + 2)
      const quoted = src.slice(i + 2, end === -1 ? src.length : end)
      text += quoted
      if (quoted.includes('$')) hasLiteralDollar = true
      hasWord = true
      i = end === -1 ? src.length : end + 1
      continue
    }

    if (c === '"') {
      let j = i + 1
      while (j < src.length && src[j] !== '"') {
        if (src[j] === '\\' && j + 1 < src.length) {
          text += src[j + 1]
          if (src[j + 1] === '$') hasLiteralDollar = true
          j += 2
          continue
        }
        if (src[j] === '$' && src[j + 1] === '(') {
          const after = readSubstitution(j + 2, ')')
          text += src.slice(j, after)
          hasExpansion = true
          j = after
          continue
        }
        if (src[j] === '`') {
          const after = readSubstitution(j + 1, '`')
          text += src.slice(j, after)
          hasExpansion = true
          j = after
          continue
        }
        if (src[j] === '$') hasExpansion = true
        text += src[j]
        j += 1
      }
      hasWord = true
      i = j + 1
      continue
    }

    if (c === '$' && src[i + 1] === '(') {
      const after = readSubstitution(i + 2, ')')
      text += src.slice(i, after)
      hasWord = true
      hasExpansion = true
      i = after
      continue
    }

    if (c === '`') {
      const after = readSubstitution(i + 1, '`')
      text += src.slice(i, after)
      hasWord = true
      hasExpansion = true
      i = after
      continue
    }

    if (c === '#' && !hasWord) {
      while (i < src.length && src[i] !== '\n') i += 1
      continue
    }

    if (c === ' ' || c === '\t' || c === '\r') {
      endWord()
      i += 1
      continue
    }

    if (c === '\n') {
      endWord()
      tokens.push({ kind: 'op', text: ';' })
      i += 1
      // Here-document bodies start on the line after their operator.
      for (const doc of pendingHeredocs.splice(0)) {
        const lines: string[] = []
        while (i < src.length) {
          const lineEnd = src.indexOf('\n', i)
          const line = src.slice(i, lineEnd === -1 ? src.length : lineEnd)
          i = lineEnd === -1 ? src.length : lineEnd + 1
          const bare = doc.isDashed ? line.replace(/^\t+/, '') : line
          if (bare === doc.delimiter) break
          lines.push(line)
        }
        heredocs.push(lines.join('\n'))
      }
      continue
    }

    // Redirections: the word after them is a file, not an argument.
    if (c === '>' || c === '<') {
      if (/^\d+$/.test(text) || text === '&') {
        text = ''
        hasWord = false
      }
      endWord()
      if (c === '<' && src[i + 1] === '<' && src[i + 2] !== '<') {
        const isDashed = src[i + 2] === '-'
        i += isDashed ? 3 : 2
        while (src[i] === ' ' || src[i] === '\t') i += 1
        const match = /^(['"]?)([^\s'";|&<>]+)\1/.exec(src.slice(i))
        if (match !== null) {
          pendingHeredocs.push({ delimiter: match[2] ?? '', isDashed })
          i += match[0].length
        }
        continue
      }
      i += 1
      while (src[i] === '>' || src[i] === '<' || src[i] === '&' || src[i] === '|') i += 1
      isRedirectTarget = true
      continue
    }

    const op = OPS.find(o => src.startsWith(o, i))
    if (op !== undefined && !(op === '&' && src[i + 1] === '>')) {
      endWord()
      tokens.push({ kind: 'op', text: op })
      i += op.length
      continue
    }

    if (c === '*' || c === '?' || c === '[') hasGlob = true
    if (c === '$') hasExpansion = true
    text += c
    hasWord = true
    i += 1
  }
  endWord()

  return { tokens, nested, heredocs }
}

// A simple command with the operators around it ('' at either end of the input).
type Command = { words: Word[]; before: string; after: string }

function simpleCommands(tokens: Token[]): Command[] {
  const commands: Command[] = []
  let words: Word[] = []
  let before = ''
  for (const token of tokens) {
    if (token.kind === 'word') {
      words.push(token.word)
      continue
    }
    if (words.length > 0) commands.push({ words, before, after: token.text })
    words = []
    before = token.text
  }
  if (words.length > 0) commands.push({ words, before, after: '' })
  return commands
}

const KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'fi', 'do', 'done', 'while', 'until', '!', '{', '}', 'time'])

function basename(path: string): string {
  return path.split('/').filter(Boolean).at(-1) ?? path
}

// Options a wrapper takes a value for: the word after them is not the command.
const WRAPPERS: Record<string, { valued: string[]; numeric?: boolean }> = {
  sudo: { valued: ['-u', '-g', '-h', '-p', '-C', '-D', '-R', '-T', '-U', '--user', '--group', '--host', '--prompt', '--chdir'] },
  doas: { valued: ['-u', '-C'] },
  env: { valued: ['-u', '--unset', '-C', '--chdir', '-S', '--split-string'] },
  nohup: { valued: [] },
  nice: { valued: ['-n', '--adjustment'] },
  ionice: { valued: ['-c', '-n', '-p', '-P', '-u', '--class', '--classdata'] },
  timeout: { valued: ['-s', '-k', '--signal', '--kill-after'], numeric: true },
  stdbuf: { valued: ['-i', '-o', '-e'] },
  exec: { valued: ['-a'] },
  builtin: { valued: [] },
  setsid: { valued: [] },
  chronic: { valued: [] },
  unbuffer: { valued: [] },
  caffeinate: { valued: [] },
}

// Strips assignments and wrappers (sudo, env, nohup, ...) off a command.
function unwrap(words: Word[]): Word[] {
  let rest = words
  for (;;) {
    while (rest.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(rest[0]?.text ?? '')) rest = rest.slice(1)
    const head = rest[0]
    if (head === undefined) return rest
    if (KEYWORDS.has(head.text)) {
      rest = rest.slice(1)
      continue
    }
    const name = basename(head.text)
    if (name === 'command') {
      // `command -v rm` looks rm up; only `command`'s own leading flags are skipped.
      let j = 1
      while ((rest[j]?.text ?? '').startsWith('-')) {
        if (/^-[a-zA-Z]*[vV]/.test(rest[j]?.text ?? '')) return []
        j += 1
      }
      rest = rest.slice(j)
      continue
    }
    const wrapper = WRAPPERS[name]
    if (wrapper === undefined) return rest
    let j = 1
    while (j < rest.length) {
      const word = rest[j]?.text ?? ''
      if (word === '--') {
        j += 1
        break
      }
      if (name === 'env' && /^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) {
        j += 1
        continue
      }
      if (!word.startsWith('-') || word === '-') break
      j += wrapper.valued.includes(word) ? 2 : 1
    }
    // `timeout 10 rm x`: the duration comes first.
    if (wrapper.numeric === true && /^\d/.test(rest[j]?.text ?? '')) j += 1
    rest = rest.slice(j)
  }
}

// Something the shell would still expand into a path: a variable other than a
// leading $HOME, `$1` or `$@`, or a `$(...)`. `$$`, `$?`, `$!`, `$#` and `$-` are
// numbers or flag letters, which can't change the folder.
export function hasVariable(text: string): boolean {
  return /\$[A-Za-z0-9_{(@*]/.test(text.replace(/^(\$HOME|\$\{HOME\})(?=\/|$)/, '~'))
}

function target(text: string, hasGlob: boolean, remote: string | null): Target {
  return { path: text, isGlob: hasGlob, isVariable: hasVariable(text), remote }
}

// The operands of an rm-like command: everything that is not an option, and
// everything after `--`.
function operands(words: Word[], valued: string[] = []): Word[] {
  const found: Word[] = []
  let isLiteral = false
  for (let j = 0; j < words.length; j += 1) {
    const word = words[j]
    if (word === undefined) continue
    if (!isLiteral && word.text === '--') {
      isLiteral = true
      continue
    }
    if (!isLiteral && word.text.startsWith('-') && word.text !== '-') {
      if (valued.includes(word.text)) j += 1
      continue
    }
    found.push(word)
  }
  return found
}

const RM_LIKE: Record<string, { valued?: string[]; recursive?: RegExp }> = {
  rm: { recursive: /^(-[a-zA-Z]*[rR][a-zA-Z]*|--recursive)$/ },
  rmdir: {},
  unlink: {},
  shred: { valued: ['-n', '-s', '--iterations', '--size', '--random-source'] },
  srm: { recursive: /^(-[a-zA-Z]*r[a-zA-Z]*|--recursive)$/ },
  wipe: { recursive: /^-[a-zA-Z]*r[a-zA-Z]*$/ },
  trash: {},
  'trash-put': {},
  'trash-rm': {},
  'gtrash': {},
}

const DELETERS = new Set(['rm', 'rmdir', 'unlink', 'shred', 'srm', 'wipe', 'trash', 'trash-put'])

const INTERPRETERS = /^(python[0-9.]*|pypy[0-9.]*|perl|node|nodejs|ruby|php|deno|bun|osascript)$/
// Calls that delete in the languages people write one-liners in. A name that
// is itself in quotes, like the 'unlink' in ['unlink', 'remove'], is a word the
// script mentions, not a call.
const DELETE_API =
  /(\bos\.(remove|unlink|rmdir|removedirs)\b|\bshutil\.rmtree\b|\bsend2trash\b|\brmtree\s*\(|\.(unlink|rmdir|rm|rmSync|unlinkSync|rmdirSync)\s*\(|\bfs(\.promises)?\.(rm|rmSync|unlink|unlinkSync|rmdir|rmdirSync)\b|\brimraf\b|(?<!['"`])\bunlink\s*[("']|(?<!['"`])\brmdir\s*[("']|\bFile\.(delete|unlink)\b|\bFileUtils\.(rm|rm_r|rm_rf|rm_f|remove|remove_dir|remove_entry)\b|\bDeno\.remove\b|\.delete\(\s*\)|\bRemove-Item\b)/

// A shell `rm` handed down from inside the script: `rm -rf x` in a string, or
// 'rm' as the first word of an argument list.
const SHELL_RM = /\brm\s+-[a-zA-Z]*[rf]|['"]rm['"]\s*,/
// The script runs commands, so a shell `rm` in it may run. Without one, `rm`
// in a string is text the script prints or writes, as in a script that edits
// a test file full of example commands.
const RUNS_COMMANDS =
  /\bos\.(system|popen|exec\w*|spawn\w*|posix_spawn\w*)\b|\bsubprocess\b|\bPopen\b|\bcommands\.get\w+|\bpty\.spawn\b|\bsh\.\w+\(|\bchild_process\b|\b(exec|execSync|execFile|execFileSync|spawn|spawnSync|system|popen|shell_exec|passthru|proc_open|pcntl_exec)\s*\(|\bDeno\.(run|Command)\b|\bBun\.(spawn|spawnSync|\$)|\bqx\s*[({\/|]|%x\s*[({\/|]|\bIO\.popen\b|\bOpen3\b|\bKernel\.(system|exec|spawn)\b|\bRuntime\.getRuntime\b|\bProcessBuilder\b|\bdo shell script\b/
// Perl, Ruby and PHP run a command written in backticks.
const BACKTICK_RM = /`[^`]*\brm\b[^`]*`/

function deletesIn(kind: string, script: string): boolean {
  if (DELETE_API.test(script)) return true
  if (SHELL_RM.test(script) && RUNS_COMMANDS.test(script)) return true
  return /^(perl|ruby|php)/.test(kind) && BACKTICK_RM.test(script)
}

// A path handed to one of those calls: after a dot (`os.remove('x')`,
// `FileUtils.rm_rf 'x'`), straight into its brackets (`unlink('x')`), or after
// Perl's own `unlink` and `rmdir`, which take no brackets. A bare `rm 'x'` or
// ``rm `x` `` is text, not a call.
const API_NAMES = '(?:remove|unlink|rmdir|removedirs|rmtree|rm|rmSync|unlinkSync|rmdirSync|send2trash|rm_rf|rm_r|rm_f|remove_dir|remove_entry)'
const API_LITERAL = new RegExp(
  `(?:\\.${API_NAMES}\\s*\\(?\\s*|(?<![\\w.'"\`])(?:${API_NAMES}|Deno\\.remove)\\s*\\(\\s*|(?<![\\w.'"\`])(?:unlink|rmdir)\\s+)(['"\`])([^'"\`]+)\\1`,
  'g',
)
const PATH_LITERAL = /Path\(\s*(['"])([^'"]+)\1\s*\)\s*\.\s*(unlink|rmdir)/g

function scriptOp(kind: string, command: string, script: string, cd: string | null, remote: string | null): DeleteOp | null {
  if (!deletesIn(kind, script)) return null
  const paths = new Set<string>()
  for (const match of script.matchAll(API_LITERAL)) if (match[2] !== undefined) paths.add(match[2])
  for (const match of script.matchAll(PATH_LITERAL)) if (match[2] !== undefined) paths.add(match[2])
  const targets = [...paths].map(p => target(p, /[*?[]/.test(p), remote))

  return { kind, command, targets, isRecursive: /rmtree|rm_r|recursive|rimraf/.test(script), isOpaque: targets.length === 0, cd }
}

const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'fish', 'busybox'])

const SSH_VALUED = ['-b', '-c', '-D', '-E', '-e', '-F', '-I', '-i', '-J', '-L', '-l', '-m', '-O', '-o', '-p', '-Q', '-R', '-S', '-W', '-w']
const DOCKER_EXEC_VALUED = ['-e', '--env', '--env-file', '-u', '--user', '-w', '--workdir', '--detach-keys']
const RSYNC_VALUED = ['-e', '--rsh', '--exclude', '--include', '--filter', '-f', '--files-from', '--exclude-from', '--include-from', '--password-file', '--port', '--log-file', '--partial-dir', '--temp-dir', '-T', '--backup-dir', '--suffix', '--chmod', '--chown', '-B', '--block-size', '--max-size', '--min-size', '--timeout', '--bwlimit', '--link-dest', '--copy-dest', '--compare-dest']
const GIT_GLOBAL_VALUED = ['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env']
const XARGS_VALUED = ['-a', '-d', '-E', '-e', '-I', '-L', '-l', '-n', '-P', '-s', '--arg-file', '--delimiter', '--max-args', '--max-procs', '--max-lines', '--replace']

function opsOf(words: Word[], cd: string | null, remote: string | null, heredocs: string[], depth: number): DeleteOp[] {
  const rest = unwrap(words)
  const head = rest[0]
  if (head === undefined) return []
  const name = basename(head.text)
  const args = rest.slice(1)
  const command = rest.map(w => w.text).join(' ')
  // `canFill`: the script reaches the inner shell as written. When the outer shell
  // expands parts of it first (a `"…$S…"` word, an unquoted here-document), a
  // variable the script sets is not what those parts hold, so none is filled in.
  const nestedOps = (script: string, nestedRemote: string | null, canFill: boolean) =>
    depth > 4 ? [] : detectIn(script, nestedRemote, depth + 1, canFill).map(op => ({ ...op, cd: op.cd ?? cd }))
  const isWritten = (scriptWords: Word[]) => !scriptWords.some(word => word.hasExpansion === true)

  const rmLike = RM_LIKE[name]
  if (rmLike !== undefined) {
    const found = operands(args, rmLike.valued)
    return [
      {
        kind: name,
        command,
        targets: found.map(w => target(w.text, w.hasGlob, remote)),
        isRecursive: rmLike.recursive !== undefined && args.some(w => rmLike.recursive?.test(w.text) === true),
        isOpaque: found.length === 0,
        cd,
      },
    ]
  }

  if (name === 'trash-empty' || (name === 'gio' && args[0]?.text === 'trash' && args.some(w => w.text === '--empty'))) {
    return [{ kind: 'empty trash', command, targets: [target('trash:/', false, remote)], isRecursive: true, isOpaque: false, cd }]
  }

  if (name === 'gio' && (args[0]?.text === 'trash' || args[0]?.text === 'remove' || args[0]?.text === 'rm')) {
    const found = operands(args.slice(1))
    return [{ kind: `gio ${args[0]?.text}`, command, targets: found.map(w => target(w.text, w.hasGlob, remote)), isRecursive: false, isOpaque: found.length === 0, cd }]
  }

  if (/^kioclient[56]?$/.test(name)) {
    const verb = args[0]?.text
    const found = operands(args.slice(1))
    if ((verb === 'move' || verb === 'mv') && /^trash:/.test(found.at(-1)?.text ?? '')) {
      return [{ kind: `${name} move to trash`, command, targets: found.slice(0, -1).map(w => target(w.text, w.hasGlob, remote)), isRecursive: true, isOpaque: false, cd }]
    }
    if (verb === 'remove' || verb === 'rm') {
      return [{ kind: `${name} remove`, command, targets: found.map(w => target(w.text, w.hasGlob, remote)), isRecursive: true, isOpaque: found.length === 0, cd }]
    }
    return []
  }

  if (name === 'find') {
    const starts: Word[] = []
    for (const word of args) {
      if (/^[-(!,]/.test(word.text) && word.text !== '-') break
      starts.push(word)
    }
    const texts = args.map(w => w.text)
    const exec = texts.findIndex((t, j) => /^-(exec|execdir|ok|okdir)$/.test(t) && DELETERS.has(basename(texts[j + 1] ?? '')))
    if (!texts.includes('-delete') && exec === -1) return []
    const roots = starts.length > 0 ? starts : [{ text: '.', hasGlob: false }]
    return [
      {
        kind: texts.includes('-delete') ? 'find -delete' : `find -exec ${basename(texts[exec + 1] ?? 'rm')}`,
        command,
        targets: roots.map(w => target(w.text, w.hasGlob, remote)),
        isRecursive: true,
        isOpaque: false,
        cd,
      },
    ]
  }

  if (name === 'xargs') {
    let j = 0
    while (j < args.length && (args[j]?.text ?? '').startsWith('-')) {
      const flag = args[j]?.text ?? ''
      j += XARGS_VALUED.includes(flag) ? 2 : 1
    }
    const inner = args.slice(j)
    const innerOps = opsOf(inner, cd, remote, [], depth + 1)
    return innerOps.map(op => ({ ...op, kind: `xargs ${op.kind}`, isOpaque: true }))
  }

  if (name === 'git') {
    let j = 0
    while (j < args.length && (args[j]?.text ?? '').startsWith('-')) {
      const flag = args[j]?.text ?? ''
      j += GIT_GLOBAL_VALUED.includes(flag) ? 2 : 1
    }
    const sub = args[j]?.text
    const subArgs = args.slice(j + 1)
    const texts = subArgs.map(w => w.text)
    if (sub === 'clean') {
      const isForced = texts.some(t => /^(-[a-zA-Z]*f[a-zA-Z]*|--force)$/.test(t))
      const isDry = texts.some(t => /^(-[a-zA-Z]*n[a-zA-Z]*|--dry-run)$/.test(t))
      if (!isForced || isDry) return []
      const found = operands(subArgs, ['-e', '--exclude'])
      const flags = texts.filter(t => t.startsWith('-') && t !== '--').join(' ')
      return [{ kind: `git clean ${flags}`.trim(), command, targets: (found.length > 0 ? found : [{ text: '.', hasGlob: false }]).map(w => target(w.text, w.hasGlob, remote)), isRecursive: texts.some(t => /^-[a-zA-Z]*d/.test(t)), isOpaque: false, cd }]
    }
    // `git rm --cached` only stops tracking: the files stay on disk.
    if (sub === 'rm' && !texts.includes('--cached')) {
      const found = operands(subArgs, ['--pathspec-from-file'])
      return [{ kind: 'git rm', command, targets: found.map(w => target(w.text, w.hasGlob, remote)), isRecursive: texts.some(t => /^-[a-zA-Z]*r/.test(t)), isOpaque: found.length === 0, cd }]
    }
    return []
  }

  if (name === 'rsync') {
    const texts = args.map(w => w.text)
    const isDelete = texts.some(t => /^--(delete(-before|-during|-delay|-after|-excluded|-missing-args)?|del)$/.test(t))
    const isRemoveSource = texts.includes('--remove-source-files')
    if (!isDelete && !isRemoveSource) return []
    const found = operands(args, RSYNC_VALUED)
    const ops: DeleteOp[] = []
    const destination = found.at(-1)
    if (isDelete && destination !== undefined) {
      ops.push({ kind: 'rsync --delete', command, targets: [target(destination.text, destination.hasGlob, remote)], isRecursive: true, isOpaque: false, cd })
    }
    if (isRemoveSource) {
      ops.push({ kind: 'rsync --remove-source-files', command, targets: found.slice(0, -1).map(w => target(w.text, w.hasGlob, remote)), isRecursive: true, isOpaque: false, cd })
    }
    return ops
  }

  if (name === 'mv') {
    const found = operands(args, ['-t', '--target-directory', '-S', '--suffix'])
    if (found.at(-1)?.text !== '/dev/null' || found.length < 2) return []
    return [{ kind: 'mv to /dev/null', command, targets: found.slice(0, -1).map(w => target(w.text, w.hasGlob, remote)), isRecursive: false, isOpaque: false, cd }]
  }

  if (SHELLS.has(name)) {
    const flag = args.findIndex(w => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(w.text))
    if (flag !== -1) {
      const script = args[flag + 1]
      return nestedOps(script?.text ?? '', remote, script === undefined || isWritten([script]))
    }
    return heredocs.flatMap(body => nestedOps(body, remote, false))
  }

  if (name === 'eval') return nestedOps(args.map(w => w.text).join(' '), remote, isWritten(args))

  if (name === 'ssh') {
    let j = 0
    while (j < args.length && (args[j]?.text ?? '').startsWith('-')) {
      const flag = args[j]?.text ?? ''
      j += SSH_VALUED.includes(flag) ? 2 : 1
    }
    const host = args[j]?.text
    const remoteCommand = args.slice(j + 1).map(w => w.text).join(' ')
    if (host === undefined || remoteCommand === '') return []
    return nestedOps(remoteCommand, host, isWritten(args.slice(j + 1))).map(op => ({ ...op, kind: `ssh ${op.kind}`, cd: null }))
  }

  if ((name === 'docker' || name === 'podman') && args[0]?.text === 'exec') {
    let j = 1
    while (j < args.length && (args[j]?.text ?? '').startsWith('-')) {
      const flag = args[j]?.text ?? ''
      j += DOCKER_EXEC_VALUED.includes(flag) ? 2 : 1
    }
    const container = args[j]?.text
    if (container === undefined) return []
    return opsOf(args.slice(j + 1), null, `${name}:${container}`, heredocs, depth + 1).map(op => ({ ...op, kind: `${name} exec ${op.kind}` }))
  }

  if (INTERPRETERS.test(name)) {
    const flag = args.findIndex(w => /^(-c|-e|-E|-r|-p|--eval|--print|-pe|-ne|-le)$/.test(w.text))
    const script = flag !== -1 ? (args[flag + 1]?.text ?? '') : heredocs.join('\n')
    const op = scriptOp(`${name} script`, command, script, cd, remote)
    return op === null ? [] : [op]
  }

  return []
}

// Variables the command line sets to a plain value before it deletes, as in
// `S=/tmp/x; rm -rf "$S/build"`, so the delete can be judged by the path it
// names. Only a value the shell certainly holds is kept: one set by a plain
// assignment at the top level of the line (not after `&&` or `||`, not in a
// pipe, a subshell, a loop or an `if`), with nothing left to expand and no
// space or wildcard. Anything less certain stays a variable, and is asked about.
type Vars = Map<string, string>

const ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)(\[[^\]]*\])?(\+?)=([\s\S]*)$/
// `$NAME` or `${NAME}`, not followed by `[` or `:` (a subscript or modifier in zsh).
const REFERENCE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}(?![[:])|\$([A-Za-z_][A-Za-z0-9_]*)(?![[:A-Za-z0-9_])/g
// Words that open or close a block whose commands may run conditionally or repeatedly.
const BLOCKS = new Set([...KEYWORDS, 'case', 'esac', 'for', 'select', 'in', 'function', 'coproc'])
// Builtins that set or clear the variables they name.
const SETTERS = new Set(['for', 'select', 'read', 'mapfile', 'readarray', 'unset', 'getopts', 'let', 'printf', 'declare', 'typeset', 'local', 'export', 'readonly'])
const DECLARERS = new Set(['declare', 'typeset', 'local', 'export', 'readonly'])
// Builtins that run text the command line does not show.
const REREADERS = new Set(['eval', 'source', '.'])

function fillIn(text: string, vars: Vars): string {
  return text.replace(REFERENCE, (whole, braced: string | undefined, bare: string | undefined) => vars.get(braced ?? bare ?? '') ?? whole)
}

function substitute(word: Word, vars: Vars): Word {
  if (vars.size === 0 || word.hasLiteralDollar === true || !word.text.includes('$')) return word
  const text = fillIn(word.text, vars)
  return text === word.text ? word : { ...word, text }
}

function forget(text: string, vars: Vars) {
  const name = /^[A-Za-z_][A-Za-z0-9_]*/.exec(text)?.[0]
  if (name !== undefined) vars.delete(name)
}

function bind(word: Word, vars: Vars, isCertain: boolean) {
  const match = ASSIGNMENT.exec(word.text)
  if (match === null) return
  const [, name = '', index, plus, raw = ''] = match
  const value = fillIn(raw, vars)
  const isPlain = isCertain && index === undefined && plus === '' && word.hasLiteralDollar !== true && !hasVariable(value) && !/[`\s*?[]/.test(value)
  if (isPlain) vars.set(name, value)
  else vars.delete(name)
}

// What one command at the top level of the line does to the variables.
function track(command: Command, vars: Vars) {
  const isCertain = ['', ';', '&'].includes(command.before) && ['', ';', '&&', '||'].includes(command.after)
  const prefix: Word[] = []
  for (const word of command.words) {
    if (!ASSIGNMENT.test(word.text)) break
    prefix.push(word)
  }
  if (prefix.length === command.words.length) {
    for (const word of prefix) bind(word, vars, isCertain)
    return
  }
  // `S=/x cmd` sets S for cmd alone in bash, but some shells keep it: either way it is not known after.
  for (const word of prefix) forget(word.text, vars)
  const rest = unwrap(command.words)
  const name = basename(rest[0]?.text ?? '')
  const args = rest.slice(1)
  if (REREADERS.has(name)) {
    vars.clear()
    return
  }
  if (DECLARERS.has(name)) {
    const hasOptions = args.some(word => word.text.startsWith('-'))
    for (const word of args) {
      if (ASSIGNMENT.test(word.text)) bind(word, vars, isCertain && !hasOptions)
      else if (hasOptions) forget(word.text, vars)
    }
    return
  }
  if (SETTERS.has(name)) for (const word of args) forget(word.text, vars)
}

// From the first block, subshell or function on, commands may run out of
// order, more than once or not at all: a variable any of them could set is
// no longer known, while the others keep the value set before.
function keepSteady(commands: Command[], vars: Vars) {
  for (const { words } of commands) {
    if (REREADERS.has(basename(unwrap(words)[0]?.text ?? ''))) {
      vars.clear()
      return
    }
    const isSetter = words.some(word => SETTERS.has(word.text))
    for (const word of words) if (isSetter || ASSIGNMENT.test(word.text)) forget(word.text, vars)
  }
}

function isBlock(command: Command): boolean {
  return ['(', ')'].includes(command.before) || ['(', ')'].includes(command.after) || BLOCKS.has(command.words[0]?.text ?? '')
}

function detectIn(src: string, remote: string | null, depth: number, canFill = true): DeleteOp[] {
  const { tokens, nested, heredocs } = tokenize(src)
  const commands = simpleCommands(tokens)
  const firstBlock = commands.findIndex(isBlock)
  // A changed IFS splits a variable's value in ways this does not follow.
  const isFilling = canFill && !commands.some(({ words }) => words.some(word => /^IFS\+?=/.test(word.text)))
  const vars: Vars = new Map()
  const ops: DeleteOp[] = []
  let cd: string | null = null
  commands.forEach((command, index) => {
    if (index === firstBlock) keepSteady(commands.slice(index), vars)
    const words = isFilling ? command.words.map(word => substitute(word, vars)) : command.words
    if (isFilling && (firstBlock === -1 || index < firstBlock)) track(command, vars)
    const rest = unwrap(words)
    const head = rest[0]?.text
    if ((head === 'cd' || head === 'pushd') && rest[1] !== undefined) {
      const to = rest[1].text
      cd = to.startsWith('/') || to.startsWith('~') || cd === null ? to : `${cd}/${to}`
      return
    }
    ops.push(...opsOf(words, cd, remote, heredocs, depth))
  })
  for (const body of nested) if (depth <= 4) ops.push(...detectIn(body, remote, depth + 1))
  return ops
}

export function detectDeletes(command: string): DeleteOp[] {
  return detectIn(command, null, 0)
}

// Run the command as another user: the list, which deletes as the person,
// could not do what it would.
const ELEVATORS = new Set(['sudo', 'doas', 'run0', 'pkexec', 'su'])
// Run a script of their own, whose folder moves and expansions are not followed here.
const SCRIPT_RUNNERS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'fish', 'busybox', 'eval', 'source', '.', 'ssh', 'docker', 'podman', 'kubectl', 'xargs', 'parallel', 'watch'])

// The paths in the command's deletes are where this reads them: every folder
// move a plain `cd <dir>` or `pushd <dir>`, no `~user`, braces or nested
// scripts the shell would expand otherwise, and nothing run as another user.
// Only then can the list delete exactly what the command would have.
export function isPlainForList(command: string): boolean {
  const { tokens, nested, heredocs } = tokenize(command)
  if (nested.length > 0 || heredocs.length > 0) return false
  return simpleCommands(tokens).every(({ words }) => {
    const rest = unwrap(words)
    const wrappers = words.slice(0, words.length - rest.length)
    if (wrappers.some(word => ELEVATORS.has(basename(word.text)))) return false
    const head = basename(rest[0]?.text ?? '')
    if (head === '') return true
    if (ELEVATORS.has(head) || SCRIPT_RUNNERS.has(head) || head === 'popd') return false
    if (head === 'cd' || head === 'pushd') {
      const to = rest[1]?.text
      return rest.length === 2 && to !== undefined && !to.startsWith('-') && !/^~[^/]/.test(to)
    }
    if (head === 'rm' || head === 'rmdir' || head === 'unlink') {
      return rest.slice(1).every(word => !/^~[^/]/.test(word.text) && !/\{[^}]*(,|\.\.)[^}]*\}/.test(word.text))
    }
    return true
  })
}
