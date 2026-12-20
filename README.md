# samebrain

**One memory for Cursor, Claude Code and Codex.**

Start a task in Cursor, continue it in Claude Code, finish it in Codex — each tool knows what the others did. samebrain gives the three agents a shared task queue, session log and memory for every project on your machine, captures each agent's last reply so nothing is lost when a session ends without a handoff, and keeps your MCP servers in sync between the tools.

- **Zero setup per project.** Open any folder in any of the three tools and its memory exists.
- **One file, no dependencies.** A single Node.js script (Node 18+), on Windows, macOS and Linux.
- **Never destructive.** Every config change is backed up, MCP changes are shown before the first sync, and `uninstall` removes everything samebrain added.

## Install

Paste this into Cursor, Claude Code or Codex:

```text
Install samebrain from https://github.com/EngOsamaQazan/samebrain — follow INSTALL.md.
```

The agent checks your machine, asks two or three questions, installs, shows you the MCP plan before applying it, and tests the result. See [INSTALL.md](INSTALL.md) for exactly what it does.

Or do it yourself:

```bash
npx -y github:EngOsamaQazan/samebrain install
node "$HOME/.samebrain/bin/samebrain.js" mcp sync --dry-run   # review
node "$HOME/.samebrain/bin/samebrain.js" mcp sync             # apply
```

Then: run `/hooks` once in Codex to trust the hooks, and restart Cursor.

## How it works

```
                 ┌────────────── ~/.samebrain ──────────────┐
 Cursor ───┐     │ projects/<project>/ops/WORK_QUEUE.md      │
           │     │                   /ops/SESSION_LOG.md     │
 Claude ───┼──►  │                   /memory/{decisions,…}   │  ◄── injected at session start
 Code      │     │ memory/  (cross-project)                  │
           │     │ live/    (last reply of every session)    │  ◄── captured at end of each turn
 Codex ────┘     └───────────────────────────────────────────┘
```

| Piece | How each tool gets it |
|---|---|
| **Protocol** (where to read and write, when to log) | `~/.claude/CLAUDE.md` and `~/.codex/AGENTS.md` (a managed section), and injected at session start for Cursor |
| **Session start context**: active task, recent sessions from all tools, unlogged sessions, memory index, other projects | `SessionStart` hook (Claude Code, Codex), `sessionStart` hook (Cursor) |
| **Automatic capture** of the agent's last reply | `Stop` hook (Claude Code, Codex), `afterAgentResponse` hook (Cursor) |
| **MCP servers** | synced between `~/.cursor/mcp.json`, `~/.claude.json` and `~/.codex/config.toml`, and per project between `.cursor/mcp.json`, `.mcp.json` and `.codex/config.toml` |
| **claude.ai connectors** | Claude Code has them natively; samebrain copies them into Cursor and Codex |
| **Skills** | your skill folders are linked so each tool sees the others' skills |
| **Cursor rules** | `.cursor/rules/*.mdc` are indexed for Claude Code and Codex at session start |

A **project** is the nearest git root above the folder you open (or the folder itself when there is no repository). Its store lives in `~/.samebrain/projects/<name>-<hash>/`. Your home folder is never treated as a project.

### Share a project's memory through git (optional)

```bash
samebrain init [project-path] [--git track|ignore|exclude]
```

Moves that project's store into the repository (`docs/ops`, `docs/ai-memory`), adds a managed section to `AGENTS.md` and makes `CLAUDE.md` import it. Teammates, other machines and cloud agents then see the same memory. Anything already logged moves with it.

## Commands

`samebrain` means `node "$HOME/.samebrain/bin/samebrain.js"`.

| Command | What it does |
|---|---|
| `install [--lang en\|ar] [--no-mcp] [--no-cloud] [--no-skills]` | install or update; safe to run again |
| `doctor` | check the whole installation |
| `where` | this project's store paths |
| `context [--tool codex]` | what gets injected at session start here |
| `status` | every project: active task and last session |
| `recall [word]` | search memory, session logs and captured replies across all projects |
| `log --tool <t> --title "…" [--done "…"] [--next "…"] [--task T-XXX]` | append a session entry |
| `mcp sync [--dry-run] [--force]` | sync MCP servers now |
| `mcp list` | servers in each tool |
| `mcp remove <name> [--project]` | remove a server from every tool |
| `mcp exclude <name…> [--remove]` | keep servers or connectors out of sync |
| `cloud list` · `cloud refresh` · `cloud push [name…]` | claude.ai connectors: list, re-read, publish local remote servers as connectors |
| `init [dir] [--git …]` | keep a project's store in its repository |
| `uninstall` | remove everything samebrain added (your data stays) |

Agents use the same commands, and understand plain requests: *"what's pending?"*, *"log task …"*, *"pause"*, *"resume T-003"*, *"search memory for …"*.

## MCP sync rules

- Add, change or remove a server in **one** tool; the others follow at their next session start.
- Tool-specific settings stay with their tool: `disabled`/`enabled`, Codex `enabled_tools`, timeouts, OAuth settings.
- **Conflicts:** the same server changed differently in two tools → the most recently modified file wins, and you are told.
- **Mass deletions are blocked:** if half or more of your servers (and at least three) disappear at once, nothing is deleted until you run `mcp sync --force`.
- **Broken config files are skipped**, never rewritten.
- **The same server under two names** (same URL or command) is left alone instead of duplicated.
- **Never synced:** servers a tool injects for itself (such as Codex's `node_repl`) and bridges that read another tool's config file. Add your own with `mcp exclude`.
- **Translations:** Cursor's `${env:X}` ↔ Claude Code's `${X}` ↔ Codex `env_vars` / `bearer_token_env_var` / `env_http_headers`; `${workspaceFolder}` is resolved for the tools that lack it.
- **What cannot be synced:** SSE servers to Codex (Codex has no SSE transport), server names with spaces or dots to Claude Code and Codex, and connectors whose sign-in only works inside claude.ai (Anthropic-hosted ones and Google's `*.googleapis.com`). samebrain tells you each one.
- **Sign-ins are never copied.** A remote server that uses OAuth needs one sign-in per tool.

## Limits

- **Codex asks you to trust new hooks** (`/hooks`, once). This is a deliberate safety feature of Codex.
- **Cursor's session-start injection is not always delivered.** Add the User Rule shown by `install` so Cursor falls back to `samebrain context`.
- **Cloud agents** (Codex cloud, Cursor background agents, Claude Code on the web) cannot see `~/.samebrain`. Use `samebrain init` for projects you run in the cloud.
- **Each machine has its own `~/.samebrain`.** To share the cross-project memory between machines, make `~/.samebrain/memory` a private git repository.
- **Codex permission profiles:** if your Codex config uses `default_permissions`, samebrain does not edit it; add `~/.samebrain` to your profile's writable roots yourself.

## Safety and privacy

samebrain runs only on your machine and makes no network requests of its own (`cloud refresh` asks your local `claude` CLI). Memory files are plain Markdown that you can read and edit. The protocol forbids agents from writing secrets into memory or logs, and MCP configuration (which may hold tokens) is never copied into memory. Every configuration file is backed up to `~/.samebrain/backups/` before it is changed.

## Development

```bash
node --test
```

Tests run on Windows, macOS and Linux with Node 18, 20 and 22 on every push.

## License

[MIT](LICENSE) © Osama Qazan
