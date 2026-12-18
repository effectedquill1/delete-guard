// One target as the ask draws it: the path, what is there, and why it is risky.
export type GuardTarget = { shown: string; info: string; danger: string | null }

// A question put to the person and not answered yet, so the dialog's drawing
// can show the targets in colour above the engine's own choices.
export type PendingAsk = {
  id: string
  question: string
  command: string
  kinds: string[]
  targets: GuardTarget[]
  hidden: number
  isOpaque: boolean
  isDangerous: boolean
}

// `passed`: every target was under allowPaths, or nothing it names exists;
// `unattended`: nobody could be asked (a headless run), so Claude Code's own
// permissions decided; `listed`: put on the list for the person, the command
// refused; `deleted` and `kept`: what the person then chose there; `absent`:
// nothing was at any path, so the command was refused with nothing to ask.
export type GuardDecision = 'allowed' | 'denied' | 'passed' | 'unattended' | 'listed' | 'deleted' | 'kept' | 'absent'

// How the list deletes a path once the person says so, as the command would have.
export type DeleteHow = 'rm' | 'rm -r' | 'rmdir' | 'unlink'

// What was at a path when it was listed: a changed kind means it is not deleted.
export type PathKind = 'file' | 'dir' | 'link' | 'other'

// One path waiting on the list beside the chat, or what became of it.
export type ListedDelete = {
  id: string
  // Absolute, exactly what gets deleted.
  path: string
  // Short form for the list (`~/x`, or relative to the session's folder).
  shown: string
  how: DeleteHow
  // What was there when listed. If the kind or the time it last changed differ
  // when the person presses Delete, it is not deleted: the entry is refreshed
  // and waits for a second look.
  kind: PathKind
  mtimeMs: number
  // Why Claude wanted it gone: the description it gave the command.
  why?: string
  // `folder · 34 MB · 1,203 items`, `file · 2 KB`.
  info: string
  // Why it deserves a second look, or null; `Delete all` leaves these out.
  danger: string | null
  // The command it came from, cut short.
  command: string
  at: number
  status: 'waiting' | 'deleted' | 'kept' | 'failed'
  // When the person deleted or kept it.
  doneAt?: number
  // A word on what happened: changed since listed, already gone, why rm failed.
  note?: string
}

export type GuardLogEntry = {
  at: number
  tool: string
  command: string
  summary: string
  decision: GuardDecision
}

declare module 'claude-code' {
  // prismantis, when installed, draws Markdown in the person's theme for other
  // mods; optional, so declared here rather than listed as a dependency. It
  // throws when prismantis is not installed and answers undefined when it is off.
  interface EngineInterface {
    prismantis: {
      markdown: (args: { surface: RenderSurface; text: string; columns: number }) => Promise<RenderElement | undefined>
    }
  }

  interface PluginState {
    // `armed`: red entries whose Delete was pressed once, waiting for `Yes, delete`.
    'delete-guard': { pending: PendingAsk[]; log: GuardLogEntry[]; list: Shaped<ListedDelete[]>; armed: string[] }
  }
}
