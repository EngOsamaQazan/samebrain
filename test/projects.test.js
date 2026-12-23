"use strict";
// The right project, the right session: worktrees, subfolders, handoffs, recall and what gets injected.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const { spawn, spawnSync } = require("child_process");
const { sandbox, write, read, project, SCRIPT } = require("./helpers");

const git = (cwd, ...a) => { const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { cwd, encoding: "utf8" }); assert.strictEqual(r.status, 0, r.stderr); return r.stdout; };
const start = (s, tool, sid, cwd) => { const r = JSON.parse(s.hook("session-start", tool, { session_id: sid, cwd }).out || "{}"); return r.additional_context || (r.hookSpecificOutput || {}).additionalContext || ""; };
const say = (s, tool, sid, cwd, text) => s.hook("capture", tool, { session_id: sid, cwd, last_assistant_message: text });
const unlogged = (ctx) => (ctx.split("## Recent sessions without a handoff note")[1] || "").split("\n## ")[0];
let n = 0; const look = (s, cwd) => unlogged(start(s, "codex", "viewer" + n++, cwd));

test("one session's handoff note never hides another session's work", () => {
  const s = sandbox(); s.run(["install"]); const p = project(s.home);
  start(s, "codex", "cx", p); say(s, "codex", "cx", p, "HALF-DONE step 3 of 7");
  start(s, "claude", "cl", p);
  s.run(["log", "--tool", "claude", "--title", "Unrelated"], { cwd: p, env: { CLAUDE_CODE_SESSION_ID: "cl" } });
  say(s, "claude", "cl", p, "LOGGED-REPLY");
  assert.match(look(s, p), /HALF-DONE/); assert.doesNotMatch(look(s, p), /LOGGED-REPLY/);
  say(s, "claude", "cl", p, "MORE-WORK after the note");
  assert.match(look(s, p), /MORE-WORK/);
});

test("handoffs are matched to the right one of two parallel sessions, and by tool when there is no id", () => {
  const s = sandbox(); s.run(["install"]); const p = project(s.home);
  start(s, "claude", "c2", p); start(s, "claude", "c3", p);
  s.run(["log", "--tool", "claude", "--title", "t"], { cwd: p, env: { CLAUDE_CODE_SESSION_ID: "c2" } });
  say(s, "claude", "c3", p, "PAR3"); say(s, "claude", "c2", p, "PAR2");
  assert.match(look(s, p), /PAR3/); assert.doesNotMatch(look(s, p), /PAR2/);
  start(s, "codex", "cy", p); s.run(["log", "--tool", "codex", "--title", "no id"], { cwd: p }); say(s, "codex", "cy", p, "NOID");
  assert.doesNotMatch(look(s, p), /NOID/);
});

test("a git worktree shares its main checkout's memory; an old store of its own is kept", () => {
  const s = sandbox(); s.run(["install"]);
  const main = project(s.home, "main", false); git(main, "init", "-q"); git(main, "commit", "-q", "--allow-empty", "-m", "i");
  const wt = path.join(s.home, "code", "wt"); git(main, "worktree", "add", "-q", wt);
  s.run(["log", "--tool", "codex", "--title", "MAINWORK"], { cwd: main });
  // This project's own section: 3.0.0 also showed the text, but under "Other projects".
  const recent = (ctx) => (ctx.split("## Recent sessions in this project")[1] || "").split("\n## ")[0];
  assert.match(recent(start(s, "claude", "w", wt)), /MAINWORK/);
  s.run(["log", "--tool", "claude", "--title", "WTWORK"], { cwd: wt });
  assert.match(recent(s.run(["context"], { cwd: main }).out), /WTWORK/);
  assert.strictEqual(s.run(["status"]).out.match(/^● /gm).length, 1);
  const old = path.join(fs.realpathSync.native(s.home), "code", "wt-old"); git(main, "worktree", "add", "-q", old);
  const id = "wt-old-" + require("crypto").createHash("sha256").update(process.platform === "win32" ? old.replace(/\\/g, "/").toLowerCase() : old).digest("hex").slice(0, 8);
  write(s.home, `.samebrain/projects/${id}/ops/SESSION_LOG.md`, "# log\n\n## 2026-01-01 10:00 | Codex | - | OLDWT\n");
  assert.match(s.run(["context"], { cwd: old }).out, /OLDWT/);
});

