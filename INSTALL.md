# Installing samebrain (instructions for the AI agent)

> **4.0 branch preview** · Until v4.0.0 is released, use a checked-out copy of this branch. Run the Node.js check below, then run `node bin/samebrain.js install --no-open` from the checkout and follow step 3. Skip the tagged downloads in step 2 for the preview. Routing stays off until explicitly configured per checkout as described in README.md.

> You are an AI agent (Cursor, Claude Code or Codex) and the user asked you to install or update samebrain.
> It is one command and needs no questions. Do not edit `samebrain.js`, and do not run anything that is not listed here.

## 1. Check Node.js

`node -v` must print 18 or newer. If it does not, offer to install Node.js for the user (Windows: `winget install OpenJS.NodeJS.LTS`, macOS: `brew install node`, or https://nodejs.org) and wait for a yes.

## 2. Install

The command downloads one file from GitHub and writes to the user's home folder. If your tool runs commands in a sandbox, request approval for it once. If the user writes to you in Arabic and `~/.samebrain` does not exist yet, add ` --lang ar` at the end. Updates keep the language.

Tools that are not on the machine are skipped by themselves. Only if the user says they do not use one of the three, add ` --tools ` with the ones they do use, such as ` --tools cursor,claude`. That also removes samebrain from the other one, and updates keep the choice.

macOS, Linux, or Git Bash:

```bash
npx -y https://codeload.github.com/EngOsamaQazan/samebrain/tar.gz/refs/tags/v4.0.0 install
```

Windows PowerShell or cmd:

```powershell
npx.cmd -y https://codeload.github.com/EngOsamaQazan/samebrain/tar.gz/refs/tags/v4.0.0 install
```

Only if `npx` is missing or fails to download:

```bash
curl -fsSL https://raw.githubusercontent.com/EngOsamaQazan/samebrain/v4.0.0/bin/samebrain.js -o /tmp/samebrain.js && node /tmp/samebrain.js install
```

```powershell
irm https://raw.githubusercontent.com/EngOsamaQazan/samebrain/v4.0.0/bin/samebrain.js -OutFile "$env:TEMP\samebrain.js"; node "$env:TEMP\samebrain.js" install
```

## 3. Report

`install` checks its own work.

- **Exit code 0:** relay its closing message (from "samebrain is ready" to the end) to the user in their language. Keep the commands and the Cursor rule exactly as printed. They are for the user, so do not run them yourself, and never approve Codex's hooks on the user's behalf. Leave out npm's own notices, and add no steps of your own.
- **Any other exit code:** samebrain is not ready. Show the user the lines marked `✗`, help fix them, and run the same command again. Never report success.

## What it changes

Every file is backed up to `~/.samebrain/backups/` before it is changed, and existing content is kept.

| Tool | Changes |
|---|---|
| Claude Code | two hooks and write access to the shared memory in `~/.claude/settings.json`; a marked section in `~/.claude/CLAUDE.md` |
| Codex | two hooks in `~/.codex/hooks.json`; write access to the shared memory in `~/.codex/config.toml`; a marked section in `~/.codex/AGENTS.md` |
| Cursor | two hooks in `~/.cursor/hooks.json` |
| All | the tool itself and its data in `~/.samebrain/`; links in `~/.claude/skills` and `~/.agents/skills` so each tool sees the others' skills |

MCP servers are **not** touched. If the user later asks to sync them, run `node "$HOME/.samebrain/bin/samebrain.js" mcp sync --dry-run`, explain the plan (it can copy tokens between the tools' config files), and run it without `--dry-run` only after a yes.

## Update, check, uninstall

- **Update:** follow this file again. Data and settings are kept.
- **Check:** `node "$HOME/.samebrain/bin/samebrain.js" doctor`. A `✗` is a problem. A `!` is a note, such as Codex's hooks waiting for the user's trust.
- **Uninstall:** `node "$HOME/.samebrain/bin/samebrain.js" uninstall`. The user's data in `~/.samebrain` and any MCP servers they synced stay.
