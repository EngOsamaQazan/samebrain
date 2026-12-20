# Changelog

## 3.0.0

First public release as **samebrain** (previously an internal tool called ai-hub).

- Works for every project with no per-project setup: each project's store lives in `~/.samebrain/projects/`. `samebrain init` keeps it in the repository instead.
- End-of-turn capture of each agent's last reply (Claude Code and Codex `Stop`, Cursor `afterAgentResponse`), shown to the next session when no handoff note was written.
- Claude Code and Codex may write to `~/.samebrain` (`permissions.additionalDirectories`, `sandbox_workspace_write.writable_roots`); Codex permission profiles are never edited.
- Cursor receives the protocol at session start.
- `where` command; `recall` also searches captured replies.
- Automatic migration from ai-hub 2.x (`~/.ai-hub`).
- English by default; Arabic with `--lang ar`.

## 2.x (ai-hub)

- Three-way MCP sync with conflict handling, a mass-deletion guard, tool-local server protection and same-server detection.
- claude.ai connectors copied into Cursor and Codex; `cloud push` to publish local servers as connectors.
- Repository mode: `AGENTS.md` as the single rule source, `CLAUDE.md` importing it.
