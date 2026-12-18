# delete-guard

A Claude Code mod that keeps Claude from deleting your files without your yes, and doesn't stop Claude's work while it waits for you.

When Claude runs a command that deletes something, delete-guard refuses the command and puts each path on a list beside the chat. Claude is told the paths are waiting for you and carries on with the rest of the task. You delete or keep each one whenever it suits you.

![The delete-guard list beside the chat: three folders waiting, each with its size, why Claude wants it gone and the command it came from](docs/list.png)

## Install

At the prompt of a Claude Code session in a terminal:

```
/plugin install delete-guard --marketplace effectedquill1/delete-guard
```

From a shell:

```
claude plugin install delete-guard --marketplace effectedquill1/delete-guard
```

Answer `y` to add the marketplace, then pick a scope. In the desktop app, where `/plugin` doesn't run: click + next to the prompt box, then Plugins, Add marketplace with `effectedquill1/delete-guard`, then Add plugin.

## What you get

Each file or folder Claude wants to delete becomes a card on the list:

- **What's there**: file or folder, its size and how many items it holds.
- **Why**: the reason Claude gave for the command.
- **Where it came from**: the time and the command.
- **Delete** removes exactly the path shown, nothing else. It first checks that the path hasn't changed since it was listed (its kind, its last change, a folder's size and item count); if it has, nothing is deleted and the card waits for a second look.
- **Keep** leaves it alone. If Claude asks to delete the same path again within 30 minutes, it is told you chose to keep it.
- **Delete all** and **Keep all** handle the whole list at once.

Paths that deserve a second look are marked ⚠ and need two presses: git history, keys and settings in your home folder (`~/.ssh`, `~/.gnupg`, `~/.config`, …), and wildcards that sweep a whole folder. **Delete all** leaves them out.

Claude isn't stopped. The refused command didn't run at all (a command can't half-run), so Claude is told to run the rest of it again without the deletion, and to finish the task without deleting those paths another way.

If the terminal is too narrow for the list, a line above the prompt says how many deletes are waiting, with a **Review** button that opens the list.

With the prismantis mod installed, the cards are drawn in your theme like the rest of the screen; without it you get a plain layout with the same buttons.

## What still asks you there and then

Some deletes can't be redone safely from the list, so they open an Allow/Deny dialog instead, as they would without the list:

- deletes whose paths aren't written out: `find … -delete`, `git clean`, `xargs rm`, scripts that delete (`python -c`, `node -e`, `perl -e`, …), variables it can't work out, `$(…)`
- deletes that run as someone else or elsewhere: `sudo`, `ssh`, `docker exec`
- the home folder, the project folder, folders that hold them, and system folders

In the dialog, Deny comes first, and closing it counts as Deny.

## What it lets through

- Deletes under the paths in **Delete without asking under** (default `/tmp/**`).
- Commands that only mention deleting: `grep -r "rm -rf"`, `echo rm`, a script that prints or writes text containing `rm -rf`.
- Deletes of paths where nothing is: the command is refused with "nothing to delete", so nothing runs and Claude carries on.
- Headless runs (`claude -p`), where nobody could answer: Claude Code's own permission rules decide.

## Settings

In `/config`, under delete-guard:

| Setting | Default | What it does |
| --- | --- | --- |
| Guard deletions | on | Turns the guard on or off. |
| Delete without asking under | `/tmp/**` | Comma-separated globs (`**` any depth, `*` within a folder, `~` for home). A delete whose every target is under one runs without asking. |
| When a delete needs your yes | `list` | `list`: it waits on the list and Claude carries on. `dialog`: Claude Code stops and asks Allow or Deny there and then. |
| Also guard MCP tools that delete | off | Asks before MCP tools whose names say delete, remove, trash, purge, destroy, drop, erase or wipe. |
| Draw with prismantis | on | Draws the cards with prismantis when it's installed. |

## Commands

```
/delete-guard                  open the list and show what's waiting
/delete-guard log              the last 30 guarded deletes and what became of them
/delete-guard test <command>   what delete-guard finds in a command, without running it
```

## Limits

delete-guard reads shell commands the way a careful person would: quotes, `&&` and `;` chains, `cd`, variables set on the same line, `bash -c`, heredocs and wrappers like `sudo`, `env` and `nohup`. It is a guard against mistakes, not a sandbox: a program that deletes files without saying so in its command line (a build tool, a test runner, a compiled binary) isn't caught.

## Development

```
claude plugin test .
claude plugin validate .
```

`tsconfig.json` extends the type files Claude Code writes into `.claude-plugin/types/` once the mod has loaded, so `tsc -p .` works after the first load.

## License

[MIT](LICENSE)