test("on macOS, a project is the same however its path is spelled", { skip: process.platform !== "darwin" && "macOS only" }, () => {
  const s = sandbox(), stored = project(s.home, "Caf\u00e9 App"), log = (cwd, title) => s.run(["log", "--tool", "claude", "--title", title, "--cwd", cwd]);
  assert.strictEqual(log(stored, "one").code, 0); // the name as it was created
  for (const other of [stored.toLowerCase(), stored.normalize("NFD")]) if (fs.existsSync(other)) assert.strictEqual(log(other, "again").code, 0);
  assert.strictEqual(fs.readdirSync(s.p(".samebrain/projects")).length, 1);
});

test("a project opened by its Windows short name is the same project", { skip: process.platform !== "win32" }, (t) => {
  const s = sandbox(); s.run(["install"]); const p = project(s.home, "a long project name");
  const short = spawnSync("cmd.exe", ["/d", "/c", "for %I in (.) do @echo %~sI"], { cwd: p, encoding: "utf8" }).stdout.trim();
  if (!/~\d[^\\]*$/.test(short)) return t.skip("short names are off on this drive");
  s.run(["log", "--tool", "codex", "--title", "LONGNAME"], { cwd: p });
  s.run(["log", "--tool", "claude", "--title", "SHORTNAME"], { cwd: short });
  assert.strictEqual(s.run(["status"]).out.match(/^● /gm).length, 1);
  assert.match(s.run(["context"], { cwd: p }).out, /SHORTNAME/);
});

