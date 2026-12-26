# samebrain

**One memory for Cursor, Claude Code and Codex.**

Start a task in Cursor, continue it in Claude Code, finish it in Codex. Each tool knows what the others did, in every project on your machine. Any two of them are enough, on Windows, macOS or Linux.

## Install

For a pre-release checkout, preview with `node bin/samebrain.js route --dry-run --stdin --plan device:astra` from the repository root. The instructions below follow the main release.

Paste this into Cursor, Claude Code or Codex:

```text
Install samebrain for me by following https://raw.githubusercontent.com/EngOsamaQazan/samebrain/main/INSTALL.md
```

بالعربية:

```text
ثبّت لي samebrain باتباع التعليمات في https://raw.githubusercontent.com/EngOsamaQazan/samebrain/main/INSTALL.md
```

That is the whole setup: one command, no questions, nothing to configure per project. It needs Node.js 18 or newer. If you use Codex, the installer opens a Codex window that asks about the new hooks: choose **Trust all and continue**, then close it. If no window appears, use Settings → Hooks → User config → **Trust all** in the Codex app. Only you can give that approval; that is Codex's own safety rule. samebrain works in Codex without it, but does not load the memory and save replies by itself. Paste the same sentence again to update.

Tools you do not have are skipped. If you have one but do not use it, say so when you install (*"I don't use Codex"*). If you add a tool later, paste the sentence again.

## Use

Just talk to your agent. These work in every tool you connected:

| Say | What happens |
|---|---|
| *"What's pending?"* | the active task, then paused ones, then ideas you noted |
| *"Log task: add invoice export"* | a new task, shared by all tools |
| *"Pause"* · *"Resume T-003"* | stop here, continue in any tool |
| *"What did we do about the login bug?"* | searches notes, sessions and past replies in every project |
| *"Sync my MCP servers"* | shows what could be shared between your tools, and copies it only after you say yes |

If you close a session without saying anything, its last reply is still there for the next one.

## Route work to subscription sessions

Use `node "$HOME/.samebrain/bin/samebrain.js"` in place of `samebrain` if it is not on PATH. Install as described above, trust the hooks in the official clients, and start fresh sessions.

Preview a plan in any folder. This performs no network, login or queue operations.

```sh
samebrain route --dry-run "Analyze dependencies, implement the API, design a frontend and run tests"
samebrain route --dry-run "حلّل المشروع، طوّر API للفواتير وصمّم واجهة ثم شغّل الاختبارات"
```

### Session planning in 4.1

With routing enabled, the coordinator in the current turn chooses the necessary stages
and owners. It submits a compact plan along with the sanitized request. There is no
additional planning turn, SDK or API key. A shell cannot see an open chat. Omitting
`--plan` uses the local Arabic/English rules. The `planner` field records how the
decision arrived, without authenticating who authored the plan.

```sh
printf '%s' 'Analyze dependencies, build the API and UI, run tests' |
  samebrain route --dry-run --stdin --plan analysis:fable,implementation:opus,frontend:astra,verification:astra
printf '%s' 'افحص حالة البطارية على الهاتف المتصل عبر ADB فقط' |
  samebrain route --dry-run --stdin --plan device:astra
```

Use only relevant stages. Put analysis first and verification last when present.
Analysis can go to Fable, Opus or Astra. Implementation and standalone general
work use Opus or Fable. UI and verification use Astra. An incompatible owner
is corrected in the plan and flagged as `incompatible_tools`. A stage cannot
supply its own shell, model ID, scope or permission flags. Each worker receives
the original constraints. Always check ambiguous plans and negations.

In automatic mode, `analysis:fable+astra` allows Astra to cover read-only analysis
if the Claude executable is missing before work starts. Both owners must be
included and no later stage can require the missing client. The runner checks
the replacement again. A denial, quota issue, login failure or sandbox error
never triggers this fallback. Inspect `jobs ID` when `stop` is true or the CLI
prints `SAMEBRAIN_STOP`. Do not take over directly. Permission denials store
fixed tool and reason labels where available. After user review, remove a denied
job only if appropriate and submit a fresh authorized request. Retry is blocked.

### Android devices

Physical device work is a standalone live handoff, including under `--auto`.
Preview does no I/O with ADB. Submission checks the Astra allowlist and looks
for ADB in the SDK or PATH. A missing dependency parks the job. A ready
handoff shows `handoff: "live_codex"`. Only an existing authorized Astra session
in this checkout should use `samebrain worker --job ID`. The claim checks login
and runs only `adb devices`, requiring exactly one ready target. Resolve a failed
probe before explicitly requeuing with `samebrain jobs retry ID`.

