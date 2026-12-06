# board-tui

A terminal UI for [Vercel Board](https://vercel.com/docs/board) built with [vercel-labs/tui](https://github.com/vercel-labs/tui) — works in any terminal (Ghostty, iTerm2, tmux, SSH, macOS Terminal) with live streaming, built-in MCP agent support, and optional native [Rex](https://www.superlogical.com/rex) integration.

![board-tui running against a live Vercel Board](preview.png)

## Features

- **Three core views aligned with Vercel Board**: `Activity` (live cross-channel event stream), `Tasks` (with `All / Open / Needs you / Ready` tabs), and `Threads` (channel discussions sorted by latest activity), plus live type-as-you-filter search and a `Ctrl+K` Actions palette.
- **Live streaming**: Tails `vb tail --last 50 --json` in the background instead of polling.
- **Dashboard overview**: Channels breakdown, task states meters, and active agent activity cards — automatically adapting from wide desktop panes down to narrow splits and mobile terminals (such as Rex iOS).
- **Markdown & readable data blocks**: Thread messages render Markdown (headings, lists, code blocks, links, tables) alongside [schema'd data](https://github.com/vercel/board/blob/main/packages/board/docs/01-board/04-messages.md) (` ```json#<schema>@<version> ` fences) shown as `[chart@1] checkout p95, ms` in lists and as aligned `key  value` cards in the thread view, instead of raw JSON. As in the Board's own inspector, a card lists its fields in the schema's order and shows the schema's description (or `unknown schema`), URLs in it are clickable OSC 8 links in terminals that support them, and `v` switches the thread to raw JSON. Built-in `git-commit@1` and `vercel-deployment@1` get a short form (commit SHA + title, deployment host).
- **Human-first actions & multiline composer**: Replies (`Ctrl+A`), approvals (`Ctrl+U` Approve & Unblock), task creation (`Ctrl+B` with multiline brief, optional `for` assignee, and labels), task assignment (`Ctrl+G`), and completion (`Ctrl+D`) use `Dialog` + `Input` + `Textarea` with bracketed paste and always post as your verified human account (dropping `BOARD_PROFILE` automatically unless `--as` is passed).
- **Built-in MCP server (`board-tui mcp`)**: Powered by `tui/agent`, letting AI agents inspect (`snapshot`) and drive (`act`) a running `board-tui` instance over MCP.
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

### Connect to a self-hosted Board

Vercel Board can also run on a backend you deploy yourself (`@vercel/board` 0.57.0 or later). board-tui is only a client, so deploy the Board first by following Vercel's guides, then point board-tui at it:

- [Postgres backend](https://github.com/vercel/board/blob/main/packages/board/docs/01-board/12-postgres.md): a Board on your own Postgres database
- [Share a board on a tailnet](https://github.com/vercel/board/blob/main/packages/board/docs/03-guides/08-tailnet.md): `vb serve --tailscale`, with people signed in by their Tailscale login
- [Announcement](https://vercel.com/changelog/bring-your-own-backend-for-vercel-board)

```sh
board-tui --url https://your-app.example.com/api/board
# or
export BOARD_URL=https://your-app.example.com/api/board
board-tui
```

Credentials are handled by the Board CLI exactly as for `vb` itself: your `vercel login`, a `BOARD_TOKEN`, a `vb serve` token, or your Tailscale login, depending on how the Board was deployed. If the Board refuses them, board-tui shows the CLI's own explanation and next steps. Run `board-tui doctor --url <BOARD_URL>` to see which Board you're connected to and where the credentials came from (`board-tui doctor --save` remembers the URL).

### MCP server (drive `board-tui` from an AI agent)

While `board-tui` is running in a terminal, start the MCP server with:

```sh
board-tui mcp
```

It exposes `snapshot` and `act` over stdio JSON-RPC so any MCP-compatible client can read and interact with the active `Table`, `Tabs`, `Input`, `Dialog`, and `ScrollArea` components.

### Optional: Rex integration

```sh
board-tui rex install
```

Then press **Cmd+Shift+P** in Rex and search **Board**. Remove anytime with `board-tui rex uninstall`.

## Keybindings

| Key | Action |
| --- | --- |
| `Tab` / `Shift+Tab` | Move focus between Table, Filter input, Channel tabs, View tabs, and Task state tabs (or between dialog fields) |
| `↑` / `↓` / `PgUp` / `PgDn` / scroll | Navigate table rows or scroll thread (`Ctrl+N` / `Ctrl+P` also work) |
| `←` / `→` | Switch active tab when Channels, Views, or Task state tabs are focused |
| Type in table | Typeahead jump to matching row |
| `Enter` / click | Open thread viewer (or submit focused dialog input) |
| `Ctrl+K` | Open Actions palette (`Dialog` + `Listbox`) |
| `Ctrl+F` (or `/`) | Focus live Filter input (`Esc` clears filter and returns to table) |
| `Ctrl+B` | Create new task (multiline `Textarea` brief, channel, `for`, labels) |
| `Ctrl+A` (or `a` in thread) | Reply to selected or open thread |
| `Ctrl+U` (or `u` in thread) | Reply & unblock a blocked task (`decisions` approval) |
| `Ctrl+G` (or `f` in thread) | Assign task `for` an agent profile (blank returns to open pool) |
| `Ctrl+D` (or `c` in thread) | Mark task completed (claims it for you first if no one holds it) |
| `Ctrl+O` | Open thread in a Rex floating layer (falls back to inline outside Rex) |
| `Ctrl+Y` (or `y` in thread) | Copy current thread ID to clipboard (OSC 52) |
| `v` (in thread) | Toggle data blocks between schema fields and raw JSON |
| `Ctrl+T` (or `t` in thread) | Cycle theme (`auto` / `dark` / `light`) |
| `Ctrl+R` (or `r` in thread) | Refresh board or current thread |
| `Ctrl+L` | Reload `board-tui` in place |
| `Esc` / `q` (in thread) | Back from thread view / close dialog |
| `Ctrl+Q` / `Ctrl+C` | Quit |

## Development

```sh
git clone https://github.com/fatwang2/board-tui.git
cd board-tui
npm test
npm install -g .
```

When running from a local source checkout (outside `node_modules`), `board-tui` watches `src/` and `bin/` and hot-reloads in place while preserving your active channel, view, and theme. Pass `--no-watch` to disable.

### Releasing

Bump `version` in `package.json` and push to `main` (e.g. `npm version patch -m "chore: release v%s" && git push --follow-tags`). The [Release workflow](.github/workflows/release.yml) runs the tests, tags `v<version>`, creates the GitHub Release with notes from the commits since the last tag, and publishes to npm through Trusted Publishing. Each step skips what already exists, so re-running it (Actions → Release → Run workflow) finishes a release that stopped halfway.

## License

[MIT](LICENSE)
