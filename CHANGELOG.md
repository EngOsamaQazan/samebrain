# Changelog

## 4.0.2

- A Claude stage that finished its work is no longer thrown away because one optional tool was denied. It counts as done only after a successful turn on the requested model whose report starts with a DONE line. A blocked, empty or unconfirmed report still stops the stage, and the denied action stays denied.
- `samebrain jobs ID` shows what was denied in `receipt.permissionDenials`: the count and up to 20 tool names with project-relative paths. Commands, queries and edit contents are never kept, and external or sensitive paths are masked.
- Retrying a failed stage clears its receipt and timestamps, and keeps the last denials in `previousDenials`.
- On Windows, a finished stage is no longer reported as failed because an antivirus or indexer held the job file for a moment.

## 4.0.1

The first published 4.x release. 4.0.0 was only on `main`, so its install links did not work.

- The install command works again, with the one-file fallback when `npx` is missing.
- Automatic routing works from the Claude desktop app, which sets Anthropic's own address. Any other address or key is still refused.
- A request to review without changes gets no stage that can write. Before, words such as "do not change anything" or Arabic words that contain a verb could add one.
- Verification fails when any test, lint or build command failed, also when a later command succeeded. `route` accepts `--check`.
- A finished stage is no longer marked as failed because its report mentions a field such as `password: string` or has Windows line ends. Requests with Windows line ends are accepted.
- A failed or interrupted automatic job is parked with its reason and no longer blocks other requests. Sending the same request again resumes a job that never started.
- Stopping an automatic run also stops the model it started.
- The first automatic run on Windows no longer times out while Codex prepares its sandbox in the background. A check the sandbox refuses is reported with the reason.
- The Cursor routing rule is updated and removed by later releases. A rule you edited stays.

## 4.0.0

- Local Arabic and English task routing for existing Claude Code and Codex sessions. Review, core work, UI and verification have separate owners, with ordered handoff and explicit failure recovery.
- Manual workers remain the default. Explicit one-shot runs and opt-in automatic routing launch native subscription CLIs. A device default can cover existing and future projects, with per-project overrides. Login alone does not establish credit eligibility.
- Windows workers use an independent sandbox. Job reports include stage timestamps and verification command receipts. Nested routing is blocked. There is no paid fallback or automatic retry.
- Separate private queue per checkout. The existing active task, sessions, memory and MCP settings are unchanged.

## 3.2.1

- Backups stay safe when the computer's local time goes back (another time zone, the end of daylight saving, a corrected clock). Before, with more than 20 backups of a file, cleanup could then delete the original, or the backup it had just made.
- A tool you turn off with `--tools` is now cleaned up: samebrain's hooks, write access and protocol text leave it, and your own settings stay. Before, they stayed in place.
- A missing or turned-off tool is no longer shown as a warning in `doctor`.
- macOS: a project opened with different capitals or accents in its path is the same project; `claude` and `codex` installed with Homebrew are found from apps started in the Dock; the Codex window gets your `PATH` and `CODEX_HOME`.
- README: corrected what it says about write access, backups, and settings files with comments.

## 3.2.0

- Approving the hooks in Codex no longer means searching for a setting: `install` opens a Codex window once, where Codex asks "Hooks need review" and the user chooses "Trust all and continue". It works with the Codex CLI, the desktop app and the editor extensions. The answer itself stays with the user. `--no-open` turns this off.
- `install` and `doctor` ask Codex whether the hooks are trusted, and say nothing more about it once they are.
- The closing message says where the same setting is in the desktop app, and that samebrain already works in Codex without it.

## 3.1.1

- On Windows, a project opened by its short path name (such as `C:\Users\LONGNA~1\…`) is now the same project as under its full name. Before, a git worktree opened that way got a separate memory.
- Two regression tests now fail on 3.0.0 as intended.

## 3.1.0

Installing is now one pasted sentence: one command, no questions, no git needed. This release also fixes what an adversarial review of 3.0.0 found. Update by pasting the install sentence again; data, settings and existing hooks are kept.

**Security and data safety**
- Claude Code's private (local-scope) MCP servers were copied into project files such as `.mcp.json`, credentials included. They no longer leave Claude Code. `doctor` lists copies 3.0.0 already made.
- Agents could write to all of `~/.samebrain`, including the script every tool's hooks run. They may now write to `projects/` and `memory/` only.
- Backups taken in the same second overwrote each other, so an original could be lost. Each file now has its own backups, the original is kept, and nothing is written when a backup fails.
- A user hook such as `github.js hook …` could be mistaken for samebrain's and removed.
- An emptied config file, or `mcp remove` with a mistyped name, could delete servers from every tool.
- `--help`, `--dry-run` and mistyped options ran the command anyway. Unknown options are now errors that change nothing.
- Text from a cloned repository's store no longer appears in other projects, and injected notes are labelled as information. Common key formats are masked in captured replies.

**MCP sync is off until you approve a plan**
- Only `mcp sync` can start it. Project files join per project with `mcp sync --project`. Projects 3.0.0 already synced keep syncing.
- First-sync conflicts copy nothing until you choose with `--prefer <tool>`.
- `cwd`, `envFile` and `${VAR:-default}` are reported where a tool cannot express them, instead of being dropped.

**Memory**
- One session's handoff note no longer hides another session's unlogged work, and logged sessions are no longer listed as unlogged.
- Git worktrees share their main checkout's memory. Without git, commands run in a subfolder use the project that was opened.
- `recall` matches words in any order, skips samebrain's own templates, shows the newest first and still finds renamed projects.
- A long task keeps its next step, and anything left out of the injected context is named.
- `samebrain context` includes the protocol, so Cursor's fallback rule works.

**Install and doctor**
- `install` prints progress, verifies itself and exits with an error when anything failed or no tool was found.
- `doctor` shows when Codex's hooks last ran.
- Existing hooks stay byte-identical on update, so Codex does not ask for trust again. On Homebrew, hooks use the unversioned Node path.
- Uninstall also removes the skill links samebrain made and restores `CLAUDE.md` exactly.

**Changed for existing users:** a project whose store is in its repository is listed under "Other projects" only after `samebrain init` was run in it once on this machine.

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