The host agent must verify the device, app, SIM and user authorization before
acting. Keep inspection read-only where requested. Stop on ambiguity, changed
targets or missing permissions. Never delete data, uninstall apps, change
authentication or elevate permissions. Report verified results from the same session
with `samebrain finish ID 1 --stdin`, use `--failed --stdin` for incomplete work or
`--denied` alone for a permission refusal. Omit identifiers and raw logs.
Samebrain does not operate the phone or independently verify the worker's report.

Planning uses the current session's allowance. Real worker turns consume their
respective subscriptions. Leave paid extras and automatic credit purchases off.
Login status alone cannot establish that a provider will charge zero.

### Automatic runs in a trusted workspace

The one-file fallback install does not include this part. Start in the directory that
the models may read and change. Keep secrets and unrelated files outside it.
The router selects stages from the request. There is no required input filename,
output format, framework or task fixture. A writing task may use only Opus.
A combined task can use all three models in sequence.

Before opting in, confirm your provider accounts have included usage for the
selected models and turn off paid usage credits and overages. CLI login alone
does not establish this. Claude Code in print mode can spend enabled credits
without displaying a prompt. Samebrain cannot change those account settings.
It rejects API overrides, requires native subscription logins, checks for Max
or Ultra for Fable, and stops on missing Codex quota data, available credits or
more than 85% usage in a reported window. The percentage is a local margin.

For one request, run a command like the following. Use `--stdin` for longer
requests. The optional `--check`, also accepted by `route`, requires the named command to succeed in
the verification stage. It is not executed by the host.

```sh
samebrain run --included-only --check "node --test" "Analyze the requirements, implement a booking function with tests, design an Arabic UI and run tests"
samebrain run --included-only "Review the project architecture and list the dependencies"
```

To have every future `route` request in this checkout launch its workers,
enable automatic mode explicitly. Only enable it where all three models are
covered. Each invocation processes its own job and exits. No daemon or global
prompt interception is installed. `--dry-run` always stays offline.

```sh
samebrain router on --included fable,opus,astra --auto
samebrain route "حلّل المتطلبات وطوّر دالة لإدارة المخزون وصمّم واجهة وشغّل الاختبارات"
samebrain router off
```

### Device defaults for existing and future projects

After checking the subscription settings above, use the following commands
to select a device default and inspect its effective value inside a project.

```sh
samebrain router --global on --auto --included fable,opus,astra
samebrain router --global
samebrain router
```

Start a fresh Codex, Claude Code or Cursor agent session. The session hook and
managed instructions ask the coordinating agent to submit each sanitized work
request once with `route --stdin --plan …`. The clients retain control of tool approvals.
This does not intercept raw messages. Questions, router administration, worker
prompts and requests excluded from delegation stay with the original agent.
The initiating client still uses its own plan. Check its extra usage settings too.

Use `router off` for a project exception, `router inherit` to remove that exception,
or `router --global off` to pause every inheriting project. Explicit project
settings take priority. Existing queues pick up default changes at the next
claim. No project files or running stages are changed by the global switch.

Claude runs with restricted project file tools. Codex runs with workspace write
access for interface tasks and read-only access for verification. Windows
launches a standalone sandbox with a Node probe before starting any model.
The runner does not disable isolation or approve external operations. Tasks
requiring network services, elevated access, installation, deployment or
additional connectors may need a separate workflow. Tests that must write
inside the repository can be blocked by the read-only verification sandbox.

Use `samebrain jobs ID` to inspect timestamps, reports and command receipts.
A job that fails, is interrupted or does not pass its preflight is parked with the
reason, and later requests continue. For recoverable project failures only, inspect the workspace and run
`samebrain run --included-only --job ID` to resume it. There is no automatic retry. Disabling automatic mode stops
new automatic claims and does not kill an in-flight command.

### Single-job subscription trial (original demo)

The explicit `trial` command starts real CLI turns for the synthetic tasks.json demo.
Use a dedicated folder with public sample data and the checkout's `bin/samebrain.js`.
This experiment does not install hooks or enable the persistent worker allowlist.
It uses the local job ID and writes analysis.txt, summary.cjs, index.html and verification.txt.
The page shows a static snapshot. The trial is scoped to this demo.

Only use `trial ID --included-only` after checking Claude usage credits are disabled,
Fable and Opus are included, and ChatGPT has included usage with paid extras off.
This flag records your confirmation for one invocation. It cannot disable overages.
Non-interactive Claude may spend credits without a prompt if enabled. The trial checks
Claude subscription login, requires Max or Ultra for Fable, and checks Codex remaining
allowance and absence of credits before each Codex launch. Stop if unsure.

1. Copy the files from `examples/queue-demo` into a fresh folder outside this repository.
   Rename checks.cjs to checks.test.cjs there. The six synthetic tasks exercise all four known states. The tests expect a flat
   summary with total, queued, running, done and failed fields.
