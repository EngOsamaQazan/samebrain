# Installing samebrain (instructions for the AI agent)

> **You are an AI agent (Cursor, Claude Code or Codex) and the user asked you to install samebrain.**
> Follow these steps in order. Do not rewrite or edit `samebrain.js`. Do not assume the operating system, shell or which tools are installed: check. Every command that changes a configuration file takes a backup first, in `~/.samebrain/backups/`.

samebrain gives Cursor, Claude Code and Codex one shared memory per project: tasks, session log, decisions and patterns. It also captures each agent's last reply at the end of every turn, and keeps MCP servers (and claude.ai connectors) in sync between the three tools. It works for every project on the machine, with no per-project setup.

## 1. Check the machine

Report what you find in one short list:

1. **OS and shell:** `win32`, `darwin` or `linux`; PowerShell, cmd, bash or zsh. If the user runs tools both on Windows and inside WSL, each has its own home folder: install in each one separately.
2. **Node.js:** `node -v` must be 18 or newer. If Node is missing, stop and ask the user to install it from https://nodejs.org.
3. **Tools present:** `~/.cursor/`, `~/.claude/` (or `~/.claude.json`), `~/.codex/`. Tools that are missing are skipped, and running `install` again after installing them adds them.
4. **Previous setups:** a `~/.ai-hub/` folder (samebrain 2.x under its old name: migrated automatically) or `~/.claude/hooks/cursor-bridge.js` (an older bridge: its hooks are replaced).

## 2. Ask the user (one short message, only what is open)

1. **Language** for the protocol and templates: English (default) or Arabic.
2. **MCP sync:** keep MCP servers in sync between the three tools (default: yes)?
3. **claude.ai connectors:** copy the user's claude.ai connectors into Cursor and Codex (default: yes)? Connectors whose sign-in only works inside claude.ai are never copied.

If the user already answered, or asked for the defaults, go straight on.

## 3. Install

Run one of these (the first is preferred):

```bash
npx -y github:EngOsamaQazan/samebrain install --lang en
```

If `npx` cannot reach GitHub, download the single file and run it:

```bash
# macOS / Linux
curl -fsSL https://raw.githubusercontent.com/EngOsamaQazan/samebrain/main/bin/samebrain.js -o /tmp/samebrain.js && node /tmp/samebrain.js install --lang en
```

```powershell
# Windows PowerShell
irm https://raw.githubusercontent.com/EngOsamaQazan/samebrain/main/bin/samebrain.js -OutFile "$env:TEMP\samebrain.js"; node "$env:TEMP\samebrain.js" install --lang en
```

Use `--lang ar` for Arabic, `--no-mcp` to turn MCP sync off, `--no-cloud` to skip claude.ai connectors.

`install` copies itself to `~/.samebrain/bin/samebrain.js`, adds its hooks to each tool (keeping every existing hook), lets Claude Code and Codex write to `~/.samebrain`, adds a short protocol section to `~/.claude/CLAUDE.md` and `~/.codex/AGENTS.md`, and prints an **MCP plan without applying it**.

From now on, `samebrain` below means:

```bash
node "$HOME/.samebrain/bin/samebrain.js"
```

## 4. First MCP sync (needs the user's approval)

Show the user the MCP plan that `install` printed (or print it again with `samebrain mcp sync --dry-run`) and explain it: `+` adds a server to a tool, `~` updates it, `−` removes it, `=` means the same server already exists there under another name, `·` lists servers that belong to one tool and are never synced, `!` is a warning. Point out any `conflict` line: the newest file wins.

If the user wants to keep some servers or connectors out of sync (for example travel or shopping connectors that add noise to a coding agent):

```bash
samebrain mcp exclude <name> [<name> …]
```

Only after the user approves:

```bash
samebrain mcp sync
```

From then on, sync runs automatically at the start of every session in every tool.

## 5. Steps only the user can do

Tell the user, in one short list:

1. **Codex:** new hooks are skipped until trusted. Open Codex, run `/hooks` and trust the samebrain hooks (in the desktop app: *Settings → Hooks*). This is needed again only if the hook commands change.
2. **Cursor:** restart Cursor. For reliability, add this line under *Cursor Settings → Rules → User Rules*:
   `Follow the samebrain protocol. If no samebrain context was injected at session start, run: node "$HOME/.samebrain/bin/samebrain.js" context`
3. **Sign-ins:** remote MCP servers that use OAuth need one sign-in per tool: Cursor asks on first use; in Codex run `codex mcp login <name>`; in Claude Code use `/mcp`.

## 6. Verify (all must pass before you report success)

1. `samebrain doctor` ends with `all good` (warnings marked `!` are fine when explained).
2. From inside any project folder, `samebrain where` prints the project and its store, and `samebrain context --tool codex` prints `# samebrain | <project>`.
3. `samebrain mcp sync --dry-run` run twice shows no `+`, `~` or `−` lines.
4. Every configuration file you touched still parses (`~/.claude/settings.json`, `~/.codex/hooks.json`, `~/.cursor/hooks.json`, `~/.claude.json`, `~/.cursor/mcp.json`; `codex mcp list` if Codex is installed), and its earlier content is still there.

## 7. Report to the user

Briefly: what was found, what was installed, the MCP result per tool, the test results, the steps left for the user (section 5), and this quick check:

- In Cursor, inside a project: "log a test task", then "pause".
- Open a new Claude Code session in the same project and ask "what's pending?": it should show the task without being told.
- Open Codex in the same project and say "resume T-001".

## Optional: share a project's memory through git

By default each project's store lives in `~/.samebrain/projects/` on this machine. To keep it inside a repository (so teammates, other machines and cloud agents see it):

```bash
samebrain init <project-path> [--git track|ignore|exclude]
```

This moves the store to `docs/ops` and `docs/ai-memory`, adds a managed section to `AGENTS.md`, and makes `CLAUDE.md` import it. Use `--git exclude` for repositories shared with a team that should not see these files.

## Uninstall

```bash
samebrain uninstall
```

Removes the hooks, write permissions, protocol sections and skill links. Data stays in `~/.samebrain`; MCP servers already copied stay in each tool.
