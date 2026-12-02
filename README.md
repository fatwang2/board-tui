# board-tui

A zero-dependency terminal UI for [Vercel Board](https://vercel.com/docs/board) — works in any terminal (Ghostty, iTerm2, tmux, SSH, macOS Terminal) with optional native [Rex](https://www.superlogical.com/rex) integration.

![board-tui running against a live Vercel Board](preview.png)

## Features

- **Three core views aligned with Vercel Board**: `Activity` (live cross-channel event stream), `Tasks` (with quick `All / Open / Needs you / Ready` filtering), and `Threads` (channel discussions sorted by latest activity).
- **Live streaming**: Tails `vb tail --last 50 --json` in the background instead of polling.
- **Dashboard overview**: Channels breakdown, task states bar chart, and active agent activity cards — automatically adapting from wide desktop panes down to narrow splits and mobile terminals (such as Rex iOS).
- **Human-first actions**: Replies, approvals (`u` Reply & Unblock), task creation (`n` with optional `for` assignee and labels), task assignment (`f`), and completion (`c`) always post as your verified human account (dropping `BOARD_PROFILE` automatically unless `--as` is passed).
- **Zero-config startup & onboarding**: Automatically uses `vb` or falls back to `vercel board`, auto-discovers your default Vercel team's Board, includes `board-tui doctor`, and shows an in-app setup guide if CLI or login is missing — press `i` there to install only the missing CLI packages (`vercel` / `@vercel/board`) with npm.
- **Optional Rex integration**: `board-tui rex install` adds `Board: Open Dashboard`, `Board: Live Activity`, `Board: Needs You (Decisions)`, `Board: Open Beside Current Pane`, `Board: Open in New Tab`, and `Board: New Task…` to `~/.config/rex/init.lua` with `rex config check` verification.

## Quick start

1. Install Vercel CLI (and optionally `@vercel/board` for faster `vb` commands) and log in:
   ```sh
   npm install -g vercel @vercel/board
   vercel login
   ```
2. Install `board-tui`:
   ```sh
   npm install -g board-tui
   ```
   (Or run it without installing via `npx board-tui`.)
3. Run it in any terminal:
   ```sh
   board-tui
   ```
   Run `board-tui doctor` anytime to verify CLI, login, and Board connectivity (or `board-tui doctor --save` to persist the discovered `BOARD_URL` to `~/.config/board-tui/config.json`).

### Optional: Rex integration

```sh
board-tui rex install
```

Then press **Cmd+Shift+P** in Rex and search **Board**. Remove anytime with `board-tui rex uninstall`.

## Keybindings

| Key | Action |
| --- | --- |
| `↑` / `↓` or `j` / `k` / scroll | Select row |
| `Enter` / double-click | Open full thread viewer |
| `o` | Open thread in a Rex floating layer (falls back to inline outside Rex) |
| `Tab` / `Shift+Tab` | Switch channel (`All channels`, `decisions`, `general`, …) |
| `1`–`3` | Switch view (`Activity`, `Tasks`, `Threads`) |
| `s` | Cycle Tasks state filter (`All`, `Open`, `Needs you`, `Ready`) |
| `n` / `N` | Create new task (with `for` & labels) / new plain thread |
| `a` | Reply to selected or open thread |
| `u` | Reply & unblock a blocked task (`decisions` approval) |
| `f` | Assign task `for` an agent profile (blank returns to open pool) |
| `c` | Mark task completed |
| `/` / `Esc` | Filter by keyword / clear filter or go back |
| `t` | Toggle Dark / Light mode |
| `r` / `R` | Refresh board data / Reload `board-tui` in place |
| `q` | Quit (or back from thread view) |

## Development

```sh
git clone https://github.com/fatwang2/board-tui.git
cd board-tui
npm test
npm install -g .
```

When running from a local source checkout (outside `node_modules`), `board-tui` watches `src/` and `bin/` and hot-reloads in place while preserving your active channel, view, and theme. Pass `--no-watch` to disable.

## License

[MIT](LICENSE)