2. Queue a task via `route "Analyze tasks.json, implement a Node function, design an Arabic RTL dashboard and run tests"`.
3. Run `trial ID --included-only`. Each step receives previous results. Check `jobs ID`.
   No retry is automatic. Inspect a failed job and its files before `jobs retry ID`.
4. If Codex cannot start an isolated shell, a pending verification alone can accept
   the local demo's four passing Node TAP cases via `trial ID --included-only --tap-stdin`.
   Pass only freshly generated output from trusted local tests. This records a review
   of host-run tests, and does not claim Codex executed them.

### Manual sessions (default when automatic mode is off)

- In manual mode, `route` queues work for existing Claude Code and Codex sessions on the same machine. Only login status is probed at handoff.
- Normal turns in those sessions consume their own allowance. Login status cannot verify remaining quota, model entitlement, the active reasoning level, paid credits or overage settings. **Leave routing off unless each enabled model is included and paid usage is disabled at the provider.** Do not enable Fable if it says “Requires usage credits”. Recheck when billing settings change. The allowlist is your confirmation, not a provider spending cap.
- An absent, unrecognized or excluded model leaves its work pending. There is no fallback, no automatic retry and no background `claude -p` or `codex exec`. No model is contacted to classify a prompt.
- See [Claude Code model billing](https://code.claude.com/docs/en/model-config) and [Codex plan usage](https://help.openai.com/en/articles/11369540-using-codex-with-your-chatgpt-plan).

### Manual worker workflow

1. In a trusted project, run `samebrain router on --included opus,astra,fable` once **only for confirmed models**. Omit any uncertain model, e.g. `samebrain router on --included opus,astra`. Use `samebrain router` to inspect the selection and `samebrain router off` to pause new claims. The allowlist is specific to this checkout.
2. Start a fresh coordinator session in Cursor, Claude Code or Codex. The session-start guidance asks it to queue new implementation requests once. You can also enqueue directly via `samebrain route "…"` or `samebrain route --stdin`. Save the returned job ID. This is cooperative routing, not interception of arbitrary app messages.
3. In this **same checkout**, open your usual signed-in native workers with High effort selected. Their SessionStart hooks must report `claude-fable-5-2`, `claude-opus-5-6` or `gpt-6.3-astra`. Start a fresh session after switching models. Ask each worker to **“Run samebrain worker --wait 60, handle only your assignment, report the result with samebrain finish, then check for another ready step of this job. Stop if idle or quota is uncertain.”** A waiting worker receives the next matching stage automatically. Workers do not wake up after their wait expires. Cursor can coordinate, but cannot claim a Claude or Codex identity.
4. The claiming session reports `samebrain finish JOB_ID STEP --stdin` with a concise outcome, or adds `--failed`. Use `samebrain jobs` for the queue and `samebrain jobs JOB_ID --wait 60` for a combined report after completion, failure, blocking or timeout. Check the returned state before claiming success. Completion is self-reported. Verify the work before merging.

One stage runs at a time in FIFO order per checkout. In manual mode a failed stage blocks the queue until `samebrain jobs retry JOB_ID` or `samebrain jobs remove JOB_ID`. For abandoned running work, stop the old worker before using either command with `--stopped`. Pausing routing does not interrupt running sessions. After a crash, remove a leftover `router.json.lock` directory only after checking that no process owns it.

The private queue lives in `~/.samebrain/projects/<checkout-id>/router.json` apart from the shared work index, including in repo mode. No prompts are injected at session start. Use `--stdin` to avoid shell history, keep secrets out of tasks and results, and remove finished jobs when no longer needed. Local sessions and files are trusted. This is a coordination mechanism, not a sandbox.

## How it works

```
                 ┌────────────── ~/.samebrain ──────────────┐
 Cursor ───┐     │ projects/<project>/ops/WORK_QUEUE.md      │
           │     │                   /ops/SESSION_LOG.md     │
 Claude ───┼──►  │                   /memory/{decisions,…}   │  ◄── shown at session start
 Code      │     │ memory/  (cross-project)                  │
           │     │ live/    (last reply of every session)    │  ◄── captured at the end of each turn
 Codex ────┘     └───────────────────────────────────────────┘
```

- **One file, no dependencies.** A single Node.js script on Windows, macOS and Linux. Everything it stores is plain Markdown and JSON you can read and edit.
- **At session start** a hook gives the agent the active task, recent sessions from all tools, sessions that ended without a note, and an index of the project's memory.
- **At the end of each turn** a hook keeps the agent's last reply.
- **A short protocol** tells the agents when to write a note, a decision or a mistake. It lives in a marked section of `~/.claude/CLAUDE.md` and `~/.codex/AGENTS.md`; Cursor receives it at session start.
- **Skills** you installed in one tool are linked so the others see them.
- **A project** is the nearest git repository above the folder you open, or the folder itself when there is none. Git worktrees share their main checkout's memory. Your home folder is never a project.

## Commands

You rarely need these; your agent runs them. `samebrain` means `node "$HOME/.samebrain/bin/samebrain.js"`.

| Command | What it does |
|---|---|
| `doctor` | check the whole installation |
| `status` | every project: active task and last session |
| `recall [words]` | search memory, session logs and captured replies across all projects |
| `where` · `context` | this project's store · everything an agent is told about it |
| `log --tool <t> --title "…" [--done "…"] [--next "…"] [--task T-XXX]` | append a session entry |
| `mcp sync [--dry-run] [--project] [--prefer <tool>]` | sync MCP servers; `--project` includes this project's own |
| `mcp list` · `mcp remove <name>` · `mcp exclude <name…>` | see servers, remove one everywhere, keep one out of sync |
| `cloud list` · `cloud refresh` · `cloud push [name…]` | claude.ai connectors: list, re-read, publish local remote servers |
| `init [dir] [--git track\|ignore\|exclude]` | keep a project's store in its repository |
| `install [--lang en\|ar] [--tools …] [--no-mcp] [--no-cloud] [--no-skills] [--no-open]` | install, update or change settings (`--mcp`, `--cloud`, `--skills` turn them back on) |
| `uninstall` | remove samebrain's hooks, permissions, protocol text and skill links; your data and any MCP servers you synced stay |

### Share a project's memory through git (optional)

`samebrain init` moves the project's store into the repository (`docs/ops`, `docs/ai-memory`), adds a managed section to `AGENTS.md` and makes `CLAUDE.md` import it. Teammates, other machines and cloud agents then see the same memory. Use `--git exclude` in repositories whose other members should not see it.

## MCP sync (off until you ask)

Say *"sync my MCP servers"*. Your agent shows a plan, and nothing is copied until you approve it. From then on, a server you add, change or remove in one tool follows in the others at their next session.

- **It copies configuration, tokens included,** between `~/.cursor/mcp.json`, `~/.claude.json` and `~/.codex/config.toml`. claude.ai connectors are copied to Cursor and Codex. OAuth sign-ins are never copied; each tool asks once.
- **Project files are separate.** `.cursor/mcp.json`, `.mcp.json` and `.codex/config.toml` inside a project are synced only after `mcp sync --project` there. Servers you added privately in Claude Code (local scope) never enter them, and you are told when a file is tracked by git.
- **Conflicts:** if the tools already disagree before the first sync, nothing is copied until you pick a side (`--prefer`). Later, if both sides changed, the most recently modified file wins and you are told.
- **Deletions are guarded:** an emptied or broken file is skipped, and if half or more of your servers (at least three) disappear at once, nothing is deleted without `--force`.
- **What a tool cannot express is reported, not copied broken:** SSE for Codex, `cwd` for Claude Code, Cursor's `envFile`, Claude Code's `${VAR:-default}`, names with spaces or dots.
- Tool-specific settings (`disabled`, timeouts, `enabled_tools`) stay with their tool, and the same server under two names is not duplicated.

## Limits

- **Cursor's Agents Window** does not pass session-start context to the agent yet (a known Cursor issue; according to Cursor's forum, the editor panel and the CLI do). `install` prints one line to add under User Rules if you use it.
- **Cloud agents** (Codex cloud, Cursor background agents, Claude Code on the web) cannot see `~/.samebrain`. Use `samebrain init` for projects you run there.
- **Each machine has its own memory.** To share the cross-project part, make `~/.samebrain/memory` a private git repository.
- **JSON settings files with comments** are left unchanged. `install` names the affected file, continues with other steps, then exits with code 1.
- **Codex permission profiles** (`default_permissions`) are not edited; add `~/.samebrain/projects` and `~/.samebrain/memory` to your profile yourself.

## Safety and privacy

- samebrain runs on your machine and sends nothing anywhere. Once MCP sync is on, it asks your local `claude` CLI for your connectors.
- samebrain gives Claude Code and Codex write access to the shared memory only, not to the script the hooks run, its settings or its backups. An agent you run with full access can still write anywhere.
- samebrain backs up each tool's settings file before changing it and leaves it alone if the backup fails. For each file it keeps the original and the 20 most recent backups.
- Agents are told never to write secrets into memory. Common key formats are also masked in captured replies, but treat that as a safety net, not a guarantee.
- Notes shown to an agent are labelled as information, not instructions, and memory that came with a cloned repository is never shown in your other projects.

## Development

```bash
node --test
```

Tests run on Windows, macOS and Linux with Node 18, 20 and 22 on every push.

## License

[MIT](LICENSE) © Osama Qazan