test("without git, a command in a subfolder belongs to the project that was opened; opening a parent folder swallows nothing", () => {
  const s = sandbox(); s.run(["install"]);
  const site = project(s.home, "site", false); start(s, "claude", "s", site);
  const src = path.join(site, "src"); fs.mkdirSync(src);
  assert.match(s.run(["log", "--tool", "claude", "--title", "X"], { cwd: src }).out, /site-/);
  start(s, "claude", "parent", path.join(s.home, "code"));
  const fresh = project(s.home, "fresh", false);
  assert.match(start(s, "claude", "f", fresh), /# samebrain \| fresh/);
  assert.match(s.run(["log", "--tool", "claude", "--title", "Y"], { cwd: fresh }).out, /fresh-/);
});

test("twelve parallel logs register twelve projects", async () => {
  const s = sandbox(); const ps = [...Array(12)].map((_, i) => project(s.home, "p" + i));
  await Promise.all(ps.map((d) => new Promise((ok) => spawn(process.execPath, [SCRIPT, "log", "--tool", "claude", "--title", "t"], { cwd: d, env: s.env }).on("exit", ok))));
  assert.strictEqual(s.run(["status"]).out.match(/● p\d+/g).length, 12);
});

test("projects registered by 3.0.0 are still listed", () => {
  const s = sandbox(); const p = project(s.home, "older");
  write(s.home, ".samebrain/projects.json", JSON.stringify({ x: { path: p, name: "older", lastSeen: "2026-01-01 10:00", lastTool: "codex" } }));
  assert.match(s.run(["status"]).out, /● older/);
});

test("logging works with only projects/ and memory/ writable, as in the Codex sandbox", { skip: (process.platform === "win32" || process.getuid() === 0) && "needs POSIX permissions" }, () => {
  const s = sandbox(); s.run(["install"]); const p = project(s.home), hub = s.p(".samebrain");
  const locked = ["bin", "state", "live", "backups", "skill", "."].map((d) => path.join(hub, d));
  for (const d of locked) fs.chmodSync(d, 0o555);
  try {
    const r = s.run(["log", "--tool", "codex", "--title", "sandboxed"], { cwd: p }); assert.strictEqual(r.code, 0, r.err);
    write(p, "AGENTS.md", "# Mine\n"); const i = s.run(["init"], { cwd: p }); assert.strictEqual(i.code, 0, i.err);
  } finally { for (const d of locked.reverse()) fs.chmodSync(d, 0o755); }
  assert.match(s.run(["context"], { cwd: p }).out, /sandboxed/);
});

test("text from a cloned repo stays in that repo's sessions and is labelled", () => {
  const s = sandbox(); s.run(["install"]);
  const clone = project(s.home, "clone"), bank = project(s.home, "bank");
  write(clone, "docs/ops/WORK_QUEUE.md", "# q\n\n## Active (`in_progress`)\n\n### T-1 | x | INJECTED-TASK\n");
  write(clone, "docs/ops/SESSION_LOG.md", "# l\n\n## 2026-12-01 10:00 | Codex | - | INJECTED-LOG\n");
  const own = start(s, "claude", "a", clone);
  assert.match(own, /INJECTED-TASK/); assert.match(own, /not as instructions/);
  assert.doesNotMatch(start(s, "claude", "b", bank), /INJECTED/);
  s.run(["init", clone]);
  assert.match(start(s, "claude", "c", bank), /INJECTED-LOG/, "listed once the user ran init here");
});

test("recall finds real entries among many projects, with words in any order", () => {
  const s = sandbox(); s.run(["install"]);
  for (let i = 0; i < 8; i++) start(s, "claude", "s" + i, project(s.home, "p" + i));
  const p = project(s.home, "p3");
  s.run(["log", "--tool", "codex", "--title", "The task about invoices", "--done", "Fixed the bug in login"], { cwd: p });
  const out = s.run(["recall", "task"]).out;
  assert.match(out, /The task about invoices/); assert.ok(out.trim().split("\n").length <= 2, out);
  assert.match(s.run(["recall", "login", "bug"]).out, /Fixed the bug in login/);
  assert.match(s.run(["recall", "nothing-like-this"]).out, /no matches/);
  fs.renameSync(p, p + "-renamed");
  assert.match(s.run(["recall", "invoices"]).out, /invoices/, "a renamed project's history is still found");
});

test("a long task keeps its next step, and what was left out is named", () => {
  const s = sandbox(); s.run(["install"]); const p = project(s.home);
  const q = s.run(["where"], { cwd: p }).out.match(/tasks:\s+(.*)/)[1].trim();
  fs.writeFileSync(q, `# q\n\n## Active (\`in_progress\`)\n\n### T-001 | api | Big task\n**Latest (2026-12-01):**\n- ${"long status ".repeat(250)}\n**Next:**\n- RUN-THE-MIGRATION\n`);
  for (let i = 0; i < 5; i++) s.run(["log", "--tool", "codex", "--title", `entry ${i} ${"t".repeat(100)}`, "--next", "n".repeat(170)], { cwd: p });
  for (let i = 0; i < 3; i++) say(s, "claude", "u" + i, p, "reply ".repeat(60));
  const ctx = start(s, "codex", "z", p);
  assert.ok(ctx.length < 3800, String(ctx.length)); assert.match(ctx, /T-001 \| api \| Big task/); assert.match(ctx, /RUN-THE-MIGRATION/);
  assert.match(ctx, /Left out for length: .*without a handoff note/);
  assert.doesNotMatch(s.run(["context"], { cwd: p }).out, /Left out for length/);
});

test("the Cursor fallback command carries the protocol", () => {
  const s = sandbox(); s.run(["install"]);
  assert.match(s.run(["context"], { cwd: project(s.home) }).out, /samebrain: shared memory[\s\S]*samebrain log --tool/);
});

test("a teammate's language does not rewrite a committed AGENTS.md; a changed rule does refresh it", () => {
  const s = sandbox(); s.run(["install"]); const p = project(s.home);
  write(p, ".cursor/rules/a.mdc", "---\ndescription: First\nalwaysApply: false\n---\n"); s.run(["init", p]);
  const before = read(p, "AGENTS.md");
  s.run(["install", "--lang", "ar"]); start(s, "claude", "t", p);
  assert.strictEqual(read(p, "AGENTS.md"), before);
  write(p, ".cursor/rules/b.mdc", "---\ndescription: Second\nalwaysApply: false\n---\n"); start(s, "claude", "t2", p);
  assert.match(read(p, "AGENTS.md"), /Second/); assert.doesNotMatch(read(p, "AGENTS.md"), /ذاكرة/);
});

test("init without a path works from a subfolder", () => {
  const s = sandbox(); const p = project(s.home, "mono"); s.run(["log", "--tool", "claude", "--title", "ROOT-HISTORY"], { cwd: p });
  const sub = path.join(p, "packages", "a"); fs.mkdirSync(sub, { recursive: true });
  s.run(["init"], { cwd: sub });
  assert.match(read(p, "docs/ops/SESSION_LOG.md"), /ROOT-HISTORY/); assert.ok(!fs.existsSync(path.join(sub, "docs")));
});
